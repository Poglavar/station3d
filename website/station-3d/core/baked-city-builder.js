// Pure tile geometry compiler for S3T1 baked-city tiles. Turns terrain grids,
// road/landuse/water polygons, buildings (extruded GeoJSON or surveyed MST1),
// and trees into quantized, merged GPU-ready tile buffers.

import earcut from 'earcut';
import {
    computeBuildingFacadeAttributes,
    encodeBakedCityTile,
    geoToTileLocal,
    latToMercatorY,
    lonToMercatorX,
    mercatorXToLon,
    mercatorYToLat,
    seedOfId,
    tileLocalFrame,
} from './baked-city-tile.js';

const DEFAULT_GRID_SIZE = 49;
const SURFACE_LIFT_M = Object.freeze({
    water: 0.04,
    greenery: 0.05,
    sidewalk: 0.09,
    asphalt: 0.13,
    cycleway: 0.15,
    rail: 0.17,
});
const CURB_HEIGHT_M = 0.14;
const CURB_WIDTH_M = 0.18;
const MAX_EDGE_STEP_M = 14;
const CLIP_MARGIN_M = 1.5;

function finite(value) {
    return typeof value === 'number' && Number.isFinite(value);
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

// Sutherland-Hodgman 2D polygon clip against an axis-aligned rectangle.
function clipRingToRect(ring, minX, maxX, minZ, maxZ) {
    let pts = ring;
    const clipEdge = (input, inside, intersect) => {
        if (input.length < 3) return [];
        const out = [];
        let prev = input[input.length - 1];
        let prevIn = inside(prev);
        for (let i = 0; i < input.length; i += 1) {
            const curr = input[i];
            const currIn = inside(curr);
            if (currIn) {
                if (!prevIn) out.push(intersect(prev, curr));
                out.push(curr);
            } else if (prevIn) {
                out.push(intersect(prev, curr));
            }
            prev = curr;
            prevIn = currIn;
        }
        return out;
    };
    const lerpX = (a, b, x) => {
        const t = Math.abs(b[0] - a[0]) < 1e-9 ? 0 : (x - a[0]) / (b[0] - a[0]);
        return [x, a[1] + (b[1] - a[1]) * t];
    };
    const lerpZ = (a, b, z) => {
        const t = Math.abs(b[1] - a[1]) < 1e-9 ? 0 : (z - a[1]) / (b[1] - a[1]);
        return [a[0] + (b[0] - a[0]) * t, z];
    };
    pts = clipEdge(pts, p => p[0] >= minX, (a, b) => lerpX(a, b, minX));
    pts = clipEdge(pts, p => p[0] <= maxX, (a, b) => lerpX(a, b, maxX));
    pts = clipEdge(pts, p => p[1] >= minZ, (a, b) => lerpZ(a, b, minZ));
    pts = clipEdge(pts, p => p[1] <= maxZ, (a, b) => lerpZ(a, b, maxZ));
    return pts;
}

function densifyRing(ring, maxStepM) {
    if (ring.length < 3) return ring;
    const out = [];
    for (let i = 0; i < ring.length; i += 1) {
        const a = ring[i];
        const b = ring[(i + 1) % ring.length];
        out.push(a);
        const dist = Math.hypot(b[0] - a[0], b[1] - a[1]);
        if (dist > maxStepM) {
            const steps = Math.ceil(dist / maxStepM);
            for (let s = 1; s < steps; s += 1) {
                const t = s / steps;
                out.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
            }
        }
    }
    return out;
}

function stripClosingPoint(ring) {
    if (ring.length < 2) return ring;
    const first = ring[0];
    const last = ring[ring.length - 1];
    if (Math.hypot(last[0] - first[0], last[1] - first[1]) < 1e-6) {
        return ring.slice(0, -1);
    }
    return ring;
}

function ringSignedArea(ring) {
    let area = 0;
    for (let i = 0; i < ring.length; i += 1) {
        const a = ring[i];
        const b = ring[(i + 1) % ring.length];
        area += a[0] * b[1] - b[0] * a[1];
    }
    return area * 0.5;
}

function createMeshCollector() {
    const positions = [];
    const normals = [];
    const indices = [];
    return {
        positions,
        normals,
        indices,
        pushVertex(x, y, z, nx, ny, nz) {
            const idx = positions.length / 3;
            positions.push(x, y, z);
            normals.push(nx, ny, nz);
            return idx;
        },
        pushTri(a, b, c) {
            indices.push(a, b, c);
        },
        pushFlatTri(ax, ay, az, bx, by, bz, cx, cy, cz) {
            const abx = bx - ax;
            const aby = by - ay;
            const abz = bz - az;
            const acx = cx - ax;
            const acy = cy - ay;
            const acz = cz - az;
            const nx = aby * acz - abz * acy;
            const ny = abz * acx - abx * acz;
            const nz = abx * acy - aby * acx;
            const len = Math.hypot(nx, ny, nz);
            if (!(len > 1e-7)) return;
            const inx = nx / len;
            const iny = ny / len;
            const inz = nz / len;
            const i0 = this.pushVertex(ax, ay, az, inx, iny, inz);
            const i1 = this.pushVertex(bx, by, bz, inx, iny, inz);
            const i2 = this.pushVertex(cx, cy, cz, inx, iny, inz);
            indices.push(i0, i1, i2);
        },
        finish(kind) {
            if (indices.length === 0) return null;
            return {
                kind,
                positions: Float32Array.from(positions),
                normals: Float32Array.from(normals),
                indices: Uint32Array.from(indices),
            };
        },
    };
}

function addDrapedPolygon(collector, outerLocal, holeLocals, heightAt, liftM) {
    if (outerLocal.length < 3) return;
    const denseOuter = densifyRing(outerLocal, MAX_EDGE_STEP_M);
    const flat = [];
    const holes = [];
    for (const p of denseOuter) flat.push(p[0], p[1]);
    for (const hole of holeLocals || []) {
        if (hole.length < 3) continue;
        const denseHole = densifyRing(hole, MAX_EDGE_STEP_M);
        holes.push(flat.length / 2);
        for (const p of denseHole) flat.push(p[0], p[1]);
    }
    const tris = earcut(flat, holes.length ? holes : undefined, 2);
    if (tris.length < 3) return;
    const baseIndex = collector.positions.length / 3;
    const ptCount = flat.length / 2;
    for (let i = 0; i < ptCount; i += 1) {
        const x = flat[i * 2];
        const z = flat[i * 2 + 1];
        const y = heightAt(x, z) + liftM;
        collector.pushVertex(x, y, z, 0, 1, 0);
    }
    // Ensure upward-facing winding (+Y normal in right-handed x-east, y-up, z-south):
    // For (ax, az), (bx, bz), (cx, cz), cross(b-a, c-a).y = (bz-az)*(cx-ax) - (bx-ax)*(cz-az).
    for (let i = 0; i < tris.length; i += 3) {
        const ia = tris[i];
        const ib = tris[i + 1];
        const ic = tris[i + 2];
        const ax = flat[ia * 2];
        const az = flat[ia * 2 + 1];
        const bx = flat[ib * 2];
        const bz = flat[ib * 2 + 1];
        const cx = flat[ic * 2];
        const cz = flat[ic * 2 + 1];
        const ny = (bz - az) * (cx - ax) - (bx - ax) * (cz - az);
        if (ny >= 0) collector.pushTri(baseIndex + ia, baseIndex + ib, baseIndex + ic);
        else collector.pushTri(baseIndex + ia, baseIndex + ic, baseIndex + ib);
    }
}

function addCurbRibbon(collector, ring, heightAt, baseLiftM, frame) {
    if (ring.length < 3) return;
    const area = ringSignedArea(ring);
    const ccw = area > 0;
    for (let i = 0; i < ring.length; i += 1) {
        const a = ring[i];
        const b = ring[(i + 1) % ring.length];
        // Skip artificial edges created by clipping against the tile border.
        if ((Math.abs(a[0]) < 0.2 && Math.abs(b[0]) < 0.2)
            || (Math.abs(a[0] - frame.spanX) < 0.2 && Math.abs(b[0] - frame.spanX) < 0.2)
            || (Math.abs(a[1]) < 0.2 && Math.abs(b[1]) < 0.2)
            || (Math.abs(a[1] - frame.spanZ) < 0.2 && Math.abs(b[1] - frame.spanZ) < 0.2)) {
            continue;
        }
        const dx = b[0] - a[0];
        const dz = b[1] - a[1];
        const len = Math.hypot(dx, dz);
        if (len < 0.5) continue;
        // Outward normal in XZ plane
        const nx = (ccw ? dz : -dz) / len;
        const nz = (ccw ? -dx : dx) / len;
        const ya = heightAt(a[0], a[1]) + baseLiftM;
        const yb = heightAt(b[0], b[1]) + baseLiftM;
        const ox = nx * CURB_WIDTH_M;
        const oz = nz * CURB_WIDTH_M;
        // Top bevel of curb
        collector.pushFlatTri(
            a[0], ya + CURB_HEIGHT_M, a[1],
            b[0], yb + CURB_HEIGHT_M, b[1],
            b[0] + ox, yb + CURB_HEIGHT_M, b[1] + oz,
        );
        collector.pushFlatTri(
            a[0], ya + CURB_HEIGHT_M, a[1],
            b[0] + ox, yb + CURB_HEIGHT_M, b[1] + oz,
            a[0] + ox, ya + CURB_HEIGHT_M, a[1] + oz,
        );
        // Road-facing vertical face of curb
        collector.pushFlatTri(
            a[0], ya, a[1],
            b[0], yb, b[1],
            b[0], yb + CURB_HEIGHT_M, b[1],
        );
        collector.pushFlatTri(
            a[0], ya, a[1],
            b[0], yb + CURB_HEIGHT_M, b[1],
            a[0], ya + CURB_HEIGHT_M, a[1],
        );
    }
}

function classifyRoadSurface(feature) {
    const props = feature?.properties || {};
    const rail = String(props.railway_type || props.railway || '').toLowerCase();
    if (rail === 'tram' || rail === 'rail' || rail === 'light_rail') return 'rail';
    const hw = String(props.highway_type || props.highway || '').toLowerCase();
    if (hw === 'cycleway') return 'cycleway';
    if (hw === 'pedestrian' || hw === 'footway' || hw === 'path' || hw === 'steps' || hw === 'living_street') {
        return 'sidewalk';
    }
    return 'asphalt';
}

function classifyDecorSurface(feature) {
    const t = String(feature?.properties?.t || '').toLowerCase();
    if (t === 'water') return 'water';
    if (t === 'paving') return 'sidewalk';
    if (t === 'parking') return 'asphalt';
    if (t === 'grass' || t === 'forest' || t === 'park' || t === 'meadow' || t === 'pitch') return 'greenery';
    return null;
}

function extractPolygons(geometry) {
    if (!geometry) return [];
    if (geometry.type === 'Polygon') return [geometry.coordinates];
    if (geometry.type === 'MultiPolygon') return geometry.coordinates;
    return [];
}

function geoRingToTileLocal(ring, frame) {
    const stripped = stripClosingPoint(ring);
    const out = [];
    for (const pt of stripped) {
        if (!Array.isArray(pt) || pt.length < 2) continue;
        const p = geoToTileLocal(pt[0], pt[1], frame);
        out.push([p.x, p.z]);
    }
    return out;
}

function buildTerrainMeshAndGrid(frame, elevationGrid, gridSize = DEFAULT_GRID_SIZE) {
    const heights = new Float32Array(gridSize * gridSize);
    let minY = Infinity;
    let maxY = -Infinity;
    for (let row = 0; row < gridSize; row += 1) {
        const v = row / (gridSize - 1);
        const lat = frame.bounds.north - (frame.bounds.north - frame.bounds.south) * v;
        for (let col = 0; col < gridSize; col += 1) {
            const u = col / (gridSize - 1);
            const lon = frame.bounds.west + (frame.bounds.east - frame.bounds.west) * u;
            const h = sampleElevationGrid(elevationGrid, lon, lat);
            const y = finite(h) ? h : 0;
            heights[row * gridSize + col] = y;
            if (y < minY) minY = y;
            if (y > maxY) maxY = y;
        }
    }
    if (!Number.isFinite(minY)) { minY = 0; maxY = 0; }
    const baseY = Math.round((minY + maxY) * 0.5 * 10) / 10;

    const heightGrid = new Int16Array(gridSize * gridSize);
    const positions = new Float32Array(gridSize * gridSize * 3);
    const normals = new Float32Array(gridSize * gridSize * 3);
    const stepX = frame.spanX / (gridSize - 1);
    const stepZ = frame.spanZ / (gridSize - 1);

    for (let row = 0; row < gridSize; row += 1) {
        for (let col = 0; col < gridSize; col += 1) {
            const idx = row * gridSize + col;
            const y = heights[idx];
            heightGrid[idx] = Math.max(-32768, Math.min(32767, Math.round((y - baseY) * 100)));
            positions[idx * 3] = col * stepX;
            positions[idx * 3 + 1] = y;
            positions[idx * 3 + 2] = row * stepZ;

            const left = heights[row * gridSize + Math.max(0, col - 1)];
            const right = heights[row * gridSize + Math.min(gridSize - 1, col + 1)];
            const up = heights[Math.max(0, row - 1) * gridSize + col];
            const down = heights[Math.min(gridSize - 1, row + 1) * gridSize + col];
            const dx = (right - left) / (stepX * (col === 0 || col === gridSize - 1 ? 1 : 2));
            const dz = (down - up) / (stepZ * (row === 0 || row === gridSize - 1 ? 1 : 2));
            const len = Math.hypot(-dx, 1, -dz) || 1;
            normals[idx * 3] = -dx / len;
            normals[idx * 3 + 1] = 1 / len;
            normals[idx * 3 + 2] = -dz / len;
        }
    }

    const indices = new Uint32Array((gridSize - 1) * (gridSize - 1) * 6);
    let ptr = 0;
    for (let row = 0; row < gridSize - 1; row += 1) {
        for (let col = 0; col < gridSize - 1; col += 1) {
            const a = row * gridSize + col;
            const b = a + 1;
            const c = a + gridSize;
            const d = c + 1;
            indices[ptr++] = a;
            indices[ptr++] = c;
            indices[ptr++] = b;
            indices[ptr++] = b;
            indices[ptr++] = c;
            indices[ptr++] = d;
        }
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

    return {
        baseY,
        gridSize,
        heightGrid,
        terrainSurface: { kind: 'terrain', positions, normals, indices },
        sampleLocal,
    };
}

// Decodes an MST1 binary tile (from /api/massing) directly into building triangles
// in our target z16 tile's local coordinate frame.
export function decodeMst1Payload(input) {
    const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
    if (bytes.byteLength < 96) throw new Error('Truncated MST1 payload');
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (bytes[0] !== 0x4d || bytes[1] !== 0x53 || bytes[2] !== 0x54 || bytes[3] !== 0x31) {
        throw new Error('Invalid MST1 magic');
    }
    const vertexCount = view.getUint32(60, true);
    const indexCount = view.getUint32(64, true);
    const featureCount = view.getUint32(68, true);
    const posOff = view.getUint32(72, true);
    const normOff = view.getUint32(76, true);
    const idxOff = view.getUint32(80, true);
    const featOff = view.getUint32(84, true);
    const minX = view.getFloat64(24, true);
    const minY = view.getFloat64(32, true);
    const spanX = view.getFloat64(40, true);
    const spanY = view.getFloat64(48, true);
    const zBase = view.getFloat32(56, true);

    const positions = new Float64Array(vertexCount * 3);
    const normals = new Float32Array(vertexCount * 3);
    for (let v = 0; v < vertexCount; v += 1) {
        const p = posOff + v * 6;
        const t = v * 3;
        positions[t] = minX + (view.getUint16(p, true) / 65535) * spanX;
        positions[t + 1] = minY + (view.getUint16(p + 2, true) / 65535) * spanY;
        positions[t + 2] = zBase + view.getInt16(p + 4, true) / 10;
        normals[t] = view.getInt8(normOff + t) / 127;
        normals[t + 1] = view.getInt8(normOff + t + 1) / 127;
        normals[t + 2] = view.getInt8(normOff + t + 2) / 127;
    }
    const indices = new Uint32Array(indexCount);
    for (let i = 0; i < indexCount; i += 1) {
        indices[i] = view.getUint32(idxOff + i * 4, true);
    }
    const features = [];
    for (let i = 0; i < featureCount; i += 1) {
        const off = featOff + i * 24;
        features.push({
            featureId: view.getBigUint64(off, true).toString(),
            firstIndex: view.getUint32(off + 8, true),
            indexCount: view.getUint32(off + 12, true),
            statusCode: view.getUint8(off + 16),
        });
    }
    return { positions, normals, indices, features };
}

function extractWallSegmentsFromTriangles(positions, indices, outWalls) {
    const edgeMap = new Map();
    for (let i = 0; i < indices.length; i += 3) {
        const ia = indices[i] * 3;
        const ib = indices[i + 1] * 3;
        const ic = indices[i + 2] * 3;
        const ax = positions[ia]; const ay = positions[ia + 1]; const az = positions[ia + 2];
        const bx = positions[ib]; const by = positions[ib + 1]; const bz = positions[ib + 2];
        const cx = positions[ic]; const cy = positions[ic + 1]; const cz = positions[ic + 2];
        const nx = (by - ay) * (cz - az) - (bz - az) * (cy - ay);
        const ny = (bz - az) * (cx - ax) - (bx - ax) * (cz - az);
        const nz = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
        const len = Math.hypot(nx, ny, nz);
        if (!(len > 1e-6) || Math.abs(ny) / len >= 0.35) continue;
        const baseY = Math.min(ay, by, cy);
        const topY = Math.max(ay, by, cy);
        if (topY - baseY < 1.2) continue;
        const pts = [[ax, az], [bx, bz], [cx, cz]];
        let best = null;
        let bestLenSq = 0;
        for (const [p, q] of [[pts[0], pts[1]], [pts[1], pts[2]], [pts[2], pts[0]]]) {
            const lsq = (q[0] - p[0]) ** 2 + (q[1] - p[1]) ** 2;
            if (lsq > bestLenSq) { bestLenSq = lsq; best = [p, q]; }
        }
        if (!best || bestLenSq < 0.25) continue;
        const [p, q] = best;
        const qx0 = Math.round(p[0] * 4); const qz0 = Math.round(p[1] * 4);
        const qx1 = Math.round(q[0] * 4); const qz1 = Math.round(q[1] * 4);
        const key = (qx0 < qx1 || (qx0 === qx1 && qz0 <= qz1))
            ? `${qx0},${qz0}|${qx1},${qz1}`
            : `${qx1},${qz1}|${qx0},${qz0}`;
        const existing = edgeMap.get(key);
        const hLen = Math.hypot(nx, nz) || 1;
        if (existing) {
            if (baseY < existing.baseY) existing.baseY = baseY;
            if (topY > existing.topY) existing.topY = topY;
        } else {
            edgeMap.set(key, {
                ax: p[0], az: p[1], bx: q[0], bz: q[1],
                baseY, topY, nx: nx / hLen, nz: nz / hLen,
            });
        }
    }
    for (const w of edgeMap.values()) {
        outWalls.push(w.ax, w.az, w.bx, w.bz, w.baseY, w.topY, w.nx, w.nz);
    }
}

function buildBuildingsFromMst1(mst1Buffers, frame, hiddenFeatureIds = null) {
    const collector = createMeshCollector();
    const features = [];
    const seenIds = new Set();
    for (const buf of mst1Buffers) {
        const mst = decodeMst1Payload(buf);
        const vCount = mst.positions.length / 3;
        const localPos = new Float32Array(vCount * 3);
        const localNorm = new Float32Array(vCount * 3);
        for (let v = 0; v < vCount; v += 1) {
            const t = v * 3;
            const lon = mercatorXToLon(mst.positions[t]);
            const lat = mercatorYToLat(mst.positions[t + 1]);
            const p = geoToTileLocal(lon, lat, frame);
            localPos[t] = p.x;
            localPos[t + 1] = mst.positions[t + 2];
            localPos[t + 2] = p.z;
            const nx = mst.normals[t];
            const ny = mst.normals[t + 1];
            const nz = mst.normals[t + 2];
            const len = Math.hypot(nx, nz, ny) || 1;
            localNorm[t] = nx / len;
            localNorm[t + 1] = nz / len;
            localNorm[t + 2] = -ny / len;
        }
        for (const f of mst.features) {
            if (seenIds.has(f.featureId)) continue;
            if (hiddenFeatureIds?.has(f.featureId)) continue;
            seenIds.add(f.featureId);
            const firstIndex = collector.indices.length;
            const remap = new Map();
            const end = f.firstIndex + f.indexCount;
            for (let i = f.firstIndex; i < end; i += 1) {
                const srcIdx = mst.indices[i];
                let dstIdx = remap.get(srcIdx);
                if (dstIdx === undefined) {
                    const t = srcIdx * 3;
                    dstIdx = collector.pushVertex(
                        localPos[t], localPos[t + 1], localPos[t + 2],
                        localNorm[t], localNorm[t + 1], localNorm[t + 2],
                    );
                    remap.set(srcIdx, dstIdx);
                }
                collector.indices.push(dstIdx);
            }
            const count = collector.indices.length - firstIndex;
            if (count >= 3) {
                features.push({
                    featureId: f.featureId,
                    firstIndex,
                    indexCount: count,
                    surveyed: f.statusCode === 1,
                    measuredRoof: f.statusCode === 1 || f.statusCode === 2,
                });
            }
        }
    }
    if (collector.indices.length === 0) return { buildings: null, walls: [] };
    const positions = Float32Array.from(collector.positions);
    const normals = Float32Array.from(collector.normals);
    const indices = Uint32Array.from(collector.indices);
    const { wall, style } = computeBuildingFacadeAttributes({ positions, indices, features });
    const walls = [];
    extractWallSegmentsFromTriangles(positions, indices, walls);
    return { buildings: { positions, normals, indices, wall, style }, walls };
}

function estimateBuildingHeightM(props, areaM2) {
    const direct = Number(props?.height ?? props?.height_m ?? props?.eave_height_m);
    if (Number.isFinite(direct) && direct >= 2) return Math.min(240, direct);
    const levels = Number(props?.num_floors ?? props?.levels ?? props?.storeys);
    if (Number.isFinite(levels) && levels >= 1) return Math.min(240, levels * 3.1);
    if (areaM2 > 600) return 14;
    if (areaM2 > 180) return 10;
    return 7;
}

function buildBuildingsFromGeoJson(buildingFeatures, frame, sampleLocal) {
    const collector = createMeshCollector();
    const features = [];
    const walls = [];
    const seen = new Set();

    for (const feature of buildingFeatures || []) {
        const id = String(feature?.properties?.object_id ?? feature?.id ?? features.length);
        if (seen.has(id)) continue;
        seen.add(id);
        const polys = extractPolygons(feature.geometry);
        if (!polys.length) continue;

        const firstIndex = collector.indices.length;
        for (const poly of polys) {
            const outer = geoRingToTileLocal(poly[0], frame);
            if (outer.length < 3) continue;
            // Assign building to the tile that owns its centroid so neighbours never duplicate it.
            let cx = 0; let cz = 0;
            for (const p of outer) { cx += p[0]; cz += p[1]; }
            cx /= outer.length; cz /= outer.length;
            if (cx < 0 || cx >= frame.spanX || cz < 0 || cz >= frame.spanZ) continue;

            const holes = poly.slice(1).map(r => geoRingToTileLocal(r, frame)).filter(r => r.length >= 3);
            let minGround = Infinity;
            for (const p of outer) {
                const g = sampleLocal(p[0], p[1]);
                if (g < minGround) minGround = g;
            }
            const baseY = (Number.isFinite(minGround) ? minGround : 0) - 0.8;
            const area = Math.abs(ringSignedArea(outer));
            const heightM = estimateBuildingHeightM(feature.properties, area);
            const topY = baseY + heightM + 0.8;

            // Roof triangulation
            const flat = [];
            const holeOffsets = [];
            for (const p of outer) flat.push(p[0], p[1]);
            for (const h of holes) {
                holeOffsets.push(flat.length / 2);
                for (const p of h) flat.push(p[0], p[1]);
            }
            const roofTris = earcut(flat, holeOffsets.length ? holeOffsets : undefined, 2);
            const roofStart = collector.positions.length / 3;
            for (let i = 0; i < flat.length / 2; i += 1) {
                collector.pushVertex(flat[i * 2], topY, flat[i * 2 + 1], 0, 1, 0);
            }
            for (let i = 0; i < roofTris.length; i += 3) {
                const ia = roofTris[i]; const ib = roofTris[i + 1]; const ic = roofTris[i + 2];
                const ax = flat[ia * 2]; const az = flat[ia * 2 + 1];
                const bx = flat[ib * 2]; const bz = flat[ib * 2 + 1];
                const cx2 = flat[ic * 2]; const cz2 = flat[ic * 2 + 1];
                const ny = (bz - az) * (cx2 - ax) - (bx - ax) * (cz2 - az);
                if (ny >= 0) collector.pushTri(roofStart + ia, roofStart + ib, roofStart + ic);
                else collector.pushTri(roofStart + ia, roofStart + ic, roofStart + ib);
            }

            // Walls for outer ring (outward) and holes (inward)
            const emitWalls = (ring, wantOutward) => {
                const areaSign = ringSignedArea(ring) >= 0 ? 1 : -1;
                const flip = wantOutward ? (areaSign < 0) : (areaSign > 0);
                for (let i = 0; i < ring.length; i += 1) {
                    const a = ring[i];
                    const b = ring[(i + 1) % ring.length];
                    const p0 = flip ? b : a;
                    const p1 = flip ? a : b;
                    const dx = p1[0] - p0[0];
                    const dz = p1[1] - p0[1];
                    const len = Math.hypot(dx, dz);
                    if (len < 0.15) continue;
                    const nx = dz / len;
                    const nz = -dx / len;
                    const v0 = collector.pushVertex(p0[0], baseY, p0[1], nx, 0, nz);
                    const v1 = collector.pushVertex(p1[0], baseY, p1[1], nx, 0, nz);
                    const v2 = collector.pushVertex(p1[0], topY, p1[1], nx, 0, nz);
                    const v3 = collector.pushVertex(p0[0], topY, p0[1], nx, 0, nz);
                    collector.pushTri(v0, v1, v2);
                    collector.pushTri(v0, v2, v3);
                    walls.push(p0[0], p0[1], p1[0], p1[1], baseY, topY, nx, nz);
                }
            };
            emitWalls(outer, true);
            for (const h of holes) emitWalls(h, false);
        }
        const count = collector.indices.length - firstIndex;
        if (count >= 3) {
            features.push({
                featureId: id,
                firstIndex,
                indexCount: count,
                surveyed: false,
                measuredRoof: Number.isFinite(Number(feature?.properties?.height ?? feature?.properties?.eave_height_m)),
            });
        }
    }
    if (collector.indices.length === 0) return { buildings: null, walls: [] };
    const positions = Float32Array.from(collector.positions);
    const normals = Float32Array.from(collector.normals);
    const indices = Uint32Array.from(collector.indices);
    const { wall, style } = computeBuildingFacadeAttributes({ positions, indices, features });
    return { buildings: { positions, normals, indices, wall, style }, walls };
}

function packTrees(treeList, frame, sampleLocal) {
    const out = [];
    for (const t of treeList || []) {
        if (!finite(t.lon) || !finite(t.lat)) continue;
        const p = geoToTileLocal(t.lon, t.lat, frame);
        if (p.x < 0 || p.x >= frame.spanX || p.z < 0 || p.z >= frame.spanZ) continue;
        const y = sampleLocal(p.x, p.z);
        const heightM = finite(t.heightM) ? Math.max(3, Math.min(35, t.heightM)) : 8.5;
        const crownM = finite(t.crownRadiusM) ? Math.max(1.2, Math.min(12, t.crownRadiusM)) : heightM * 0.34;
        const tone = seedOfId(`${t.lon.toFixed(5)},${t.lat.toFixed(5)}`) % 4;
        const kindAndTone = (t.conifer ? 4 : 0) + tone;
        out.push(p.x, y, p.z, heightM, crownM, kindAndTone);
    }
    return Float32Array.from(out);
}

// Compiles one complete S3T1 binary tile from provider data.
export function compileBakedCityTile({
    tile,
    elevationGrid,
    roads = [],
    decor = [],
    water = [],
    mst1Buildings = [],
    geojsonBuildings = [],
    hiddenFeatureIds = null,
    trees = [],
    gridSize = DEFAULT_GRID_SIZE,
}) {
    const frame = tileLocalFrame(tile.z, tile.x, tile.y);
    const { baseY, heightGrid, terrainSurface, sampleLocal } = buildTerrainMeshAndGrid(frame, elevationGrid, gridSize);

    const collectors = {
        asphalt: createMeshCollector(),
        sidewalk: createMeshCollector(),
        cycleway: createMeshCollector(),
        greenery: createMeshCollector(),
        water: createMeshCollector(),
        rail: createMeshCollector(),
        curb: createMeshCollector(),
    };

    const minX = -CLIP_MARGIN_M;
    const maxX = frame.spanX + CLIP_MARGIN_M;
    const minZ = -CLIP_MARGIN_M;
    const maxZ = frame.spanZ + CLIP_MARGIN_M;

    const addFeaturePolygons = (feature, kind, withCurbs = false) => {
        const collector = collectors[kind];
        const lift = SURFACE_LIFT_M[kind] ?? 0.08;
        if (!collector) return;
        for (const poly of extractPolygons(feature.geometry)) {
            const rawOuter = geoRingToTileLocal(poly[0], frame);
            const clippedOuter = clipRingToRect(rawOuter, minX, maxX, minZ, maxZ);
            if (clippedOuter.length < 3) continue;
            const clippedHoles = poly.slice(1)
                .map(r => clipRingToRect(geoRingToTileLocal(r, frame), minX, maxX, minZ, maxZ))
                .filter(r => r.length >= 3);
            addDrapedPolygon(collector, clippedOuter, clippedHoles, sampleLocal, lift);
            if (withCurbs) {
                addCurbRibbon(collectors.curb, clippedOuter, sampleLocal, lift, frame);
            }
        }
    };

    for (const f of decor) {
        const kind = classifyDecorSurface(f);
        if (kind) addFeaturePolygons(f, kind, false);
    }
    for (const f of water) {
        addFeaturePolygons(f, 'water', false);
    }
    for (const f of roads) {
        const kind = classifyRoadSurface(f);
        addFeaturePolygons(f, kind, kind === 'asphalt');
    }

    const surfaces = [terrainSurface];
    for (const kind of ['water', 'greenery', 'sidewalk', 'asphalt', 'cycleway', 'rail', 'curb']) {
        const mesh = collectors[kind].finish(kind);
        if (mesh) surfaces.push(mesh);
    }

    const builtBuildings = mst1Buildings.length > 0
        ? buildBuildingsFromMst1(mst1Buildings, frame, hiddenFeatureIds)
        : buildBuildingsFromGeoJson(geojsonBuildings, frame, sampleLocal);

    const packedTrees = packTrees(trees, frame, sampleLocal);
    const packedWalls = Float32Array.from(builtBuildings.walls || []);

    const bytes = encodeBakedCityTile({
        tile,
        frame,
        baseY,
        heightGridSize: gridSize,
        heightGrid,
        surfaces,
        buildings: builtBuildings.buildings,
        trees: packedTrees,
        walls: packedWalls,
    });

    const triangleCount = surfaces.reduce((sum, s) => sum + s.indices.length / 3, 0)
        + (builtBuildings.buildings ? builtBuildings.buildings.indices.length / 3 : 0);

    return {
        bytes,
        stats: {
            byteLength: bytes.byteLength,
            triangles: Math.round(triangleCount),
            surfaces: surfaces.length,
            buildingTriangles: builtBuildings.buildings ? Math.round(builtBuildings.buildings.indices.length / 3) : 0,
            trees: Math.floor(packedTrees.length / 6),
            walls: Math.floor(packedWalls.length / 8),
        },
    };
}
