// Pure first-principles ground compiler for baked S3T1 city tiles.
// Turns high-resolution LiDAR/DTM elevation grids and overlapping vector
// surface polygons into ONE continuous, gap-free, zero-overlap planar
// partition conformed to an adaptive 2:1 balanced terrain triangulation.
// Pure JS with no DOM or Three.js dependencies.

import earcut from 'earcut';
import { Clipper64, ClipType, FillRule, PolyTree64 } from 'clipper2-ts';

const CLIP_SCALE = 1000; // 1 mm integer precision across ~425 m tile
const MIN_RING_AREA_M2 = 0.04;
const BORDER_EPS_M = 0.03;

function finite(v) {
    return typeof v === 'number' && Number.isFinite(v);
}

// Samples a north-to-south regular elevation grid by lon/lat using bilinear interpolation.
export function sampleElevationGrid(grid, lon, lat) {
    if (!grid?.heights?.length || !grid.width || !grid.height) return null;
    const { west, south, east, north } = grid.bounds;
    const w = grid.width;
    const h = grid.height;
    const u = ((lon - west) / (east - west)) * w - 0.5;
    const v = ((north - lat) / (north - south)) * h - 0.5;
    const cu = Math.max(0, Math.min(w - 1, u));
    const cv = Math.max(0, Math.min(h - 1, v));
    const x0 = Math.min(w - 2, Math.floor(cu));
    const y0 = Math.min(h - 2, Math.floor(cv));
    const x1 = Math.min(w - 1, x0 + 1);
    const y1 = Math.min(h - 1, y0 + 1);
    const tx = Math.max(0, Math.min(1, cu - x0));
    const ty = Math.max(0, Math.min(1, cv - y0));
    const h00 = grid.heights[y0 * w + x0];
    const h10 = grid.heights[y0 * w + x1];
    const h01 = grid.heights[y1 * w + x0];
    const h11 = grid.heights[y1 * w + x1];
    const samples = [h00, h10, h01, h11].filter(finite);
    if (samples.length === 0) return null;
    const fb = samples.reduce((a, b) => a + b, 0) / samples.length;
    const v00 = finite(h00) ? h00 : fb;
    const v10 = finite(h10) ? h10 : fb;
    const v01 = finite(h01) ? h01 : fb;
    const v11 = finite(h11) ? h11 : fb;
    const top = v00 + (v10 - v00) * tx;
    const bot = v01 + (v11 - v01) * tx;
    return top + (bot - top) * ty;
}

