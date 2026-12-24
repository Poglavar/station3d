// First-principles civil formation compiler for baked Station3D tiles.
// Pure JS (no DOM or Three.js dependencies), 100% city-agnostic.
//
// Solves smooth, grade-limited, junction-locked longitudinal vertical alignments
// for heavy rail, tram, and road corridors and provides exact level cross-section
// elevation + surface-normal evaluators so roads and railways ride as engineered
// formations (never draping sideways across steep hillsides), with automatic
// retaining walls and parapets wherever a formation cuts into or rises above
// adjacent ground.

const HEAVY_RAIL_MAX_GRADE = 0.025; // 2.5% mainline rail grade cap
const TRAM_MAX_GRADE = 0.06;        // 6.0% urban tram grade cap
const ROAD_MAX_GRADE = 0.13;        // 13.0% urban road grade cap
const SAMPLE_STEP_M = 4.0;
const RAIL_SMOOTH_RADIUS_M = 28.0;
const RAIL_SMOOTH_SIGMA_M = 12.5;
const ROAD_SMOOTH_RADIUS_M = 22.0;
const ROAD_SMOOTH_SIGMA_M = 9.5;
const GRID_CELL_M = 16.0;
const JUNCTION_SNAP_M = 0.75;
const JUNCTION_MAX_VERT_DIFF_M = 2.6;
const JUNCTION_BLEND_DIST_M = 14.0;
const PORTAL_PIN_DIST_M = 6.5;
const SIDEWALK_FULL_LOCK_MARGIN_M = 2.4;
const SIDEWALK_EASE_END_MARGIN_M = 6.5;

function finite(v) {
    return typeof v === 'number' && Number.isFinite(v);
}

function dirUnit(a, b) {
    const dx = b[0] - a[0];
    const dz = b[1] - a[1];
    const l = Math.hypot(dx, dz);
    return l > 1e-4 ? [dx / l, dz / l] : null;
}

function polylineLength(line) {
    let total = 0;
    for (let i = 1; i < line.length; i += 1) {
        total += Math.hypot(line[i][0] - line[i - 1][0], line[i][1] - line[i - 1][1]);
    }
    return total;
}

function stitchCorridors(entries) {
    if (!entries?.length) return [];
    const sorted = entries
        .filter(e => Array.isArray(e?.line) && e.line.length >= 2)
        .map(e => ({ ...e, line: e.line.slice() }))
        .sort((a, b) => polylineLength(b.line) - polylineLength(a.line));
    const used = new Uint8Array(sorted.length);
    const out = [];

    for (let i = 0; i < sorted.length; i += 1) {
        if (used[i]) continue;
        used[i] = 1;
        let chain = sorted[i].line.slice();
        let halfW = sorted[i].halfW;
        const kind = sorted[i].kind;
        let grew = true;
        while (grew) {
            grew = false;
            for (let j = 0; j < sorted.length; j += 1) {
                if (used[j] || sorted[j].kind !== kind) continue;
                const c = sorted[j].line;
                const head = chain[0];
                const tail = chain[chain.length - 1];
                const c0 = c[0];
                const c1 = c[c.length - 1];
                const tailDir = dirUnit(chain[chain.length - 2], tail);
                const headDir = dirUnit(head, chain[1]);
                const cStartDir = dirUnit(c0, c[1]);
                const cEndDir = dirUnit(c[c.length - 2], c1);
                const forwardOk = (u, v) => Boolean(u && v && (u[0] * v[0] + u[1] * v[1]) >= 0.45);
                if (Math.hypot(tail[0] - c0[0], tail[1] - c0[1]) <= 0.55 && forwardOk(tailDir, cStartDir)) {
                    chain = chain.concat(c.slice(1));
                } else if (Math.hypot(tail[0] - c1[0], tail[1] - c1[1]) <= 0.55 && cEndDir && forwardOk(tailDir, [-cEndDir[0], -cEndDir[1]])) {
                    chain = chain.concat(c.slice(0, -1).reverse());
                } else if (Math.hypot(head[0] - c1[0], head[1] - c1[1]) <= 0.55 && forwardOk(cEndDir, headDir)) {
                    chain = c.slice(0, -1).concat(chain);
                } else if (Math.hypot(head[0] - c0[0], head[1] - c0[1]) <= 0.55 && cStartDir && forwardOk([-cStartDir[0], -cStartDir[1]], headDir)) {
                    chain = c.slice(1).reverse().concat(chain);
                } else {
                    continue;
                }
                halfW = Math.max(halfW, sorted[j].halfW);
                used[j] = 1;
                grew = true;
                break;
            }
        }
        out.push({ kind, halfW, line: chain });
    }
    return out;
}