// Builds a conditioned, seamless heightfield for one tile using a padded margin
// so bilateral LiDAR denoising and road/rail civil grading produce identical
// heights on shared tile borders (zero tile-seam cracks).
export function conditionTerrainGrid(frame, elevationGrid, corridors = [], {
    gridSize = 129,
    pad = 6,
    bilateralRadius = 2,
    bilateralRangeM = 0.45,
    shoulderM = 2.5,
    cliffGuardM = 1.8,
} = {}) {
    const extSize = gridSize + pad * 2;
    const stepX = frame.spanX / (gridSize - 1);
    const stepZ = frame.spanZ / (gridSize - 1);
    const lonSpan = frame.bounds.east - frame.bounds.west;
    const latSpan = frame.bounds.north - frame.bounds.south;
    const dLonPerCell = lonSpan / (gridSize - 1);
    const dLatPerCell = latSpan / (gridSize - 1);

    const raw = new Float32Array(extSize * extSize);
    for (let er = 0; er < extSize; er += 1) {
        const row = er - pad;
        const lat = frame.bounds.north - row * dLatPerCell;
        for (let ec = 0; ec < extSize; ec += 1) {
            const col = ec - pad;
            const lon = frame.bounds.west + col * dLonPerCell;
            const h = sampleElevationGrid(elevationGrid, lon, lat);
            raw[er * extSize + ec] = finite(h) ? h : 0;
        }
    }

    // Pass 1: Edge-preserving bilateral LiDAR denoise.
    // Smooths 5-25 cm scan jitter & root bumps on streets/parks while preserving
    // sharp retaining walls, terraces, and embankments (>1 m vertical jumps).
    const denoised = new Float32Array(extSize * extSize);
    if (bilateralRadius > 0 && bilateralRangeM > 0) {
        const sigmaS = Math.max(0.8, bilateralRadius * 0.7);
        const invTwoSigmaS2 = 1 / (2 * sigmaS * sigmaS);
        const invTwoSigmaR2 = 1 / (2 * bilateralRangeM * bilateralRangeM);
        const spatialW = [];
        for (let dr = -bilateralRadius; dr <= bilateralRadius; dr += 1) {
            for (let dc = -bilateralRadius; dc <= bilateralRadius; dc += 1) {
                spatialW.push(dr, dc, Math.exp(-(dr * dr + dc * dc) * invTwoSigmaS2));
            }
        }
        for (let er = 0; er < extSize; er += 1) {
            for (let ec = 0; ec < extSize; ec += 1) {
                const center = raw[er * extSize + ec];
                let sumH = 0;
                let sumW = 0;
                for (let k = 0; k < spatialW.length; k += 3) {
                    const nr = er + spatialW[k];
                    const nc = ec + spatialW[k + 1];
                    if (nr < 0 || nr >= extSize || nc < 0 || nc >= extSize) continue;
                    const nh = raw[nr * extSize + nc];
                    const dh = nh - center;
                    const w = spatialW[k + 2] * Math.exp(-(dh * dh) * invTwoSigmaR2);
                    sumH += nh * w;
                    sumW += w;
                }
                denoised[er * extSize + ec] = sumW > 0 ? sumH / sumW : center;
            }
        }
    } else {
        denoised.set(raw);
    }

    const sampleExt = (x, z) => {
        const u = Math.max(0, Math.min(extSize - 1, (x / stepX) + pad));
        const v = Math.max(0, Math.min(extSize - 1, (z / stepZ) + pad));
        const c0 = Math.min(extSize - 2, Math.floor(u));
        const r0 = Math.min(extSize - 2, Math.floor(v));
        const tx = u - c0;
        const tz = v - r0;
        const i00 = r0 * extSize + c0;
        const top = denoised[i00] + (denoised[i00 + 1] - denoised[i00]) * tx;
        const bot = denoised[i00 + extSize] + (denoised[i00 + extSize + 1] - denoised[i00 + extSize]) * tx;
        return top + (bot - top) * tz;
    };

    // Pass 2: Civil corridor grading along ground-level roads and rail tracks.
    // Samples a smooth longitudinal profile along each centerline and gently
    // levels transverse cross-fall inside the carriageway so cars/trams stay
    // level across lanes without smearing across sheer cliffs.
    const graded = new Float32Array(denoised);
    if (corridors.length > 0) {
        const sumWeightedY = new Float32Array(extSize * extSize);
        const sumWeights = new Float32Array(extSize * extSize);
        const maxStrength = new Float32Array(extSize * extSize);
        const minExtX = -pad * stepX;
        const maxExtX = (gridSize - 1 + pad) * stepX;
        const minExtZ = -pad * stepZ;
        const maxExtZ = (gridSize - 1 + pad) * stepZ;

        const regularCorridors = corridors.filter(c => !finite(c?.fixedY));
        const fixedCorridors = corridors.filter(c => finite(c?.fixedY));

        for (const cor of regularCorridors) {
            const line = cor?.line;
            if (!Array.isArray(line) || line.length < 2) continue;
            const halfW = Math.max(1.2, Math.min(18, Number(cor.halfW) || 3.2));
            const baseBlend = cor.isRail ? 0.90 : 0.84;
            const influenceR = halfW + shoulderM;

            let pts;
            let smoothProf;
            if (Array.isArray(cor.profileYs) || cor.profileYs instanceof Float64Array || cor.profileYs instanceof Float32Array) {
                pts = line;
                smoothProf = cor.profileYs;
            } else {
                // Densify centerline to ~2.5 m spacing for smooth longitudinal profiling
                pts = [];
                for (let i = 0; i < line.length - 1; i += 1) {
                    const a = line[i];
                    const b = line[i + 1];
                    const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
                    if (len < 0.05) continue;
                    const steps = Math.max(1, Math.ceil(len / 2.5));
                    for (let s = 0; s < steps; s += 1) {
                        const t = s / steps;
                        pts.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
                    }
                }
                pts.push(line[line.length - 1]);
                if (pts.length < 2) continue;

                // Sample denoised elevation and smooth longitudinally (~±5 m window)
                const rawProf = new Float32Array(pts.length);
                for (let i = 0; i < pts.length; i += 1) {
                    rawProf[i] = sampleExt(pts[i][0], pts[i][1]);
                }
                smoothProf = new Float32Array(pts.length);
                const win = 2; // ±2 samples (~±5 m)
                for (let i = 0; i < pts.length; i += 1) {
                    let sh = 0;
                    let sw = 0;
                    for (let k = -win; k <= win; k += 1) {
                        const j = Math.max(0, Math.min(pts.length - 1, i + k));
                        const w = win + 1 - Math.abs(k);
                        sh += rawProf[j] * w;
                        sw += w;
                    }
                    smoothProf[i] = sh / sw;
                }
            }
            if (pts.length < 2) continue;

            // Stamp segments onto the padded grid
            for (let i = 0; i < pts.length - 1; i += 1) {
                const ax = pts[i][0];
                const az = pts[i][1];
                const bx = pts[i + 1][0];
                const bz = pts[i + 1][1];
                const sMinX = Math.min(ax, bx) - influenceR;
                const sMaxX = Math.max(ax, bx) + influenceR;
                const sMinZ = Math.min(az, bz) - influenceR;
                const sMaxZ = Math.max(az, bz) + influenceR;
                if (sMaxX < minExtX || sMinX > maxExtX || sMaxZ < minExtZ || sMinZ > maxExtZ) continue;

                const cStart = Math.max(0, Math.floor((sMinX / stepX) + pad));
                const cEnd = Math.min(extSize - 1, Math.ceil((sMaxX / stepX) + pad));
                const rStart = Math.max(0, Math.floor((sMinZ / stepZ) + pad));
                const rEnd = Math.min(extSize - 1, Math.ceil((sMaxZ / stepZ) + pad));
                const dx = bx - ax;
                const dz = bz - az;
                const lenSq = dx * dx + dz * dz;
                if (lenSq < 1e-4) continue;
                const ay = smoothProf[i];
                const by = smoothProf[i + 1];

                for (let er = rStart; er <= rEnd; er += 1) {
                    const gz = (er - pad) * stepZ;
                    for (let ec = cStart; ec <= cEnd; ec += 1) {
                        const gx = (ec - pad) * stepX;
                        const t = Math.max(0, Math.min(1, ((gx - ax) * dx + (gz - az) * dz) / lenSq));
                        const px = ax + dx * t;
                        const pz = az + dz * t;
                        const dist = Math.hypot(gx - px, gz - pz);
                        if (dist >= influenceR) continue;
                        const targetY = ay + (by - ay) * t;
                        const idx = er * extSize + ec;
                        const curY = denoised[idx];
                        const delta = Math.abs(targetY - curY);
                        // Guard against dragging terrain across a sheer retaining wall / cliff
                        if (delta >= cliffGuardM) continue;
                        const cliffFade = delta <= cliffGuardM * 0.5
                            ? 1
                            : 1 - (delta - cliffGuardM * 0.5) / (cliffGuardM * 0.5);
                        let radial = 1;
                        if (dist > halfW) {
                            const s = (dist - halfW) / shoulderM;
                            radial = 1 - s * s * (3 - 2 * s);
                        }
                        const strength = baseBlend * radial * cliffFade;
                        if (strength <= 0.001) continue;
                        sumWeightedY[idx] += targetY * strength;
                        sumWeights[idx] += strength;
                        if (strength > maxStrength[idx]) maxStrength[idx] = strength;
                    }
                }
            }
        }

        for (let i = 0; i < graded.length; i += 1) {
            const sw = sumWeights[i];
            if (sw > 0.001) {
                const target = sumWeightedY[i] / sw;
                graded[i] = denoised[i] + (target - denoised[i]) * maxStrength[i];
            }
        }

        // Pass 2b: Fixed-grade civil cuttings (e.g. open-air tunnel portal approaches)
        // Applied cleanly after regular road corridors without cliffGuardM rejection so
        // rails/roads enter portals completely level rather than climbing hillside LiDAR spikes.
        if (fixedCorridors.length > 0) {
            const cutSumY = new Float32Array(extSize * extSize);
            const cutSumW = new Float32Array(extSize * extSize);
            const cutMaxW = new Float32Array(extSize * extSize);
            for (const cor of fixedCorridors) {
                const line = cor?.line;
                if (!Array.isArray(line) || line.length < 2) continue;
                const halfW = Math.max(1.2, Math.min(18, Number(cor.halfW) || 3.5));
                const corShoulder = finite(cor.shoulderM) ? Math.max(0.5, cor.shoulderM) : 1.5;
                const influenceR = halfW + corShoulder;
                const targetY = cor.fixedY;

                for (let i = 0; i < line.length - 1; i += 1) {
                    const ax = line[i][0];
                    const az = line[i][1];
                    const bx = line[i + 1][0];
                    const bz = line[i + 1][1];
                    const sMinX = Math.min(ax, bx) - influenceR;
                    const sMaxX = Math.max(ax, bx) + influenceR;
                    const sMinZ = Math.min(az, bz) - influenceR;
                    const sMaxZ = Math.max(az, bz) + influenceR;
                    if (sMaxX < minExtX || sMinX > maxExtX || sMaxZ < minExtZ || sMinZ > maxExtZ) continue;

                    const cStart = Math.max(0, Math.floor((sMinX / stepX) + pad));
                    const cEnd = Math.min(extSize - 1, Math.ceil((sMaxX / stepX) + pad));
                    const rStart = Math.max(0, Math.floor((sMinZ / stepZ) + pad));
                    const rEnd = Math.min(extSize - 1, Math.ceil((sMaxZ / stepZ) + pad));
                    const dx = bx - ax;
                    const dz = bz - az;
                    const lenSq = dx * dx + dz * dz;
                    if (lenSq < 1e-4) continue;

                    for (let er = rStart; er <= rEnd; er += 1) {
                        const gz = (er - pad) * stepZ;
                        for (let ec = cStart; ec <= cEnd; ec += 1) {
                            const gx = (ec - pad) * stepX;
                            const t = Math.max(0, Math.min(1, ((gx - ax) * dx + (gz - az) * dz) / lenSq));
                            const px = ax + dx * t;
                            const pz = az + dz * t;
                            const dist = Math.hypot(gx - px, gz - pz);
                            if (dist >= influenceR) continue;
                            let radial = 1;
                            if (dist > halfW) {
                                const s = (dist - halfW) / corShoulder;
                                radial = 1 - s * s * (3 - 2 * s);
                            }
                            const strength = 0.99 * radial;
                            if (strength <= 0.001) continue;
                            const idx = er * extSize + ec;
                            cutSumY[idx] += targetY * strength;
                            cutSumW[idx] += strength;
                            if (strength > cutMaxW[idx]) cutMaxW[idx] = strength;
                        }
                    }
                }
            }
            for (let i = 0; i < graded.length; i += 1) {
                const sw = cutSumW[i];
                if (sw > 0.001) {
                    const target = cutSumY[i] / sw;
                    graded[i] = graded[i] + (target - graded[i]) * cutMaxW[i];
                }
            }
        }
    }

    // Extract inner gridSize x gridSize heightfield + smooth normals
    const heights = new Float32Array(gridSize * gridSize);
    const normals = new Float32Array(gridSize * gridSize * 3);
    let minY = Infinity;
    let maxY = -Infinity;

    for (let r = 0; r < gridSize; r += 1) {
        const er = r + pad;
        for (let c = 0; c < gridSize; c += 1) {
            const ec = c + pad;
            const y = graded[er * extSize + ec];
            const idx = r * gridSize + c;
            heights[idx] = y;
            if (y < minY) minY = y;
            if (y > maxY) maxY = y;

            // Compute smooth central-difference normal using the padded grid so border normals match neighbors
            const left = graded[er * extSize + (ec - 1)];
            const right = graded[er * extSize + (ec + 1)];
            const up = graded[(er - 1) * extSize + ec];
            const down = graded[(er + 1) * extSize + ec];
            const dHdx = (right - left) / (stepX * 2);
            const dHdz = (down - up) / (stepZ * 2);
            const len = Math.hypot(-dHdx, 1, -dHdz) || 1;
            normals[idx * 3] = -dHdx / len;
            normals[idx * 3 + 1] = 1 / len;
            normals[idx * 3 + 2] = -dHdz / len;
        }
    }

    if (!Number.isFinite(minY)) { minY = 0; maxY = 0; }
    const baseY = Math.round((minY + maxY) * 0.5 * 10) / 10;
    const heightGrid = new Int16Array(gridSize * gridSize);
    for (let i = 0; i < heights.length; i += 1) {
        heightGrid[i] = Math.max(-32768, Math.min(32767, Math.round((heights[i] - baseY) * 100)));
    }

    const sampleLocal = (x, z) => {
        const u = Math.max(0, Math.min(gridSize - 1, (x / frame.spanX) * (gridSize - 1)));
        const v = Math.max(0, Math.min(gridSize - 1, (z / frame.spanZ) * (gridSize - 1)));
        const x0 = Math.min(gridSize - 2, Math.floor(u));
        const z0 = Math.min(gridSize - 2, Math.floor(v));
        const tx = u - x0;
        const tz = v - z0;
        const i00 = z0 * gridSize + x0;
        const top = heights[i00] + (heights[i00 + 1] - heights[i00]) * tx;
        const bot = heights[i00 + gridSize] + (heights[i00 + gridSize + 1] - heights[i00 + gridSize]) * tx;
        return top + (bot - top) * tz;
    };

    const sampleNormal = (x, z) => {
        const u = Math.max(0, Math.min(gridSize - 1, (x / frame.spanX) * (gridSize - 1)));
        const v = Math.max(0, Math.min(gridSize - 1, (z / frame.spanZ) * (gridSize - 1)));
        const x0 = Math.min(gridSize - 2, Math.floor(u));
        const z0 = Math.min(gridSize - 2, Math.floor(v));
        const tx = u - x0;
        const tz = v - z0;
        const i00 = (z0 * gridSize + x0) * 3;
        const i10 = i00 + 3;
        const i01 = i00 + gridSize * 3;
        const i11 = i01 + 3;
        const w00 = (1 - tx) * (1 - tz);
        const w10 = tx * (1 - tz);
        const w01 = (1 - tx) * tz;
        const w11 = tx * tz;
        const nx = normals[i00] * w00 + normals[i10] * w10 + normals[i01] * w01 + normals[i11] * w11;
        const ny = normals[i00 + 1] * w00 + normals[i10 + 1] * w10 + normals[i01 + 1] * w01 + normals[i11 + 1] * w11;
        const nz = normals[i00 + 2] * w00 + normals[i10 + 2] * w10 + normals[i01 + 2] * w01 + normals[i11 + 2] * w11;
        const len = Math.hypot(nx, ny, nz) || 1;
        return [nx / len, ny / len, nz / len];
    };

    return {
        baseY,
        gridSize,
        heights,
        normals,
        heightGrid,
        stepX,
        stepZ,
        sampleLocal,
        sampleNormal,
    };
}