function resamplePolyline(line, stepM = SAMPLE_STEP_M) {
    const pts = [[line[0][0], line[0][1]]];
    const dists = [0];
    let total = 0;
    for (let i = 1; i < line.length; i += 1) {
        const a = line[i - 1];
        const b = line[i];
        const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
        if (len < 0.05) continue;
        const steps = Math.max(1, Math.ceil(len / stepM));
        for (let s = 1; s <= steps; s += 1) {
            const t = s / steps;
            const px = a[0] + (b[0] - a[0]) * t;
            const pz = a[1] + (b[1] - a[1]) * t;
            total += len / steps;
            pts.push([px, pz]);
            dists.push(total);
        }
    }
    return { pts, dists: Float64Array.from(dists) };
}

// Local linear Gaussian regression along 1D chainage `dists`:
// Preserves sustained climbs/descents with zero crest/valley lag while rejecting
// short-wave LiDAR/DTM noise and cross-slope cell ripples.
function localLinearGaussianSmooth(dists, rawY, radiusM, sigmaM) {
    const n = rawY.length;
    const out = new Float64Array(n);
    const invTwoSig2 = 1 / (2 * sigmaM * sigmaM);

    for (let i = 0; i < n; i += 1) {
        const s0 = dists[i];
        let sw = 0;
        let swx = 0;
        let swxx = 0;
        let swy = 0;
        let swxy = 0;

        for (let j = i; j >= 0; j -= 1) {
            const ds = dists[j] - s0;
            if (-ds > radiusM) break;
            const w = Math.exp(-(ds * ds) * invTwoSig2);
            const y = rawY[j];
            sw += w;
            swx += w * ds;
            swxx += w * ds * ds;
            swy += w * y;
            swxy += w * ds * y;
        }
        for (let j = i + 1; j < n; j += 1) {
            const ds = dists[j] - s0;
            if (ds > radiusM) break;
            const w = Math.exp(-(ds * ds) * invTwoSig2);
            const y = rawY[j];
            sw += w;
            swx += w * ds;
            swxx += w * ds * ds;
            swy += w * y;
            swxy += w * ds * y;
        }

        const det = sw * swxx - swx * swx;
        if (Math.abs(det) > 1e-6 && sw > 1e-6) {
            out[i] = (swxx * swy - swx * swxy) / det;
        } else {
            out[i] = sw > 1e-6 ? swy / sw : rawY[i];
        }
    }
    return out;
}