// ─── Adaptive 2:1 Balanced Quadtree Terrain Field ─────────────────────────────

function makeTerrainTri(ax, az, ay, bx, bz, by, cx, cz, cy) {
    // Orient so 2D cross(b-a, c-a) = (bx-ax)*(cz-az) - (bz-az)*(cx-ax) > 0
    // In XZ (x-east, z-south), positive 2D cross means clockwise in screen space,
    // which maps to upward +Y normal: cross3D(c-a, b-a).y > 0.
    let x0 = ax, z0 = az, y0 = ay;
    let x1 = bx, z1 = bz, y1 = by;
    let x2 = cx, z2 = cz, y2 = cy;
    let det = (x1 - x0) * (z2 - z0) - (z1 - z0) * (x2 - x0);
    if (det < 0) {
        x1 = cx; z1 = cz; y1 = cy;
        x2 = bx; z2 = bz; y2 = by;
        det = -det;
    }
    if (det < 1e-9) return null;
    const invDet = 1 / det;
    // Exact linear plane equation: y(x, z) = y0 + pyx*(x - x0) + pyz*(z - z0)
    const dy1 = y1 - y0;
    const dy2 = y2 - y0;
    const dx1 = x1 - x0;
    const dz1 = z1 - z0;
    const dx2 = x2 - x0;
    const dz2 = z2 - z0;
    const pyx = (dy1 * dz2 - dy2 * dz1) * invDet;
    const pyz = (dx1 * dy2 - dx2 * dy1) * invDet;
    return {
        x0, z0, y0,
        x1, z1, y1,
        x2, z2, y2,
        pyx,
        pyz,
        minX: Math.min(x0, x1, x2),
        maxX: Math.max(x0, x1, x2),
        minZ: Math.min(z0, z1, z2),
        maxZ: Math.max(z0, z1, z2),
        heightAt(x, z) {
            return y0 + pyx * (x - x0) + pyz * (z - z0);
        },
    };
}

function isPowerOfTwo(n) {
    return n > 0 && (n & (n - 1)) === 0;
}

// Builds a 100% watertight, T-junction-free adaptive triangulation over the
// conditioned heightfield. Flat blocks stay coarse (up to 16x16 cells = ~53 m
// using a 0.14 m tolerance above 10 cm LiDAR quantization noise); steep hills,
// embankments, and retaining walls refine down to 1x1 cell (~3.3 m at 0.055 m).
export function buildAdaptiveTerrainField(terrain, spanX, spanZ, {
    flatErrorM = 0.20,
    slopeErrorM = 0.15,
    slopeDropM = 1.6,
    maxLeafCells = 16,
} = {}) {
    const { heights, gridSize, sampleNormal } = terrain;
    const N = gridSize - 1;
    const stepX = spanX / N;
    const stepZ = spanZ / N;
    const hAt = (c, r) => heights[r * gridSize + c];
    const triangles = [];

    if (!isPowerOfTwo(N) || N < 4) {
        // Fallback for non-power-of-two test grids: uniform watertight cell split
        for (let r = 0; r < N; r += 1) {
            const z0 = r * stepZ;
            const z1 = (r + 1) * stepZ;
            for (let c = 0; c < N; c += 1) {
                const x0 = c * stepX;
                const x1 = (c + 1) * stepX;
                const yTL = hAt(c, r);
                const yTR = hAt(c + 1, r);
                const yBL = hAt(c, r + 1);
                const yBR = hAt(c + 1, r + 1);
                const t0 = makeTerrainTri(x0, z0, yTL, x1, z0, yTR, x0, z1, yBL);
                const t1 = makeTerrainTri(x1, z0, yTR, x1, z1, yBR, x0, z1, yBL);
                if (t0) triangles.push(t0);
                if (t1) triangles.push(t1);
            }
        }
    } else {
        // Compute whether block (c0, r0, s) exceeds adaptive tolerance vs its 2-triangle linear surface
        const needsSplit = (c0, r0, s) => {
            if (s <= 1) return false;
            if (s > maxLeafCells) return true;
            const yTL = hAt(c0, r0);
            const yTR = hAt(c0 + s, r0);
            const yBL = hAt(c0, r0 + s);
            const yBR = hAt(c0 + s, r0 + s);
            let minH = yTL;
            let maxH = yTL;
            let maxErr = 0;
            for (let dr = 0; dr <= s; dr += 1) {
                const v = dr / s;
                for (let dc = 0; dc <= s; dc += 1) {
                    const u = dc / s;
                    const actual = hAt(c0 + dc, r0 + dr);
                    if (actual < minH) minH = actual;
                    if (actual > maxH) maxH = actual;
                    const approx = (u + v <= 1)
                        ? (yTL + (yTR - yTL) * u + (yBL - yTL) * v)
                        : (yBR + (yBL - yBR) * (1 - u) + (yTR - yBR) * (1 - v));
                    const err = Math.abs(actual - approx);
                    if (err > maxErr) maxErr = err;
                }
            }
            const tol = (maxH - minH) >= slopeDropM ? slopeErrorM : flatErrorM;
            if (maxErr > tol) return true;
            // Deterministic shared tile-border guard (1.5 cm): both adjacent tiles test the
            // exact same 1D border profile and split identically, eliminating T-junction seam cracks
            // on steep hillsides while keeping flat tile borders coarse!
            const borderTol = 0.015;
            if (r0 === 0) {
                for (let dc = 1; dc < s; dc += 1) {
                    if (Math.abs(hAt(c0 + dc, 0) - (yTL + (yTR - yTL) * (dc / s))) > borderTol) return true;
                }
            }
            if (r0 + s === N) {
                for (let dc = 1; dc < s; dc += 1) {
                    if (Math.abs(hAt(c0 + dc, N) - (yBL + (yBR - yBL) * (dc / s))) > borderTol) return true;
                }
            }
            if (c0 === 0) {
                for (let dr = 1; dr < s; dr += 1) {
                    if (Math.abs(hAt(0, r0 + dr) - (yTL + (yBL - yTL) * (dr / s))) > borderTol) return true;
                }
            }
            if (c0 + s === N) {
                for (let dr = 1; dr < s; dr += 1) {
                    if (Math.abs(hAt(N, r0 + dr) - (yTR + (yBR - yTR) * (dr / s))) > borderTol) return true;
                }
            }
            return false;
        };

        // Quadtree stored as flat leaf list + cell-level map (size of leaf covering each cell)
        const cellLeafSize = new Uint8Array(N * N);
        const leaves = [];

        const buildNode = (c0, r0, s) => {
            if (needsSplit(c0, r0, s)) {
                const half = s >> 1;
                buildNode(c0, r0, half);
                buildNode(c0 + half, r0, half);
                buildNode(c0, r0 + half, half);
                buildNode(c0 + half, r0 + half, half);
                return;
            }
            leaves.push({ c0, r0, s });
            for (let dr = 0; dr < s; dr += 1) {
                const rowOff = (r0 + dr) * N + c0;
                for (let dc = 0; dc < s; dc += 1) cellLeafSize[rowOff + dc] = s;
            }
        };
        buildNode(0, 0, N);

        // Enforce 2:1 balance (no adjacent leaves differ by more than factor of 2 in size)
        // Guarantees at most 1 hanging midpoint per edge -> trivial watertight fan!
        let changed = true;
        while (changed) {
            changed = false;
            const nextLeaves = [];
            for (let i = 0; i < leaves.length; i += 1) {
                const lf = leaves[i];
                const { c0, r0, s } = lf;
                if (s <= 1) {
                    nextLeaves.push(lf);
                    continue;
                }
                const minAllowed = s >> 1;
                let mustSplit = false;
                // Check N, S, W, E edges
                if (r0 > 0) {
                    for (let dc = 0; dc < s; dc += 1) {
                        if (cellLeafSize[(r0 - 1) * N + c0 + dc] < minAllowed) { mustSplit = true; break; }
                    }
                }
                if (!mustSplit && r0 + s < N) {
                    for (let dc = 0; dc < s; dc += 1) {
                        if (cellLeafSize[(r0 + s) * N + c0 + dc] < minAllowed) { mustSplit = true; break; }
                    }
                }
                if (!mustSplit && c0 > 0) {
                    for (let dr = 0; dr < s; dr += 1) {
                        if (cellLeafSize[(r0 + dr) * N + (c0 - 1)] < minAllowed) { mustSplit = true; break; }
                    }
                }
                if (!mustSplit && c0 + s < N) {
                    for (let dr = 0; dr < s; dr += 1) {
                        if (cellLeafSize[(r0 + dr) * N + (c0 + s)] < minAllowed) { mustSplit = true; break; }
                    }
                }
                if (mustSplit) {
                    changed = true;
                    const half = s >> 1;
                    const children = [
                        { c0, r0, s: half },
                        { c0: c0 + half, r0, s: half },
                        { c0, r0: r0 + half, s: half },
                        { c0: c0 + half, r0: r0 + half, s: half },
                    ];
                    for (const ch of children) {
                        nextLeaves.push(ch);
                        for (let dr = 0; dr < half; dr += 1) {
                            const rowOff = (ch.r0 + dr) * N + ch.c0;
                            for (let dc = 0; dc < half; dc += 1) cellLeafSize[rowOff + dc] = half;
                        }
                    }
                } else {
                    nextLeaves.push(lf);
                }
            }
            leaves.length = 0;
            for (const lf of nextLeaves) leaves.push(lf);
        }

        // Emit watertight conforming triangles for every balanced leaf
        for (const { c0, r0, s } of leaves) {
            const c1 = c0 + s;
            const r1 = r0 + s;
            const half = s >> 1;
            const splitN = s > 1 && r0 > 0 && cellLeafSize[(r0 - 1) * N + c0] < s;
            const splitS = s > 1 && r1 < N && cellLeafSize[r1 * N + c0] < s;
            const splitW = s > 1 && c0 > 0 && cellLeafSize[r0 * N + (c0 - 1)] < s;
            const splitE = s > 1 && c1 < N && cellLeafSize[r0 * N + c1] < s;

            const x0 = c0 * stepX;
            const x1 = c1 * stepX;
            const z0 = r0 * stepZ;
            const z1 = r1 * stepZ;
            const yTL = hAt(c0, r0);
            const yTR = hAt(c1, r0);
            const yBL = hAt(c0, r1);
            const yBR = hAt(c1, r1);

            if (!splitN && !splitS && !splitW && !splitE) {
                const t0 = makeTerrainTri(x0, z0, yTL, x1, z0, yTR, x0, z1, yBL);
                const t1 = makeTerrainTri(x1, z0, yTR, x1, z1, yBR, x0, z1, yBL);
                if (t0) triangles.push(t0);
                if (t1) triangles.push(t1);
            } else {
                // Build clockwise perimeter including any refined neighbor midpoints and fan around center
                const xm = (c0 + half) * stepX;
                const zm = (r0 + half) * stepZ;
                const ym = hAt(c0 + half, r0 + half);
                const ring = [[x0, z0, yTL]];
                if (splitN) ring.push([xm, z0, hAt(c0 + half, r0)]);
                ring.push([x1, z0, yTR]);
                if (splitE) ring.push([x1, zm, hAt(c1, r0 + half)]);
                ring.push([x1, z1, yBR]);
                if (splitS) ring.push([xm, z1, hAt(c0 + half, r1)]);
                ring.push([x0, z1, yBL]);
                if (splitW) ring.push([x0, zm, hAt(c0, r0 + half)]);
                for (let k = 0; k < ring.length; k += 1) {
                    const a = ring[k];
                    const b = ring[(k + 1) % ring.length];
                    const tri = makeTerrainTri(xm, zm, ym, a[0], a[1], a[2], b[0], b[1], b[2]);
                    if (tri) triangles.push(tri);
                }
            }
        }
    }

    // Build 32x32 spatial index for O(1) triangle overlap lookups
    const gridDim = 32;
    const buckets = Array.from({ length: gridDim * gridDim }, () => []);
    const invSpanX = gridDim / spanX;
    const invSpanZ = gridDim / spanZ;
    for (let i = 0; i < triangles.length; i += 1) {
        const t = triangles[i];
        const bx0 = Math.max(0, Math.min(gridDim - 1, Math.floor(t.minX * invSpanX)));
        const bx1 = Math.max(0, Math.min(gridDim - 1, Math.floor(t.maxX * invSpanX)));
        const bz0 = Math.max(0, Math.min(gridDim - 1, Math.floor(t.minZ * invSpanZ)));
        const bz1 = Math.max(0, Math.min(gridDim - 1, Math.floor(t.maxZ * invSpanZ)));
        for (let bz = bz0; bz <= bz1; bz += 1) {
            const off = bz * gridDim;
            for (let bx = bx0; bx <= bx1; bx += 1) {
                buckets[off + bx].push(i);
            }
        }
    }

    const stamp = new Int32Array(triangles.length);
    let stampTick = 0;

    function queryTriangles(minX, maxX, minZ, maxZ, out) {
        out.length = 0;
        stampTick += 1;
        const bx0 = Math.max(0, Math.min(gridDim - 1, Math.floor(minX * invSpanX)));
        const bx1 = Math.max(0, Math.min(gridDim - 1, Math.floor(maxX * invSpanX)));
        const bz0 = Math.max(0, Math.min(gridDim - 1, Math.floor(minZ * invSpanZ)));
        const bz1 = Math.max(0, Math.min(gridDim - 1, Math.floor(maxZ * invSpanZ)));
        for (let bz = bz0; bz <= bz1; bz += 1) {
            const off = bz * gridDim;
            for (let bx = bx0; bx <= bx1; bx += 1) {
                const list = buckets[off + bx];
                for (let k = 0; k < list.length; k += 1) {
                    const ti = list[k];
                    if (stamp[ti] === stampTick) continue;
                    stamp[ti] = stampTick;
                    const t = triangles[ti];
                    if (t.maxX < minX || t.minX > maxX || t.maxZ < minZ || t.minZ > maxZ) continue;
                    out.push(t);
                }
            }
        }
    }

    // Exact height on the piecewise-linear terrain triangulation at (x, z)
    function heightAt(x, z) {
        const cx = Math.max(0, Math.min(spanX, x));
        const cz = Math.max(0, Math.min(spanZ, z));
        const bx = Math.max(0, Math.min(gridDim - 1, Math.floor(cx * invSpanX)));
        const bz = Math.max(0, Math.min(gridDim - 1, Math.floor(cz * invSpanZ)));
        const list = buckets[bz * gridDim + bx];
        for (let k = 0; k < list.length; k += 1) {
            const t = triangles[list[k]];
            if (cx < t.minX - 1e-5 || cx > t.maxX + 1e-5 || cz < t.minZ - 1e-5 || cz > t.maxZ + 1e-5) continue;
            const c0 = (t.x1 - t.x0) * (cz - t.z0) - (t.z1 - t.z0) * (cx - t.x0);
            const c1 = (t.x2 - t.x1) * (cz - t.z1) - (t.z2 - t.z1) * (cx - t.x1);
            const c2 = (t.x0 - t.x2) * (cz - t.z2) - (t.z0 - t.z2) * (cx - t.x2);
            if (c0 >= -1e-5 && c1 >= -1e-5 && c2 >= -1e-5) {
                return t.heightAt(cx, cz);
            }
        }
        return terrain.sampleLocal(cx, cz);
    }

    return {
        triangles,
        spanX,
        spanZ,
        queryTriangles,
        heightAt,
        sampleNormal,
    };
}

// ─── Exact 2D Boolean Planar Partition via Clipper2 ───────────────────────────

// Removes zero-width collinear backtrack spikes that can stall clipper2-ts 2.0.1-18.
function sanitizeIntPath(path) {
    const turnsBack = (a, b, c) => (
        (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x) === 0
        && (b.x - a.x) * (c.x - b.x) + (b.y - a.y) * (c.y - b.y) <= 0
    );
    const same = (a, b) => a.x === b.x && a.y === b.y;
    const out = [];
    for (const p of path) {
        if (out.length && same(out[out.length - 1], p)) continue;
        while (out.length >= 2 && turnsBack(out[out.length - 2], out[out.length - 1], p)) {
            out.pop();
            if (out.length && same(out[out.length - 1], p)) break;
        }
        if (!out.length || !same(out[out.length - 1], p)) out.push(p);
    }
    for (let changed = true; changed && out.length >= 3;) {
        changed = false;
        if (same(out[0], out[out.length - 1])) { out.pop(); changed = true; continue; }
        if (turnsBack(out[out.length - 2], out[out.length - 1], out[0])) { out.pop(); changed = true; continue; }
        if (turnsBack(out[out.length - 1], out[0], out[1])) { out.shift(); changed = true; }
    }
    return out.length >= 3 ? out : null;
}

function intPathArea2(path) {
    let sum = 0;
    for (let i = 0; i < path.length; i += 1) {
        const a = path[i];
        const b = path[(i + 1) % path.length];
        sum += a.x * b.y - b.x * a.y;
    }
    return sum;
}

function ringToIntPath(ring) {
    if (!Array.isArray(ring) || ring.length < 3) return null;
    const raw = [];
    for (let i = 0; i < ring.length; i += 1) {
        const pt = ring[i];
        if (!Array.isArray(pt) || pt.length < 2) continue;
        if (!finite(pt[0]) || !finite(pt[1])) continue;
        raw.push({
            x: Math.round(pt[0] * CLIP_SCALE),
            y: Math.round(pt[1] * CLIP_SCALE),
        });
    }
    const clean = sanitizeIntPath(raw);
    if (!clean) return null;
    const areaM2 = Math.abs(intPathArea2(clean)) * 0.5 / (CLIP_SCALE * CLIP_SCALE);
    return areaM2 >= MIN_RING_AREA_M2 ? clean : null;
}