// Enforces a symmetric longitudinal grade limit |dy/ds| <= maxGrade using exact
// O(n) pinned-anchor Lipschitz cones followed by bidirectional relaxation until
// convergence so rail approaches leaving tunnel portals strictly obey <= 2.5% grade.
function enforceMaxGrade(dists, ys, maxGrade, pinned = null) {
    const n = ys.length;
    if (n < 2) return ys;
    const out = Float64Array.from(ys);

    // Exact O(n) hard envelope from all pinned anchors (tunnel portals / bridge abutments)
    const lo = new Float64Array(n).fill(-Infinity);
    const hi = new Float64Array(n).fill(Infinity);
    let hasPinned = false;
    if (pinned) {
        for (let i = 0; i < n; i += 1) {
            if (pinned[i]) {
                lo[i] = out[i];
                hi[i] = out[i];
                hasPinned = true;
            }
        }
        if (hasPinned) {
            for (let i = 1; i < n; i += 1) {
                const maxDy = Math.max(0.05, dists[i] - dists[i - 1]) * maxGrade;
                if (lo[i - 1] - maxDy > lo[i]) lo[i] = lo[i - 1] - maxDy;
                if (hi[i - 1] + maxDy < hi[i]) hi[i] = hi[i - 1] + maxDy;
            }
            for (let i = n - 2; i >= 0; i -= 1) {
                const maxDy = Math.max(0.05, dists[i + 1] - dists[i]) * maxGrade;
                if (lo[i + 1] - maxDy > lo[i]) lo[i] = lo[i + 1] - maxDy;
                if (hi[i + 1] + maxDy < hi[i]) hi[i] = hi[i + 1] + maxDy;
            }
            for (let i = 0; i < n; i += 1) {
                if (lo[i] <= hi[i]) {
                    if (out[i] < lo[i]) out[i] = lo[i];
                    else if (out[i] > hi[i]) out[i] = hi[i];
                }
            }
        }
    }

    const maxIters = Math.min(256, Math.max(48, n * 2));
    for (let iter = 0; iter < maxIters; iter += 1) {
        let changed = false;
        for (let i = 1; i < n; i += 1) {
            const ds = Math.max(0.05, dists[i] - dists[i - 1]);
            const maxDy = ds * maxGrade;
            const diff = out[i] - out[i - 1];
            if (Math.abs(diff) > maxDy + 1e-4) {
                const excess = (Math.abs(diff) - maxDy) * Math.sign(diff);
                const p0 = pinned?.[i - 1];
                const p1 = pinned?.[i];
                if (p0 && !p1) {
                    out[i] -= excess;
                } else if (!p0 && p1) {
                    out[i - 1] += excess;
                } else if (!p0 && !p1) {
                    out[i - 1] += excess * 0.5;
                    out[i] -= excess * 0.5;
                }
                changed = true;
            }
        }
        for (let i = n - 2; i >= 0; i -= 1) {
            const ds = Math.max(0.05, dists[i + 1] - dists[i]);
            const maxDy = ds * maxGrade;
            const diff = out[i + 1] - out[i];
            if (Math.abs(diff) > maxDy + 1e-4) {
                const excess = (Math.abs(diff) - maxDy) * Math.sign(diff);
                const p0 = pinned?.[i];
                const p1 = pinned?.[i + 1];
                if (p0 && !p1) {
                    out[i + 1] -= excess;
                } else if (!p0 && p1) {
                    out[i] += excess;
                } else if (!p0 && !p1) {
                    out[i] += excess * 0.5;
                    out[i + 1] -= excess * 0.5;
                }
                changed = true;
            }
        }
        if (hasPinned) {
            for (let i = 0; i < n; i += 1) {
                if (!pinned[i] && lo[i] <= hi[i]) {
                    if (out[i] < lo[i]) out[i] = lo[i];
                    else if (out[i] > hi[i]) out[i] = hi[i];
                }
            }
        }
        if (!changed) break;
    }
    return out;
}