// Lightly removes near-collinear redundant vertices (<= 3 cm perpendicular drift)
// along straight edges without shifting real corners or creating gaps between shared layers.
function simplifyCollinearIntPath(path, maxPerpMm = 30) {
    if (!path || path.length < 4) return path;
    const out = [];
    const n = path.length;
    for (let i = 0; i < n; i += 1) {
        const prev = out.length ? out[out.length - 1] : path[n - 1];
        const cur = path[i];
        const next = path[(i + 1) % n];
        const dx = next.x - prev.x;
        const dy = next.y - prev.y;
        const len = Math.hypot(dx, dy);
        if (len > 1) {
            const perp = Math.abs(dx * (cur.y - prev.y) - dy * (cur.x - prev.x)) / len;
            // Only drop strictly interior collinear points far from tile border
            if (perp <= maxPerpMm && Math.hypot(cur.x - prev.x, cur.y - prev.y) < 8000) {
                continue;
            }
        }
        out.push(cur);
    }
    return out.length >= 3 ? out : path;
}

function intPathToFloatRing(path) {
    // Drop only strictly collinear redundant vertices (<= 2 mm) so shared layer
    // boundaries never drift apart in opposite winding orders.
    const simp = simplifyCollinearIntPath(path, 2);
    const out = new Array(simp.length);
    for (let i = 0; i < simp.length; i += 1) {
        out[i] = [simp[i].x / CLIP_SCALE, simp[i].y / CLIP_SCALE];
    }
    return out;
}

function executeClipperToTree(clipType, subjects, clips = null) {
    if (!subjects || subjects.length === 0) return new PolyTree64();
    const clipper = new Clipper64();
    clipper.addSubject(subjects);
    if (clips && clips.length > 0) clipper.addClip(clips);
    const tree = new PolyTree64();
    clipper.execute(clipType, FillRule.NonZero, tree);
    return tree;
}

function extractPolygonsFromTree(tree) {
    const polygons = [];
    const paths = [];
    const visitOuter = (node) => {
        for (let i = 0; i < node.count; i += 1) {
            const child = node.child(i);
            const poly = sanitizeIntPath(child.poly);
            if (!poly) continue;
            const areaM2 = Math.abs(intPathArea2(poly)) * 0.5 / (CLIP_SCALE * CLIP_SCALE);
            if (areaM2 < MIN_RING_AREA_M2) continue;
            // Ensure outer ring has positive signed area for NonZero consistency
            const outerInt = intPathArea2(poly) >= 0 ? poly : [...poly].reverse();
            paths.push(outerInt);
            const holes = [];
            for (let j = 0; j < child.count; j += 1) {
                const holeNode = child.child(j);
                const holePoly = sanitizeIntPath(holeNode.poly);
                if (holePoly) {
                    const holeAreaM2 = Math.abs(intPathArea2(holePoly)) * 0.5 / (CLIP_SCALE * CLIP_SCALE);
                    if (holeAreaM2 >= MIN_RING_AREA_M2) {
                        const holeInt = intPathArea2(holePoly) <= 0 ? holePoly : [...holePoly].reverse();
                        paths.push(holeInt);
                        holes.push(intPathToFloatRing(holeInt));
                    }
                }
                // Islands inside holes become new outer polygons
                if (holeNode.count > 0) visitOuter(holeNode);
            }
            polygons.push({
                outer: intPathToFloatRing(outerInt),
                holes,
            });
        }
    };
    visitOuter(tree);
    return { polygons, paths };
}

// Partitions the exact tile rectangle [0, spanX] x [0, spanZ] into mutually
// disjoint ground surface layers in strict priority order. Every (x, z) inside
// the tile belongs to EXACTLY ONE surface layer (including the 'terrain'
// remainder). Zero overlaps, zero gaps.
export function partitionGroundLayers(frame, rawLayers, priorityOrder) {
    const maxXInt = Math.round(frame.spanX * CLIP_SCALE);
    const maxZInt = Math.round(frame.spanZ * CLIP_SCALE);
    const tileRect = [[
        { x: 0, y: 0 },
        { x: maxXInt, y: 0 },
        { x: maxXInt, y: maxZInt },
        { x: 0, y: maxZInt },
    ]];

    const result = {};
    let occupiedPaths = [];

    for (const kind of priorityOrder) {
        const rawPolys = rawLayers[kind] || [];
        if (!rawPolys.length) {
            result[kind] = [];
            continue;
        }
        const subjPaths = [];
        for (const poly of rawPolys) {
            // poly is { outer: [[x,z]...], holes: [[[x,z]...]] }
            const outer = ringToIntPath(poly.outer);
            if (!outer) continue;
            // Ensure outer positive winding, holes negative winding for NonZero FillRule
            subjPaths.push(intPathArea2(outer) >= 0 ? outer : [...outer].reverse());
            for (const h of poly.holes || []) {
                const hole = ringToIntPath(h);
                if (!hole) continue;
                subjPaths.push(intPathArea2(hole) <= 0 ? hole : [...hole].reverse());
            }
        }
        if (!subjPaths.length) {
            result[kind] = [];
            continue;
        }

        // 1. Intersect with exact tile rectangle (also unions all overlapping inputs of this kind!)
        const clippedTree = executeClipperToTree(ClipType.Intersection, subjPaths, tileRect);
        const clipped = extractPolygonsFromTree(clippedTree);
        if (!clipped.paths.length) {
            result[kind] = [];
            continue;
        }

        // 2. Subtract everything already claimed by higher-priority ground layers
        let finalLayer = clipped;
        if (occupiedPaths.length > 0) {
            const diffTree = executeClipperToTree(ClipType.Difference, clipped.paths, occupiedPaths);
            finalLayer = extractPolygonsFromTree(diffTree);
        }
        result[kind] = finalLayer.polygons;

        // 3. Merge into occupied footprint
        if (finalLayer.paths.length > 0) {
            if (occupiedPaths.length === 0) {
                occupiedPaths = finalLayer.paths;
            } else {
                const occTree = executeClipperToTree(ClipType.Union, [...occupiedPaths, ...finalLayer.paths]);
                occupiedPaths = extractPolygonsFromTree(occTree).paths;
            }
        }
    }

    // Remainder of tile rectangle becomes 'terrain' (default ground) -> 100% coverage!
    if (occupiedPaths.length > 0) {
        const remTree = executeClipperToTree(ClipType.Difference, tileRect, occupiedPaths);
        result.terrain = extractPolygonsFromTree(remTree).polygons;
    } else {
        result.terrain = [{
            outer: [[0, 0], [frame.spanX, 0], [frame.spanX, frame.spanZ], [0, frame.spanZ]],
            holes: [],
        }];
    }

    return result;
}

// ─── Convex Triangle x Convex Triangle Conforming Mesh Emitter ────────────────

function clipConvexPolyByEdge(poly, ax, az, bx, bz) {
    // Keep points on the positive side of directed edge a->b: (bx-ax)*(z-az) - (bz-az)*(x-ax) >= 0
    const n = poly.length;
    if (n < 3) return [];
    const dx = bx - ax;
    const dz = bz - az;
    const out = [];
    let prev = poly[n - 1];
    let prevSide = dx * (prev[1] - az) - dz * (prev[0] - ax);
    for (let i = 0; i < n; i += 1) {
        const cur = poly[i];
        const curSide = dx * (cur[1] - az) - dz * (cur[0] - ax);
        if (curSide >= -1e-7) {
            if (prevSide < -1e-7) {
                const t = prevSide / (prevSide - curSide);
                out.push([
                    prev[0] + (cur[0] - prev[0]) * t,
                    prev[1] + (cur[1] - prev[1]) * t,
                ]);
            }
            out.push(cur);
        } else if (prevSide >= -1e-7) {
            const t = prevSide / (prevSide - curSide);
            out.push([
                prev[0] + (cur[0] - prev[0]) * t,
                prev[1] + (cur[1] - prev[1]) * t,
            ]);
        }
        prev = cur;
        prevSide = curSide;
    }
    return out;
}

function clipTriangleToTerrainTri(p0, p1, p2, tri) {
    let poly = [p0, p1, p2];
    poly = clipConvexPolyByEdge(poly, tri.x0, tri.z0, tri.x1, tri.z1);
    if (poly.length < 3) return null;
    poly = clipConvexPolyByEdge(poly, tri.x1, tri.z1, tri.x2, tri.z2);
    if (poly.length < 3) return null;
    poly = clipConvexPolyByEdge(poly, tri.x2, tri.z2, tri.x0, tri.z0);
    return poly.length >= 3 ? poly : null;
}

// Emits a disjoint set of 2D polygons (with holes) conformed to every terrain
// leaf triangle they overlap. Guarantees exact shared elevation along all
// interior & inter-layer edges and zero chord-through-hill protrusions.
export function emitConformingGroundSurface(collector, polygons, terrainField, {
    verticalOffsetM = 0,
    fixedHeightAt = null,
    fixedNormalAt = null,
    flatUpNormal = false,
    excludePolygon = null,
} = {}) {
    if (!polygons?.length) return;
    const candidates = [];
    // Share vertices across adjacent clipped pieces (cuts vertex + normal buffers ~4x!)
    const vertMap = new Map();
    const getOrPushVertex = (vx, vy, vz, nx, ny, nz) => {
        // Quantize key to 2 mm horizontal / 2 mm vertical so coincident shared edges weld cleanly
        const key = `${Math.round(vx * 500)},${Math.round(vy * 500)},${Math.round(vz * 500)}`;
        const existing = vertMap.get(key);
        if (existing !== undefined) return existing;
        const idx = collector.pushVertex(vx, vy, vz, nx, ny, nz);
        vertMap.set(key, idx);
        return idx;
    };

    for (let pIdx = 0; pIdx < polygons.length; pIdx += 1) {
        const { outer, holes } = polygons[pIdx];
        if (!outer || outer.length < 3) continue;
        const flat = [];
        const holeIndices = [];
        for (const pt of outer) flat.push(pt[0], pt[1]);
        for (const h of holes || []) {
            if (!h || h.length < 3) continue;
            holeIndices.push(flat.length / 2);
            for (const pt of h) flat.push(pt[0], pt[1]);
        }
        const tris = earcut(flat, holeIndices.length ? holeIndices : undefined, 2);
        if (tris.length < 3) continue;

        for (let i = 0; i < tris.length; i += 3) {
            const ia = tris[i] * 2;
            const ib = tris[i + 1] * 2;
            const ic = tris[i + 2] * 2;
            let p0 = [flat[ia], flat[ia + 1]];
            let p1 = [flat[ib], flat[ib + 1]];
            let p2 = [flat[ic], flat[ic + 1]];
            const area2 = (p1[0] - p0[0]) * (p2[1] - p0[1]) - (p1[1] - p0[1]) * (p2[0] - p0[0]);
            if (Math.abs(area2) < 1e-6) continue;
            if (area2 < 0) { const tmp = p1; p1 = p2; p2 = tmp; }

            const minX = Math.min(p0[0], p1[0], p2[0]);
            const maxX = Math.max(p0[0], p1[0], p2[0]);
            const minZ = Math.min(p0[1], p1[1], p2[1]);
            const maxZ = Math.max(p0[1], p1[1], p2[1]);
            terrainField.queryTriangles(minX, maxX, minZ, maxZ, candidates);

            for (let k = 0; k < candidates.length; k += 1) {
                const t = candidates[k];
                const clipped = clipTriangleToTerrainTri(p0, p1, p2, t);
                if (!clipped) continue;

                // Filter out degenerate slivers
                let polyArea2 = 0;
                for (let m = 0; m < clipped.length; m += 1) {
                    const a = clipped[m];
                    const b = clipped[(m + 1) % clipped.length];
                    polyArea2 += a[0] * b[1] - b[0] * a[1];
                }
                if (Math.abs(polyArea2) < 1e-6) continue;

                if (excludePolygon) {
                    let cx = 0; let cz = 0;
                    let excluded = false;
                    for (let m = 0; m < clipped.length; m += 1) {
                        const vx = clipped[m][0];
                        const vz = clipped[m][1];
                        cx += vx;
                        cz += vz;
                        const vy = fixedHeightAt
                            ? fixedHeightAt(vx, vz, t)
                            : (t.heightAt(vx, vz) + verticalOffsetM);
                        if (excludePolygon(vx, vy, vz)) { excluded = true; break; }
                    }
                    if (excluded) continue;
                    cx /= clipped.length;
                    cz /= clipped.length;
                    const cy = fixedHeightAt
                        ? fixedHeightAt(cx, cz, t)
                        : (t.heightAt(cx, cz) + verticalOffsetM);
                    if (excludePolygon(cx, cy, cz)) continue;
                }

                const vertIndices = new Array(clipped.length);
                for (let m = 0; m < clipped.length; m += 1) {
                    const vx = clipped[m][0];
                    const vz = clipped[m][1];
                    const vy = fixedHeightAt
                        ? fixedHeightAt(vx, vz, t)
                        : (t.heightAt(vx, vz) + verticalOffsetM);
                    if (flatUpNormal) {
                        vertIndices[m] = getOrPushVertex(vx, vy, vz, 0, 1, 0);
                    } else if (fixedNormalAt) {
                        const n = fixedNormalAt(vx, vz, t);
                        vertIndices[m] = getOrPushVertex(vx, vy, vz, n[0], n[1], n[2]);
                    } else {
                        const n = terrainField.sampleNormal(vx, vz);
                        vertIndices[m] = getOrPushVertex(vx, vy, vz, n[0], n[1], n[2]);
                    }
                }
                // Fan-triangulate convex clipped polygon with upward +Y normal:
                for (let m = 1; m < clipped.length - 1; m += 1) {
                    const i0 = vertIndices[0];
                    const i1 = vertIndices[m];
                    const i2 = vertIndices[m + 1];
                    if (i0 === i1 || i1 === i2 || i0 === i2) continue;
                    const a = clipped[0];
                    const b = clipped[m];
                    const c = clipped[m + 1];
                    const ny = (b[1] - a[1]) * (c[0] - a[0]) - (b[0] - a[0]) * (c[1] - a[1]);
                    if (ny >= 0) collector.pushTri(i0, i1, i2);
                    else collector.pushTri(i0, i2, i1);
                }
            }
        }
    }
}

// Subdivides a 2D boundary segment (ax, az)->(bx, bz) at every terrain triangle
// edge it crosses so vertical curb/bank walls match adjacent ground edges exactly.
function subdivideSegmentAlongTerrain(ax, az, bx, bz, terrainField, candidates) {
    const minX = Math.min(ax, bx);
    const maxX = Math.max(ax, bx);
    const minZ = Math.min(az, bz);
    const maxZ = Math.max(az, bz);
    terrainField.queryTriangles(minX, maxX, minZ, maxZ, candidates);
    const ts = [0, 1];
    const dx = bx - ax;
    const dz = bz - az;

    for (let k = 0; k < candidates.length; k += 1) {
        const tri = candidates[k];
        const edges = [
            [tri.x0, tri.z0, tri.x1, tri.z1],
            [tri.x1, tri.z1, tri.x2, tri.z2],
            [tri.x2, tri.z2, tri.x0, tri.z0],
        ];
        for (const [ex0, ez0, ex1, ez1] of edges) {
            const edx = ex1 - ex0;
            const edz = ez1 - ez0;
            const denom = dx * edz - dz * edx;
            if (Math.abs(denom) < 1e-8) continue;
            const rx = ex0 - ax;
            const rz = ez0 - az;
            const t = (rx * edz - rz * edx) / denom;
            if (t <= 1e-5 || t >= 1 - 1e-5) continue;
            const u = (rx * dz - rz * dx) / denom;
            if (u >= -1e-5 && u <= 1 + 1e-5) ts.push(t);
        }
    }

    ts.sort((a, b) => a - b);
    const out = [];
    for (let i = 0; i < ts.length; i += 1) {
        if (i === 0 || ts[i] - ts[i - 1] > 1e-4) {
            const t = ts[i];
            out.push([ax + dx * t, az + dz * t]);
        }
    }
    return out;
}

function isTileBorderEdge(ax, az, bx, bz, spanX, spanZ) {
    return (ax <= BORDER_EPS_M && bx <= BORDER_EPS_M)
        || (ax >= spanX - BORDER_EPS_M && bx >= spanX - BORDER_EPS_M)
        || (az <= BORDER_EPS_M && bz <= BORDER_EPS_M)
        || (az >= spanZ - BORDER_EPS_M && bz >= spanZ - BORDER_EPS_M);
}