function buildSpatialSegmentIndex(corridors, frame, padReachM = 6.0) {
    const padX = 48.0;
    const padZ = 48.0;
    const minX = -padX;
    const minZ = -padZ;
    const cols = Math.max(1, Math.ceil((frame.spanX + padX * 2) / GRID_CELL_M));
    const rows = Math.max(1, Math.ceil((frame.spanZ + padZ * 2) / GRID_CELL_M));
    const buckets = new Array(cols * rows);
    const segments = [];

    for (const cor of corridors) {
        const { pts, ys, halfW, kind } = cor;
        for (let i = 0; i < pts.length - 1; i += 1) {
            const ax = pts[i][0];
            const az = pts[i][1];
            const bx = pts[i + 1][0];
            const bz = pts[i + 1][1];
            const dx = bx - ax;
            const dz = bz - az;
            const lenSq = dx * dx + dz * dz;
            if (lenSq < 1e-4) continue;
            const len = Math.sqrt(lenSq);
            const seg = {
                ax, az, bx, bz, dx, dz, lenSq, len,
                ay: ys[i],
                by: ys[i + 1],
                halfW,
                kind,
                slope: (ys[i + 1] - ys[i]) / len,
                ux: dx / len,
                uz: dz / len,
            };
            const segIdx = segments.length;
            segments.push(seg);

            const r = halfW + padReachM;
            const c0 = Math.max(0, Math.floor((Math.min(ax, bx) - r - minX) / GRID_CELL_M));
            const c1 = Math.min(cols - 1, Math.floor((Math.max(ax, bx) + r - minX) / GRID_CELL_M));
            const r0 = Math.max(0, Math.floor((Math.min(az, bz) - r - minZ) / GRID_CELL_M));
            const r1 = Math.min(rows - 1, Math.floor((Math.max(az, bz) + r - minZ) / GRID_CELL_M));
            for (let row = r0; row <= r1; row += 1) {
                for (let col = c0; col <= c1; col += 1) {
                    const bi = row * cols + col;
                    let bucket = buckets[bi];
                    if (!bucket) buckets[bi] = bucket = [];
                    bucket.push(segIdx);
                }
            }
        }
    }

    function query(x, z, extraReachM = 3.5) {
        const col = Math.floor((x - minX) / GRID_CELL_M);
        const row = Math.floor((z - minZ) / GRID_CELL_M);
        if (col < 0 || col >= cols || row < 0 || row >= rows) return null;
        const bucket = buckets[row * cols + col];
        if (!bucket) return null;

        let bestDist = Infinity;
        let bestSeg = null;
        let bestY = 0;
        let sumW = 0;
        let sumWY = 0;
        let sumWNx = 0;
        let sumWNy = 0;
        let sumWNz = 0;

        for (let k = 0; k < bucket.length; k += 1) {
            const seg = segments[bucket[k]];
            const t = Math.max(0, Math.min(1, ((x - seg.ax) * seg.dx + (z - seg.az) * seg.dz) / seg.lenSq));
            const px = seg.ax + seg.dx * t;
            const pz = seg.az + seg.dz * t;
            const dist = Math.hypot(x - px, z - pz);
            const reach = seg.halfW + extraReachM;
            if (dist > reach) continue;
            const y = seg.ay + (seg.by - seg.ay) * t;
            // Longitudinal deck normal: completely level transversely (0° cross-slope),
            // tilted strictly along the corridor's longitudinal grade.
            const nx = -seg.ux * seg.slope;
            const ny = 1.0;
            const nz = -seg.uz * seg.slope;
            const nLen = Math.hypot(nx, ny, nz) || 1;
            if (dist < bestDist) {
                bestDist = dist;
                bestSeg = seg;
                bestY = y;
            }
            // Inverse-distance weight sharply favors the owning corridor while smoothly
            // blending across road intersections and parallel multi-track yards.
            const edgeDist = Math.max(0, dist - seg.halfW);
            const w = 1 / (0.12 + edgeDist * edgeDist * 1.8 + dist * 0.04);
            sumW += w;
            sumWY += w * y;
            sumWNx += w * (nx / nLen);
            sumWNy += w * (ny / nLen);
            sumWNz += w * (nz / nLen);
        }

        if (!bestSeg || sumW <= 0) return null;
        const nyLen = Math.hypot(sumWNx, sumWNy, sumWNz) || 1;
        return {
            y: sumWY / sumW,
            nearestY: bestY,
            dist: bestDist,
            edgeDist: Math.max(0, bestDist - bestSeg.halfW),
            halfW: bestSeg.halfW,
            normal: [sumWNx / nyLen, sumWNy / nyLen, sumWNz / nyLen],
        };
    }

    return { segments, query };
}