// Emits watertight vertical step walls (and optional top stone curb bevel) along
// the exact exterior & hole boundaries of a fused region (e.g. asphalt curb step
// from H - 0.12 m up to H, or recessed water bank from H - 0.35 m up to H).
export function emitConformingBoundaryWall(collector, polygons, terrainField, frame, {
    bottomOffsetM = -0.12,
    topOffsetM = 0,
    bevelWidthM = 0.16,
    bevelLiftM = 0.008,
    fixedBottomAt = null,
} = {}) {
    if (!polygons?.length) return;
    const candidates = [];

    const emitRing = (ring, isHole) => {
        if (!ring || ring.length < 3) return;
        // Outer rings are CCW positive in XZ (+area2), holes are CW negative (-area2).
        // Outward normal (pointing INTO adjacent sidewalk/bank, AWAY from asphalt/water):
        // For positive signed area (x-east, z-south), right-hand normal of (dx, dz) is (dz, -dx) pointing outward.
        let area2 = 0;
        for (let i = 0; i < ring.length; i += 1) {
            const a = ring[i];
            const b = ring[(i + 1) % ring.length];
            area2 += a[0] * b[1] - b[0] * a[1];
        }
        const expectedSign = isHole ? (area2 <= 0 ? 1 : -1) : (area2 >= 0 ? 1 : -1);
        const sign = expectedSign;

        for (let i = 0; i < ring.length; i += 1) {
            const a = ring[i];
            const b = ring[(i + 1) % ring.length];
            if (isTileBorderEdge(a[0], a[1], b[0], b[1], frame.spanX, frame.spanZ)) continue;
            const dx = b[0] - a[0];
            const dz = b[1] - a[1];
            const segLen = Math.hypot(dx, dz);
            if (segLen < 0.08) continue;
            const outNx = (sign * dz) / segLen;
            const outNz = (sign * -dx) / segLen;

            const pts = subdivideSegmentAlongTerrain(a[0], a[1], b[0], b[1], terrainField, candidates);
            for (let s = 0; s < pts.length - 1; s += 1) {
                const p0 = pts[s];
                const p1 = pts[s + 1];
                const h0 = terrainField.heightAt(p0[0], p0[1]);
                const h1 = terrainField.heightAt(p1[0], p1[1]);
                const yTop0 = h0 + topOffsetM;
                const yTop1 = h1 + topOffsetM;
                const yBot0 = fixedBottomAt ? Math.min(yTop0 - 0.02, fixedBottomAt(p0[0], p0[1], h0)) : (h0 + bottomOffsetM);
                const yBot1 = fixedBottomAt ? Math.min(yTop1 - 0.02, fixedBottomAt(p1[0], p1[1], h1)) : (h1 + bottomOffsetM);

                // Vertical curb/bank face facing INWARD toward road/water (-outNx, -outNz)
                // Emit indexed 4-vertex quad (cuts curb vertices by ~33% vs unwelded triangles)
                const vNx = -outNx;
                const vNz = -outNz;
                const vb0 = collector.pushVertex(p0[0], yBot0, p0[1], vNx, 0, vNz);
                const vb1 = collector.pushVertex(p1[0], yBot1, p1[1], vNx, 0, vNz);
                const vt1 = collector.pushVertex(p1[0], yTop1, p1[1], vNx, 0, vNz);
                const vt0 = collector.pushVertex(p0[0], yTop0, p0[1], vNx, 0, vNz);
                if (sign > 0) {
                    collector.pushTri(vb0, vb1, vt1);
                    collector.pushTri(vb0, vt1, vt0);
                } else {
                    collector.pushTri(vb1, vb0, vt0);
                    collector.pushTri(vb1, vt0, vt1);
                }

                // Optional crisp stone curb top cap extending outward onto the sidewalk edge
                if (bevelWidthM > 0.01) {
                    const ox0 = p0[0] + outNx * bevelWidthM;
                    const oz0 = p0[1] + outNz * bevelWidthM;
                    const ox1 = p1[0] + outNx * bevelWidthM;
                    const oz1 = p1[1] + outNz * bevelWidthM;
                    const yOut0 = terrainField.heightAt(ox0, oz0) + topOffsetM + bevelLiftM;
                    const yOut1 = terrainField.heightAt(ox1, oz1) + topOffsetM + bevelLiftM;
                    const yCap0 = yTop0 + bevelLiftM;
                    const yCap1 = yTop1 + bevelLiftM;
                    const c0 = collector.pushVertex(p0[0], yCap0, p0[1], 0, 1, 0);
                    const c1 = collector.pushVertex(p1[0], yCap1, p1[1], 0, 1, 0);
                    const c2 = collector.pushVertex(ox1, yOut1, oz1, 0, 1, 0);
                    const c3 = collector.pushVertex(ox0, yOut0, oz0, 0, 1, 0);
                    const ny = (p1[1] - p0[1]) * (ox1 - p0[0]) - (p1[0] - p0[0]) * (oz1 - p0[1]);
                    if (ny >= 0) {
                        collector.pushTri(c0, c1, c2);
                        collector.pushTri(c0, c2, c3);
                    } else {
                        collector.pushTri(c0, c2, c1);
                        collector.pushTri(c0, c3, c2);
                    }
                }
            }
        }
    };

    for (const poly of polygons) {
        emitRing(poly.outer, false);
        for (const h of poly.holes || []) emitRing(h, true);
    }
}

function pushOrientedCivilTri(collector, a, b, c, fnx, fny, fnz) {
    const e1x = b[0] - a[0]; const e1y = b[1] - a[1]; const e1z = b[2] - a[2];
    const e2x = c[0] - a[0]; const e2y = c[1] - a[1]; const e2z = c[2] - a[2];
    const nx = e1y * e2z - e1z * e2y;
    const ny = e1z * e2x - e1x * e2z;
    const nz = e1x * e2y - e1y * e2x;
    const dot = nx * fnx + ny * fny + nz * fnz;
    const va = collector.pushVertex(a[0], a[1], a[2], fnx, fny, fnz);
    const vb = collector.pushVertex(b[0], b[1], b[2], fnx, fny, fnz);
    const vc = collector.pushVertex(c[0], c[1], c[2], fnx, fny, fnz);
    if (dot >= 0) collector.pushTri(va, vb, vc);
    else collector.pushTri(va, vc, vb);
}

function pushOrientedCivilQuad(collector, a, b, c, d, targetNx, targetNy, targetNz) {
    const nLen = Math.hypot(targetNx, targetNy, targetNz) || 1;
    const fnx = targetNx / nLen; const fny = targetNy / nLen; const fnz = targetNz / nLen;
    pushOrientedCivilTri(collector, a, b, c, fnx, fny, fnz);
    pushOrientedCivilTri(collector, a, c, d, fnx, fny, fnz);
}

// Emits watertight boundary transitions along engineered civil formations (roads,
// railways, roadside sidewalks, footpaths, cycleways):
//   - At-grade street edges (|delta| <= 0.28 m) get crisp 12 cm stone curbs
//   - Embankments (yIn > yOut) get solid outward concrete/stone retaining walls + coping + guardrails
//   - Cuttings (yOut > yIn) get solid inward concrete/stone retaining walls + coping
//   - Zero dead-zones: EVERY shared boundary edge with |delta| > 0.02 m is sealed watertight.
export function emitCivilFormationBoundaryWalls({
    curbCollector,
    wallCollector,
    polygons,
    terrainField,
    frame,
    innerHeightAt,
    outerHeightAt,
    allowCurb = true,
    allowGuardrail = false,
    bevelWidthM = 0.16,
    bevelLiftM = 0.008,
    excludePolygon = null,
    tunnelCeilingAt = null,
    emittedEdgeKeys = null,
    outWalls = null,
}) {
    if (!polygons?.length) return;
    const candidates = [];

    const edgeKey = (ax, az, bx, bz) => {
        const qx0 = Math.round(ax * 5); const qz0 = Math.round(az * 5);
        const qx1 = Math.round(bx * 5); const qz1 = Math.round(bz * 5);
        return (qx0 < qx1 || (qx0 === qx1 && qz0 <= qz1))
            ? `${qx0},${qz0}|${qx1},${qz1}`
            : `${qx1},${qz1}|${qx0},${qz0}`;
    };

    const emitCopingBeam = (col, p0, p1, top0, top1, faceNx, faceNz, capW, capH) => {
        // Place coping straddling the retaining wall edge (extending capW toward the higher side)
        const f0B = [p0[0], top0 - 0.04, p0[1]];
        const f1B = [p1[0], top1 - 0.04, p1[1]];
        const f0T = [p0[0], top0 + capH, p0[1]];
        const f1T = [p1[0], top1 + capH, p1[1]];
        const b0B = [p0[0] - faceNx * capW, top0 - 0.04, p0[1] - faceNz * capW];
        const b1B = [p1[0] - faceNx * capW, top1 - 0.04, p1[1] - faceNz * capW];
        const b0T = [p0[0] - faceNx * capW, top0 + capH, p0[1] - faceNz * capW];
        const b1T = [p1[0] - faceNx * capW, top1 + capH, p1[1] - faceNz * capW];
        pushOrientedCivilQuad(col, f0T, f1T, b1T, b0T, 0, 1, 0);
        pushOrientedCivilQuad(col, f0B, f1B, f1T, f0T, faceNx, 0, faceNz);
        pushOrientedCivilQuad(col, b1B, b0B, b0T, b1T, -faceNx, 0, -faceNz);
    };

    const emitRing = (ring, isHole) => {
        if (!ring || ring.length < 3) return;
        let area2 = 0;
        for (let i = 0; i < ring.length; i += 1) {
            const a = ring[i];
            const b = ring[(i + 1) % ring.length];
            area2 += a[0] * b[1] - b[0] * a[1];
        }
        const sign = isHole ? (area2 <= 0 ? 1 : -1) : (area2 >= 0 ? 1 : -1);

        for (let i = 0; i < ring.length; i += 1) {
            const a = ring[i];
            const b = ring[(i + 1) % ring.length];
            if (isTileBorderEdge(a[0], a[1], b[0], b[1], frame.spanX, frame.spanZ)) continue;
            const dx = b[0] - a[0];
            const dz = b[1] - a[1];
            const segLen = Math.hypot(dx, dz);
            if (segLen < 0.08) continue;
            const outNx = (sign * dz) / segLen;
            const outNz = (sign * -dx) / segLen;

            const pts = subdivideSegmentAlongTerrain(a[0], a[1], b[0], b[1], terrainField, candidates);
            for (let s = 0; s < pts.length - 1; s += 1) {
                const p0 = pts[s];
                const p1 = pts[s + 1];
                if (Math.hypot(p1[0] - p0[0], p1[1] - p0[1]) < 0.05) continue;

                const ek = emittedEdgeKeys ? edgeKey(p0[0], p0[1], p1[0], p1[1]) : null;
                if (ek && emittedEdgeKeys.has(ek)) continue;

                const yIn0 = innerHeightAt(p0[0], p0[1]);
                const yIn1 = innerHeightAt(p1[0], p1[1]);
                const yOut0 = outerHeightAt(p0[0], p0[1], outNx, outNz);
                const yOut1 = outerHeightAt(p1[0], p1[1], outNx, outNz);
                const mx = (p0[0] + p1[0]) * 0.5;
                const mz = (p0[1] + p1[1]) * 0.5;
                const my = 0.25 * (yIn0 + yIn1 + yOut0 + yOut1);
                if (excludePolygon && excludePolygon(mx, my, mz)) continue;

                const d0 = yIn0 - yOut0;
                const d1 = yIn1 - yOut1;
                const maxPos = Math.max(d0, d1); // formation ABOVE adjacent (embankment / fill)
                const maxNeg = Math.max(-d0, -d1); // formation BELOW adjacent (curb or cut)

                if (maxPos <= 0.018 && maxNeg <= 0.018) continue;
                if (ek) emittedEdgeKeys.add(ek);

                // Case 1: Standard at-grade road curb (sidewalk/ground is 2.5..28 cm above asphalt)
                if (allowCurb && maxPos <= 0.06 && maxNeg >= 0.025 && maxNeg <= 0.28) {
                    const vb0 = curbCollector.pushVertex(p0[0], Math.min(yIn0, yOut0 - 0.02), p0[1], -outNx, 0, -outNz);
                    const vb1 = curbCollector.pushVertex(p1[0], Math.min(yIn1, yOut1 - 0.02), p1[1], -outNx, 0, -outNz);
                    const vt1 = curbCollector.pushVertex(p1[0], yOut1, p1[1], -outNx, 0, -outNz);
                    const vt0 = curbCollector.pushVertex(p0[0], yOut0, p0[1], -outNx, 0, -outNz);
                    if (sign > 0) {
                        curbCollector.pushTri(vb0, vb1, vt1);
                        curbCollector.pushTri(vb0, vt1, vt0);
                    } else {
                        curbCollector.pushTri(vb1, vb0, vt0);
                        curbCollector.pushTri(vb1, vt0, vt1);
                    }
                    if (bevelWidthM > 0.01) {
                        const ox0 = p0[0] + outNx * bevelWidthM;
                        const oz0 = p0[1] + outNz * bevelWidthM;
                        const ox1 = p1[0] + outNx * bevelWidthM;
                        const oz1 = p1[1] + outNz * bevelWidthM;
                        const yCap0 = yOut0 + bevelLiftM;
                        const yCap1 = yOut1 + bevelLiftM;
                        const yFar0 = outerHeightAt(ox0, oz0, outNx, outNz) + bevelLiftM;
                        const yFar1 = outerHeightAt(ox1, oz1, outNx, outNz) + bevelLiftM;
                        pushOrientedCivilQuad(
                            curbCollector,
                            [p0[0], yCap0, p0[1]],
                            [p1[0], yCap1, p1[1]],
                            [ox1, yFar1, oz1],
                            [ox0, yFar0, oz0],
                            0, 1, 0,
                        );
                    }
                    continue;
                }

                // Case 2: Engineered Embankment / Fill Retaining Wall (formation higher than adjacent ground)
                // Zero dead-zone: covers any positive step > 1.8 cm!
                if (maxPos >= maxNeg) {
                    const top0 = Math.max(yIn0, yOut0) + 0.04;
                    const top1 = Math.max(yIn1, yOut1) + 0.04;
                    let bot0 = Math.min(yOut0, yIn0 - 0.18) - 0.45;
                    let bot1 = Math.min(yOut1, yIn1 - 0.18) - 0.45;
                    if (tunnelCeilingAt) {
                        const tc0 = tunnelCeilingAt(p0[0], p0[1]);
                        const tc1 = tunnelCeilingAt(p1[0], p1[1]);
                        if (finite(tc0)) bot0 = Math.max(bot0, tc0);
                        if (finite(tc1)) bot1 = Math.max(bot1, tc1);
                        if (top0 <= bot0 + 0.04 && top1 <= bot1 + 0.04) continue;
                    }
                    pushOrientedCivilQuad(
                        wallCollector,
                        [p0[0], bot0, p0[1]],
                        [p1[0], bot1, p1[1]],
                        [p1[0], top1, p1[1]],
                        [p0[0], top0, p0[1]],
                        outNx, 0, outNz,
                    );
                    if (d0 * d1 < 0) {
                        // Cut-to-fill transition segment: seal inward face too so neither side backfaces
                        pushOrientedCivilQuad(
                            wallCollector,
                            [p0[0], bot0, p0[1]],
                            [p1[0], bot1, p1[1]],
                            [p1[0], top1, p1[1]],
                            [p0[0], top0, p0[1]],
                            -outNx, 0, -outNz,
                        );
                    }
                    if (maxPos >= 0.55) {
                        emitCopingBeam(wallCollector, p0, p1, top0, top1, outNx, outNz, 0.26, 0.20);
                    }
                    // Embankment safety guardrail along high drops (>= 1.5 m)
                    if (allowGuardrail && maxPos >= 1.5) {
                        const railH = 0.92;
                        const railThick = 0.09;
                        const rxOff = -outNx * 0.12;
                        const rzOff = -outNz * 0.12;
                        const q0 = [p0[0] + rxOff, p0[1] + rzOff];
                        const q1 = [p1[0] + rxOff, p1[1] + rzOff];
                        // Continuous horizontal guardrail beam (both faces + top cap)
                        emitCopingBeam(wallCollector, q0, q1, top0 + railH - railThick, top1 + railH - railThick, outNx, outNz, 0.08, railThick);
                        // Vertical post at start of sub-segment when spaced >= 1.8 m
                        if (s === 0 || (s % 2 === 0 && Math.hypot(p1[0] - p0[0], p1[1] - p0[1]) >= 1.2)) {
                            const pw = 0.06;
                            const tx = (p1[0] - p0[0]) / (Math.hypot(p1[0] - p0[0], p1[1] - p0[1]) || 1);
                            const tz = (p1[1] - p0[1]) / (Math.hypot(p1[0] - p0[0], p1[1] - p0[1]) || 1);
                            const aP = [q0[0] - tx * pw, q0[1] - tz * pw];
                            const bP = [q0[0] + tx * pw, q0[1] + tz * pw];
                            emitCopingBeam(wallCollector, aP, bP, top0, top0, outNx, outNz, 0.08, railH - railThick);
                        }
                    }
                    if (outWalls && maxPos >= 1.1) {
                        outWalls.push(p0[0], p0[1], p1[0], p1[1], Math.min(bot0, bot1), Math.max(top0, top1) + (allowGuardrail && maxPos >= 1.5 ? 0.92 : 0), outNx, outNz);
                    }
                    continue;
                }

                // Case 3: Engineered Cutting Retaining Wall (adjacent ground higher than formation)
                // Zero dead-zone: covers any negative step not handled by Case 1 curb!
                {
                    let bot0 = Math.min(yIn0, yOut0 - 0.18) - 0.40;
                    let bot1 = Math.min(yIn1, yOut1 - 0.18) - 0.40;
                    const top0 = Math.max(yIn0, yOut0) + 0.08;
                    const top1 = Math.max(yIn1, yOut1) + 0.08;
                    if (tunnelCeilingAt) {
                        const tc0 = tunnelCeilingAt(p0[0], p0[1]);
                        const tc1 = tunnelCeilingAt(p1[0], p1[1]);
                        if (finite(tc0)) bot0 = Math.max(bot0, tc0);
                        if (finite(tc1)) bot1 = Math.max(bot1, tc1);
                        if (top0 <= bot0 + 0.04 && top1 <= bot1 + 0.04) continue;
                    }
                    pushOrientedCivilQuad(
                        wallCollector,
                        [p0[0], bot0, p0[1]],
                        [p1[0], bot1, p1[1]],
                        [p1[0], top1, p1[1]],
                        [p0[0], top0, p0[1]],
                        -outNx, 0, -outNz,
                    );
                    if (d0 * d1 < 0) {
                        pushOrientedCivilQuad(
                            wallCollector,
                            [p0[0], bot0, p0[1]],
                            [p1[0], bot1, p1[1]],
                            [p1[0], top1, p1[1]],
                            [p0[0], top0, p0[1]],
                            outNx, 0, outNz,
                        );
                    }
                    if (maxNeg >= 0.65) {
                        emitCopingBeam(wallCollector, p0, p1, top0, top1, -outNx, -outNz, 0.28, 0.18);
                    }
                    if (outWalls && maxNeg >= 1.1) {
                        outWalls.push(p0[0], p0[1], p1[0], p1[1], Math.min(bot0, bot1), Math.max(top0, top1), -outNx, -outNz);
                    }
                }
            }
        }
    };

    for (const poly of polygons) {
        emitRing(poly.outer, false);
        for (const h of poly.holes || []) emitRing(h, true);
    }
}

// Builds a buffered polygon ribbon around a 2D polyline (for footpaths or heavy-rail ballast).
export function bufferPolylineToPolygons(line, halfW) {
    if (!Array.isArray(line) || line.length < 2 || !(halfW > 0.05)) return [];
    const out = [];
    for (let i = 0; i < line.length - 1; i += 1) {
        const a = line[i];
        const b = line[i + 1];
        const dx = b[0] - a[0];
        const dz = b[1] - a[1];
        const len = Math.hypot(dx, dz);
        if (len < 0.05) continue;
        const ux = dx / len;
        const uz = dz / len;
        const rx = -uz * halfW;
        const rz = ux * halfW;
        // Extend ends slightly by halfW*0.35 so miter joints fuse cleanly in Clipper2 union
        const ex = ux * (halfW * 0.35);
        const ez = uz * (halfW * 0.35);
        out.push({
            outer: [
                [a[0] - ex - rx, a[1] - ez - rz],
                [b[0] + ex - rx, b[1] + ez - rz],
                [b[0] + ex + rx, b[1] + ez + rz],
                [a[0] - ex + rx, a[1] - ez + rz],
            ],
            holes: [],
        });
    }
    return out;
}