// Plans engineered vertical profiles & level cross-sections for all ground-level rail
// and road corridors in a tile before terrain meshing runs.
export function planCivilFormations({
    railEntries = [],
    roadEntries = [],
    tunnelPortals = [],
    sampleRawElevation,
    frame,
    preSolvedRailCorridors = null,
    preSolvedRoadCorridors = null,
}) {
    const hydratePreSolved = (list) => (list || [])
        .filter(c => Array.isArray(c?.pts) && c.pts.length >= 2 && c.ys?.length === c.pts.length)
        .map((c) => {
            const n = c.pts.length;
            const dists = new Float64Array(n);
            const pinned = new Uint8Array(n);
            for (let i = 1; i < n; i += 1) {
                dists[i] = dists[i - 1] + Math.hypot(c.pts[i][0] - c.pts[i - 1][0], c.pts[i][1] - c.pts[i - 1][1]);
            }
            // Pin vertices outside or within 4 m of the tile boundary so per-tile abutment
            // micro-ramps can never shift shared cross-tile seam elevations!
            for (let i = 0; i < n; i += 1) {
                const [px, pz] = c.pts[i];
                if (px <= 4.0 || px >= frame.spanX - 4.0 || pz <= 4.0 || pz >= frame.spanZ - 4.0) {
                    pinned[i] = 1;
                }
            }
            return {
                kind: c.kind,
                halfW: c.halfW,
                pts: c.pts,
                dists,
                ys: Float64Array.from(c.ys),
                pinned,
            };
        });

    const stitchedRail = preSolvedRailCorridors ? null : stitchCorridors(railEntries);
    const stitchedRoad = preSolvedRoadCorridors ? null : stitchCorridors(roadEntries);

    const solveGroup = (stitched, isRail) => {
        const solved = [];
        for (const item of stitched) {
            const { pts, dists } = resamplePolyline(item.line, SAMPLE_STEP_M);
            if (pts.length < 2) continue;
            const n = pts.length;
            const rawY = new Float64Array(n);
            const pinned = new Uint8Array(n);

            for (let i = 0; i < n; i += 1) {
                const [px, pz] = pts[i];
                let y = sampleRawElevation(px, pz);
                if (!finite(y)) y = 0;

                // Anchor open-air rail/road approaches smoothly to matching tunnel portal floorY
                for (const p of tunnelPortals) {
                    if ((p.category === 'rail') !== isRail) continue;
                    const dx = px - p.x;
                    const dz = pz - p.z;
                    const u = dx * p.ux + dz * p.uz;
                    const r = Math.abs(dx * p.rx + dz * p.rz);
                    if (u >= -PORTAL_PIN_DIST_M && u <= 4.0 && r <= p.clearHalfW + 3.5) {
                        y = p.floorY;
                        pinned[i] = 1;
                        break;
                    }
                }
                rawY[i] = y;
            }

            const smoothRadius = isRail
                ? (item.kind === 'rail' ? RAIL_SMOOTH_RADIUS_M : ROAD_SMOOTH_RADIUS_M)
                : ROAD_SMOOTH_RADIUS_M;
            const smoothSigma = isRail
                ? (item.kind === 'rail' ? RAIL_SMOOTH_SIGMA_M : ROAD_SMOOTH_SIGMA_M)
                : ROAD_SMOOTH_SIGMA_M;
            const maxGrade = isRail
                ? (item.kind === 'rail' ? HEAVY_RAIL_MAX_GRADE : TRAM_MAX_GRADE)
                : ROAD_MAX_GRADE;

            const smoothed = localLinearGaussianSmooth(dists, rawY, smoothRadius, smoothSigma);
            for (let i = 0; i < n; i += 1) {
                if (pinned[i]) smoothed[i] = rawY[i];
            }
            const graded = enforceMaxGrade(dists, smoothed, maxGrade, pinned);
            solved.push({
                kind: item.kind,
                halfW: item.halfW,
                pts,
                dists,
                ys: graded,
                pinned,
            });
        }
        return solved;
    };

    const railCorridors = preSolvedRailCorridors
        ? hydratePreSolved(preSolvedRailCorridors)
        : solveGroup(stitchedRail, true);
    const roadCorridors = preSolvedRoadCorridors
        ? hydratePreSolved(preSolvedRoadCorridors)
        : solveGroup(stitchedRoad, false);

    // Junction-lock intersecting road corridors when solved locally (pre-solved regional
    // corridors already share exact unified junction nodes across the macro-block).
    if (!preSolvedRoadCorridors && roadCorridors.length > 1) {
        const nodeBuckets = new Map();
        const addNode = (corIdx, ptIdx, pt, y) => {
            const gx = Math.round(pt[0] / JUNCTION_SNAP_M);
            const gz = Math.round(pt[1] / JUNCTION_SNAP_M);
            const key = `${gx}:${gz}`;
            let list = nodeBuckets.get(key);
            if (!list) nodeBuckets.set(key, list = []);
            list.push({ corIdx, ptIdx, x: pt[0], z: pt[1], y });
        };
        for (let ci = 0; ci < roadCorridors.length; ci += 1) {
            const cor = roadCorridors[ci];
            for (let pi = 0; pi < cor.pts.length; pi += 1) {
                addNode(ci, pi, cor.pts[pi], cor.ys[pi]);
            }
        }
        const adjustments = roadCorridors.map(c => ({
            sumW: new Float64Array(c.pts.length),
            sumDelta: new Float64Array(c.pts.length),
        }));
        for (const list of nodeBuckets.values()) {
            if (list.length < 2) continue;
            // Verify at least 2 distinct corridors meet here at compatible grade
            const distinct = new Set(list.map(e => e.corIdx));
            if (distinct.size < 2) continue;
            let minY = Infinity;
            let maxY = -Infinity;
            let avgY = 0;
            for (const e of list) {
                if (e.y < minY) minY = e.y;
                if (e.y > maxY) maxY = e.y;
                avgY += e.y;
            }
            if (maxY - minY > JUNCTION_MAX_VERT_DIFF_M) continue;
            avgY /= list.length;

            for (const e of list) {
                const cor = roadCorridors[e.corIdx];
                const adj = adjustments[e.corIdx];
                const delta = avgY - cor.ys[e.ptIdx];
                if (Math.abs(delta) < 0.01) continue;
                const s0 = cor.dists[e.ptIdx];
                for (let k = 0; k < cor.pts.length; k += 1) {
                    const ds = Math.abs(cor.dists[k] - s0);
                    if (ds >= JUNCTION_BLEND_DIST_M) continue;
                    const t = 1 - ds / JUNCTION_BLEND_DIST_M;
                    const w = t * t * (3 - 2 * t);
                    adj.sumDelta[k] += delta * w;
                    adj.sumW[k] += w;
                }
            }
        }
        for (let ci = 0; ci < roadCorridors.length; ci += 1) {
            const cor = roadCorridors[ci];
            const adj = adjustments[ci];
            for (let k = 0; k < cor.pts.length; k += 1) {
                if (cor.pinned[k] || adj.sumW[k] <= 1e-4) continue;
                const blend = Math.min(1, adj.sumW[k]);
                cor.ys[k] += (adj.sumDelta[k] / adj.sumW[k]) * blend;
            }
        }
    }

    let heavyRailIndex = buildSpatialSegmentIndex(
        railCorridors.filter(c => c.kind === 'rail'),
        frame,
        5.0,
    );
    let allRailIndex = buildSpatialSegmentIndex(railCorridors, frame, 5.0);
    let roadIndex = buildSpatialSegmentIndex(roadCorridors, frame, 8.0);

    // Pre-solved grading corridors for conditionTerrainGrid Pass 2 (gentle at-grade terrain blending
    // using our solved civil profiles instead of noisy raw LiDAR centerlines).
    const terrainGradingCorridors = [];
    const rebuildIndices = () => {
        heavyRailIndex = buildSpatialSegmentIndex(
            railCorridors.filter(c => c.kind === 'rail'),
            frame,
            5.0,
        );
        allRailIndex = buildSpatialSegmentIndex(railCorridors, frame, 5.0);
        roadIndex = buildSpatialSegmentIndex(roadCorridors, frame, 8.0);
        terrainGradingCorridors.length = 0;
        for (const c of [...railCorridors, ...roadCorridors]) {
            terrainGradingCorridors.push({
                line: c.pts,
                profileYs: c.ys,
                halfW: c.halfW,
                isRail: c.kind === 'rail' || c.kind === 'tram' || c.kind === 'light_rail',
            });
        }
    };
    rebuildIndices();

    // Smoothly ramps connecting ground-level approach corridors flush up/down to
    // solved bridge abutments while leaving lower crossing corridors untouched.
    function applyBridgeAbutments(abutmentPins = []) {
        if (!abutmentPins?.length) return;
        let touched = false;
        const pinGroup = (corridors, isRail) => {
            for (const cor of corridors) {
                const n = cor.pts.length;
                if (n < 2) continue;
                let corChanged = false;
                const maxGrade = isRail
                    ? (cor.kind === 'rail' ? HEAVY_RAIL_MAX_GRADE : TRAM_MAX_GRADE)
                    : ROAD_MAX_GRADE;

                for (const pin of abutmentPins) {
                    const pinIsRail = pin.category === 'rail' || pin.category === 'tram';
                    if (pinIsRail !== isRail) continue;
                    // Check start endpoint (index 0) and end endpoint (index n - 1)
                    const ends = [
                        { idx: 0, dir: dirUnit(cor.pts[0], cor.pts[1]) },
                        { idx: n - 1, dir: dirUnit(cor.pts[n - 1], cor.pts[n - 2]) },
                    ];
                    for (const end of ends) {
                        if (!end.dir) continue;
                        const ep = cor.pts[end.idx];
                        const d = Math.hypot(ep[0] - pin.x, ep[1] - pin.z);
                        if (d > 3.8) continue;
                        // Approach leaves the bridge end along (pin.outUx, pin.outUz)
                        const align = end.dir[0] * pin.outUx + end.dir[1] * pin.outUz;
                        if (align < 0.38) continue;
                        const delta = pin.y - cor.ys[end.idx];
                        if (Math.abs(delta) < 0.02) {
                            cor.pinned[end.idx] = 1;
                            continue;
                        }
                        const s0 = cor.dists[end.idx];
                        const rampLen = Math.max(12.0, Number(pin.rampLenM) || 28.0);
                        for (let k = 0; k < n; k += 1) {
                            const ds = Math.abs(cor.dists[k] - s0);
                            if (ds >= rampLen) continue;
                            if (k !== end.idx && cor.pinned[k]) continue;
                            const s = ds / rampLen;
                            const w = 1 - s * s * (3 - 2 * s);
                            cor.ys[k] += delta * w;
                        }
                        cor.ys[end.idx] = pin.y;
                        cor.pinned[end.idx] = 1;
                        corChanged = true;
                    }
                }
                if (corChanged) {
                    const regraded = enforceMaxGrade(cor.dists, cor.ys, maxGrade, cor.pinned);
                    cor.ys.set(regraded);
                    touched = true;
                }
            }
        };
        pinGroup(railCorridors, true);
        pinGroup(roadCorridors, false);
        if (touched) rebuildIndices();
    }

    function sampleRailAt(x, z, fallbackTerrainY, fallbackNormal = null) {
        const hit = heavyRailIndex.query(x, z, 3.8) || allRailIndex.query(x, z, 3.2);
        if (!hit) return { y: fallbackTerrainY, normal: fallbackNormal || [0, 1, 0], owned: false };
        return { y: hit.y, normal: hit.normal, owned: true };
    }

    function sampleRoadAt(x, z, fallbackTerrainY, fallbackNormal = null) {
        const hit = roadIndex.query(x, z, 4.5);
        if (!hit) return { y: fallbackTerrainY, normal: fallbackNormal || [0, 1, 0], owned: false };
        return { y: hit.y, normal: hit.normal, owned: true };
    }

    // Roadside sidewalks lock cleanly to the adjacent road's level cross-section up to
    // SIDEWALK_FULL_LOCK_MARGIN_M past the carriageway edge (giving a uniform 12 cm stone curb),
    // then ease smoothly back to natural terrain away from the street.
    function sampleSidewalkAt(x, z, fallbackTerrainY, fallbackNormal = null) {
        const roadHit = roadIndex.query(x, z, SIDEWALK_EASE_END_MARGIN_M);
        if (!roadHit) return { y: fallbackTerrainY, normal: fallbackNormal || [0, 1, 0], owned: false };
        // If a heavy rail cutting sits closer than the road, don't pull its side bank up to road level
        const railHit = heavyRailIndex.query(x, z, 2.2);
        if (railHit && railHit.edgeDist < roadHit.edgeDist - 0.4 && Math.abs(railHit.y - roadHit.y) > 0.6) {
            return { y: fallbackTerrainY, normal: fallbackNormal || [0, 1, 0], owned: false };
        }
        if (roadHit.edgeDist <= SIDEWALK_FULL_LOCK_MARGIN_M) {
            return { y: roadHit.y, normal: roadHit.normal, owned: true };
        }
        const t = Math.max(0, Math.min(1,
            (roadHit.edgeDist - SIDEWALK_FULL_LOCK_MARGIN_M)
            / (SIDEWALK_EASE_END_MARGIN_M - SIDEWALK_FULL_LOCK_MARGIN_M),
        ));
        const s = t * t * (3 - 2 * t);
        const y = roadHit.y * (1 - s) + fallbackTerrainY * s;
        const fn = fallbackNormal || [0, 1, 0];
        const nx = roadHit.normal[0] * (1 - s) + fn[0] * s;
        const ny = roadHit.normal[1] * (1 - s) + fn[1] * s;
        const nz = roadHit.normal[2] * (1 - s) + fn[2] * s;
        const nLen = Math.hypot(nx, ny, nz) || 1;
        return { y, normal: [nx / nLen, ny / nLen, nz / nLen], owned: true };
    }

    return {
        railCorridors,
        roadCorridors,
        terrainGradingCorridors,
        applyBridgeAbutments,
        sampleRailAt,
        sampleRoadAt,
        sampleSidewalkAt,
    };
}
