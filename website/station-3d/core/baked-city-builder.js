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
    PROP_KINDS,
    seedOfId,
    tileLocalFrame,
} from './baked-city-tile.js';

const DEFAULT_GRID_SIZE = 49;
const SURFACE_LIFT_M = Object.freeze({
    water: 0.04,
    greenery: 0.05,
    sidewalk: 0.09,
    footpath: 0.105,
    asphalt: 0.13,
    cycleway: 0.15,
    rail: 0.16,
    platform: 0.16,
    roadMarking: 0.165,
    railSteel: 0.195,
    tactileStrip: 0.388,
});
const CURB_HEIGHT_M = 0.14;
const CURB_WIDTH_M = 0.18;
const MAX_EDGE_STEP_M = 14;
const CLIP_MARGIN_M = 1.5;

const DRIVABLE_HIGHWAYS = new Set([
    'motorway', 'motorway_link',
    'trunk', 'trunk_link',
    'primary', 'primary_link',
    'secondary', 'secondary_link',
    'tertiary', 'tertiary_link',
    'residential', 'unclassified',
]);
const LAMP_HIGHWAYS = new Set([
    ...DRIVABLE_HIGHWAYS,
    'pedestrian', 'living_street',
]);
const DEFAULT_ROAD_HALF_WIDTH_M = Object.freeze({
    motorway: 7.0, trunk: 6.5, primary: 5.5, secondary: 4.8,
    tertiary: 4.0, residential: 3.2, unclassified: 3.2,
    pedestrian: 3.5, living_street: 3.0,
});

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

function pointInRing(x, z, ring) {
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
        const xi = ring[i][0], zi = ring[i][1];
        const xj = ring[j][0], zj = ring[j][1];
        if (((zi > z) !== (zj > z)) && (x < ((xj - xi) * (z - zi)) / (zj - zi) + xi)) {
            inside = !inside;
        }
    }
    return inside;
}

function makeIndexedRing(ring) {
    let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
    for (const pt of ring) {
        if (pt[0] < minX) minX = pt[0];
        if (pt[0] > maxX) maxX = pt[0];
        if (pt[1] < minZ) minZ = pt[1];
        if (pt[1] > maxZ) maxZ = pt[1];
    }
    return { ring, minX, maxX, minZ, maxZ };
}

function pointInsideOtherRings(x, z, rings, skipIndex) {
    for (let i = 0; i < rings.length; i += 1) {
        if (i === skipIndex) continue;
        const r = rings[i];
        if (x < r.minX || x > r.maxX || z < r.minZ || z > r.maxZ) continue;
        if (pointInRing(x, z, r.ring)) return true;
    }
    return false;
}

function addCurbRibbon(collector, ring, heightAt, baseLiftM, frame, asphaltRings = null, selfIndex = -1) {
    if (ring.length < 3) return;
    const area = ringSignedArea(ring);
    const ccw = area > 0;
    const minClipX = -CLIP_MARGIN_M + 0.25;
    const maxClipX = frame.spanX + CLIP_MARGIN_M - 0.25;
    const minClipZ = -CLIP_MARGIN_M + 0.25;
    const maxClipZ = frame.spanZ + CLIP_MARGIN_M - 0.25;
    for (let i = 0; i < ring.length; i += 1) {
        const a = ring[i];
        const b = ring[(i + 1) % ring.length];
        // Skip artificial edges created by clipping against the tile border.
        if ((a[0] <= minClipX && b[0] <= minClipX)
            || (a[0] >= maxClipX && b[0] >= maxClipX)
            || (a[1] <= minClipZ && b[1] <= minClipZ)
            || (a[1] >= maxClipZ && b[1] >= maxClipZ)) {
            continue;
        }
        const dx = b[0] - a[0];
        const dz = b[1] - a[1];
        const len = Math.hypot(dx, dz);
        if (len < 0.5) continue;
        // Outward normal in XZ plane
        const nx = (ccw ? dz : -dz) / len;
        const nz = (ccw ? -dx : dx) / len;
        // Skip rounded road end-caps and overlapping edges that lie inside another road polygon (intersections).
        if (asphaltRings && asphaltRings.length > 1) {
            const mx = (a[0] + b[0]) * 0.5;
            const mz = (a[1] + b[1]) * 0.5;
            if (pointInsideOtherRings(mx, mz, asphaltRings, selfIndex)
                || pointInsideOtherRings(mx + nx * 0.45, mz + nz * 0.45, asphaltRings, selfIndex)) {
                continue;
            }
        }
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

function parseHexRgb(hex) {
    if (typeof hex !== 'string') return null;
    const m = hex.trim().match(/^#?([0-9a-f]{6})$/i);
    if (!m) return null;
    const n = parseInt(m[1], 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function buildIndexedColorPolygons(colorFeatures, frame) {
    const out = [];
    for (const item of colorFeatures || []) {
        const rgb = Array.isArray(item?.rgb) ? item.rgb : parseHexRgb(item?.hex);
        if (!rgb) continue;
        for (const poly of extractPolygons(item.geometry)) {
            const ring = geoRingToTileLocal(poly[0], frame);
            if (ring.length < 3) continue;
            const indexed = makeIndexedRing(ring);
            out.push({ ...indexed, r: rgb[0], g: rgb[1], b: rgb[2] });
        }
    }
    return out;
}

function lookupColorPolygonAt(x, z, colorPolys) {
    for (let i = 0; i < colorPolys.length; i += 1) {
        const p = colorPolys[i];
        if (x < p.minX || x > p.maxX || z < p.minZ || z > p.maxZ) continue;
        if (pointInRing(x, z, p.ring)) return p;
    }
    return null;
}

function assignMeasuredBuildingColors(positions, indices, features, colorPolys) {
    const vertexCount = Math.floor(positions.length / 3);
    const colors = new Uint8Array(vertexCount * 4);
    let matchedFeatures = 0;
    if (!colorPolys?.length && !features.some(f => f.measuredRgb)) {
        return { colors, matchedFeatures: 0 };
    }
    for (const f of features) {
        let rgb = f.measuredRgb || null;
        if (!rgb && colorPolys?.length) {
            let sx = 0, sz = 0, cnt = 0;
            const end = f.firstIndex + f.indexCount;
            for (let i = f.firstIndex; i < end; i += 1) {
                const vi = indices[i] * 3;
                sx += positions[vi];
                sz += positions[vi + 2];
                cnt += 1;
            }
            if (cnt > 0) {
                const hit = lookupColorPolygonAt(sx / cnt, sz / cnt, colorPolys);
                if (hit) rgb = [hit.r, hit.g, hit.b];
            }
        }
        if (!rgb) continue;
        matchedFeatures += 1;
        const end = f.firstIndex + f.indexCount;
        for (let i = f.firstIndex; i < end; i += 1) {
            const c = indices[i] * 4;
            colors[c] = rgb[0];
            colors[c + 1] = rgb[1];
            colors[c + 2] = rgb[2];
            colors[c + 3] = 255;
        }
    }
    return { colors, matchedFeatures };
}

// Clips a 3D polygon (array of [x, y, z]) to the half-space evalFn(p) >= 0.
function clipPoly3D(poly, evalFn) {
    if (poly.length < 3) return [];
    const out = [];
    let prev = poly[poly.length - 1];
    let prevVal = evalFn(prev);
    for (let i = 0; i < poly.length; i += 1) {
        const cur = poly[i];
        const curVal = evalFn(cur);
        if (curVal >= 0) {
            if (prevVal < 0) {
                const t = prevVal / (prevVal - curVal);
                out.push([
                    prev[0] + (cur[0] - prev[0]) * t,
                    prev[1] + (cur[1] - prev[1]) * t,
                    prev[2] + (cur[2] - prev[2]) * t,
                ]);
            }
            out.push(cur);
        } else if (prevVal >= 0) {
            const t = prevVal / (prevVal - curVal);
            out.push([
                prev[0] + (cur[0] - prev[0]) * t,
                prev[1] + (cur[1] - prev[1]) * t,
                prev[2] + (cur[2] - prev[2]) * t,
            ]);
        }
        prev = cur;
        prevVal = curVal;
    }
    return out.length >= 3 ? out : [];
}

function buildPassageCorridors(roads, frame, sampleLocal) {
    const corridors = [];
    const seen = new Set();
    for (const f of roads || []) {
        const props = f?.properties || {};
        const tags = props.tags || {};
        const tun = String(props.tunnel || tags.tunnel || '').toLowerCase();
        if (tun !== 'building_passage') continue;
        const lines = extractCenterlines(f, frame);
        for (const line of lines) {
            for (let i = 0; i < line.length - 1; i += 1) {
                const a = line[i];
                const b = line[i + 1];
                const dx = b[0] - a[0];
                const dz = b[1] - a[1];
                const segLen = Math.hypot(dx, dz);
                if (segLen < 1.8) continue;
                const mx = (a[0] + b[0]) * 0.5;
                const mz = (a[1] + b[1]) * 0.5;
                if (!insideTile(mx, mz, frame, 4)) continue;
                const key = `${Math.round(mx)}:${Math.round(mz)}`;
                if (seen.has(key)) continue;
                seen.add(key);
                const ux = dx / segLen;
                const uz = dz / segLen;
                const rx = -uz;
                const rz = ux;
                const halfLen = segLen * 0.5 + 1.0;
                const halfW = 1.8;
                const floorY = sampleLocal(mx, mz) + SURFACE_LIFT_M.sidewalk;
                const ceilY = floorY + 3.85;
                const pad = halfLen + halfW + 1;
                corridors.push({
                    mx, mz, ux, uz, rx, rz, halfLen, halfW, floorY, ceilY,
                    minX: mx - pad, maxX: mx + pad, minZ: mz - pad, maxZ: mz + pad,
                    carvedMinU: Infinity,
                    carvedMaxU: -Infinity,
                    carvedCount: 0,
                });
            }
        }
    }
    return corridors;
}

function carveTrianglesAgainstPassages(srcPos, srcNorm, srcIdx, srcFeatures, passages) {
    if (!passages?.length || !srcIdx?.length) {
        return { positions: srcPos, normals: srcNorm, indices: srcIdx, features: srcFeatures };
    }
    const collector = createMeshCollector();
    const outFeatures = [];

    const pushPoly = (poly, nx, ny, nz) => {
        if (poly.length < 3) return;
        const base = collector.pushVertex(poly[0][0], poly[0][1], poly[0][2], nx, ny, nz);
        let prev = collector.pushVertex(poly[1][0], poly[1][1], poly[1][2], nx, ny, nz);
        for (let k = 2; k < poly.length; k += 1) {
            const cur = collector.pushVertex(poly[k][0], poly[k][1], poly[k][2], nx, ny, nz);
            collector.pushTri(base, prev, cur);
            prev = cur;
        }
    };

    for (const f of srcFeatures) {
        const firstIndex = collector.indices.length;
        const end = f.firstIndex + f.indexCount;
        for (let i = f.firstIndex; i < end; i += 3) {
            const ia = srcIdx[i] * 3;
            const ib = srcIdx[i + 1] * 3;
            const ic = srcIdx[i + 2] * 3;
            const p0 = [srcPos[ia], srcPos[ia + 1], srcPos[ia + 2]];
            const p1 = [srcPos[ib], srcPos[ib + 1], srcPos[ib + 2]];
            const p2 = [srcPos[ic], srcPos[ic + 1], srcPos[ic + 2]];
            const nx = srcNorm[ia], ny = srcNorm[ia + 1], nz = srcNorm[ia + 2];

            // Only carve vertical wall triangles whose lower portion can overlap a passage.
            let pieces = [[p0, p1, p2]];
            if (Math.abs(ny) < 0.35) {
                const tMinX = Math.min(p0[0], p1[0], p2[0]);
                const tMaxX = Math.max(p0[0], p1[0], p2[0]);
                const tMinZ = Math.min(p0[2], p1[2], p2[2]);
                const tMaxZ = Math.max(p0[2], p1[2], p2[2]);
                const tMinY = Math.min(p0[1], p1[1], p2[1]);

                for (const c of passages) {
                    if (tMinY >= c.ceilY || tMaxX < c.minX || tMinX > c.maxX || tMaxZ < c.minZ || tMinZ > c.maxZ) {
                        continue;
                    }
                    const nextPieces = [];
                    for (const poly of pieces) {
                        // Quick check whether poly overlaps corridor along u and s
                        let minU = Infinity, maxU = -Infinity, minS = Infinity, maxS = -Infinity, pMinY = Infinity;
                        for (const pt of poly) {
                            const dx = pt[0] - c.mx;
                            const dz = pt[2] - c.mz;
                            const u = dx * c.ux + dz * c.uz;
                            const s = dx * c.rx + dz * c.rz;
                            if (u < minU) minU = u;
                            if (u > maxU) maxU = u;
                            if (s < minS) minS = s;
                            if (s > maxS) maxS = s;
                            if (pt[1] < pMinY) pMinY = pt[1];
                        }
                        if (pMinY >= c.ceilY || maxU < -c.halfLen || minU > c.halfLen || maxS < -c.halfW || minS > c.halfW) {
                            nextPieces.push(poly);
                            continue;
                        }
                        // Carve doorway: keep y >= ceilY, keep s <= -halfW, keep s >= +halfW.
                        const above = clipPoly3D(poly, pt => pt[1] - c.ceilY);
                        if (above.length >= 3) nextPieces.push(above);
                        const below = clipPoly3D(poly, pt => c.ceilY - pt[1]);
                        if (below.length >= 3) {
                            const left = clipPoly3D(below, pt => -c.halfW - ((pt[0] - c.mx) * c.rx + (pt[2] - c.mz) * c.rz));
                            if (left.length >= 3) nextPieces.push(left);
                            const right = clipPoly3D(below, pt => ((pt[0] - c.mx) * c.rx + (pt[2] - c.mz) * c.rz) - c.halfW);
                            if (right.length >= 3) nextPieces.push(right);
                            const midU = (Math.max(-c.halfLen, minU) + Math.min(c.halfLen, maxU)) * 0.5;
                            if (midU < c.carvedMinU) c.carvedMinU = midU;
                            if (midU > c.carvedMaxU) c.carvedMaxU = midU;
                            c.carvedCount += 1;
                        }
                    }
                    pieces = nextPieces;
                    if (!pieces.length) break;
                }
            }
            for (const poly of pieces) pushPoly(poly, nx, ny, nz);
        }
        const count = collector.indices.length - firstIndex;
        if (count >= 3) {
            outFeatures.push({ ...f, firstIndex, indexCount: count });
        }
    }
    return {
        positions: Float32Array.from(collector.positions),
        normals: Float32Array.from(collector.normals),
        indices: Uint32Array.from(collector.indices),
        features: outFeatures,
    };
}

function emitPassageLinings(collector, passages) {
    for (const c of passages || []) {
        if (c.carvedCount === 0) continue;
        const u0 = Math.max(-c.halfLen, c.carvedMinU - 0.6);
        const u1 = Math.min(c.halfLen, c.carvedMaxU + 0.6);
        if (u1 - u0 < 1.2) continue;
        const w = c.halfW - 0.04;
        const x0 = c.mx + c.ux * u0;
        const z0 = c.mz + c.uz * u0;
        const x1 = c.mx + c.ux * u1;
        const z1 = c.mz + c.uz * u1;
        const rx = c.rx * w;
        const rz = c.rz * w;
        const y0 = c.floorY - 0.05;
        const y1 = c.ceilY;
        // Ceiling soffit
        collector.pushFlatTri(x0 - rx, y1, z0 - rz, x1 - rx, y1, z1 - rz, x1 + rx, y1, z1 + rz);
        collector.pushFlatTri(x0 - rx, y1, z0 - rz, x1 + rx, y1, z1 + rz, x0 + rx, y1, z0 + rz);
        // Left & right interior passage walls
        collector.pushFlatTri(x0 - rx, y0, z0 - rz, x1 - rx, y0, z1 - rz, x1 - rx, y1, z1 - rz);
        collector.pushFlatTri(x0 - rx, y0, z0 - rz, x1 - rx, y1, z1 - rz, x0 - rx, y1, z0 - rz);
        collector.pushFlatTri(x1 + rx, y0, z1 + rz, x0 + rx, y0, z0 + rz, x0 + rx, y1, z0 + rz);
        collector.pushFlatTri(x1 + rx, y0, z1 + rz, x0 + rx, y1, z0 + rz, x1 + rx, y1, z1 + rz);
    }
}

function addBridgeStructure(deckCollector, structCollector, line, halfW, deckLiftM, heightAt, frame) {
    const slabThicknessM = 0.65;
    const parapetH = 1.02;
    const parapetW = 0.24;
    const pierSpacingM = 16;
    const maxStep = 8;
    let totalLen = 0;
    for (let i = 0; i < line.length - 1; i += 1) {
        totalLen += Math.hypot(line[i + 1][0] - line[i][0], line[i + 1][1] - line[i][1]);
    }
    if (totalLen < 3) return;
    let pierAccum = pierSpacingM * 0.5;
    let accum = 0;
    const elevAt = (x, z) => heightAt(x, z) + deckLiftM;

    for (let i = 0; i < line.length - 1; i += 1) {
        const a = line[i];
        const b = line[i + 1];
        const dx = b[0] - a[0];
        const dz = b[1] - a[1];
        const segLen = Math.hypot(dx, dz);
        if (segLen < 0.2) continue;
        const ux = dx / segLen;
        const uz = dz / segLen;
        const rx = -uz;
        const rz = ux;
        const steps = Math.max(1, Math.ceil(segLen / maxStep));
        for (let s = 0; s < steps; s += 1) {
            const t0 = s / steps;
            const t1 = (s + 1) / steps;
            const x0 = a[0] + dx * t0;
            const z0 = a[1] + dz * t0;
            const x1 = a[0] + dx * t1;
            const z1 = a[1] + dz * t1;
            if (!insideTile((x0 + x1) * 0.5, (z0 + z1) * 0.5, frame, 2.0)) continue;
            // Walkable/drivable top deck
            emitRibbonQuad(deckCollector, x0, z0, x1, z1, halfW, elevAt, 0.02, 0);
            // Concrete girder slab + side walls
            emitRibbonQuad(structCollector, x0, z0, x1, z1, halfW + 0.15, elevAt, -slabThicknessM, slabThicknessM);
            // Left & right side parapets
            const pOff = halfW + 0.04;
            emitRibbonQuad(structCollector, x0 - rx * pOff, z0 - rz * pOff, x1 - rx * pOff, z1 - rz * pOff, parapetW * 0.5, elevAt, 0, parapetH);
            emitRibbonQuad(structCollector, x0 + rx * pOff, z0 + rz * pOff, x1 + rx * pOff, z1 + rz * pOff, parapetW * 0.5, elevAt, 0, parapetH);
        }
        // Vertical concrete bridge piers down to terrain every ~16 m
        let pos = 0;
        while (pos < segLen) {
            const need = pierSpacingM - pierAccum;
            if (pos + need > segLen) {
                pierAccum += segLen - pos;
                break;
            }
            pos += need;
            pierAccum = 0;
            const px = a[0] + ux * pos;
            const pz = a[1] + uz * pos;
            if (!insideTile(px, pz, frame, 1.0)) continue;
            const gy = heightAt(px, pz) - 0.6;
            const topY = heightAt(px, pz) + deckLiftM - slabThicknessM;
            const pierH = Math.max(0.5, topY - gy);
            const pierHalfW = Math.min(halfW * 0.65, 2.2);
            const pierHalfLen = 0.55;
            emitRibbonQuad(
                structCollector,
                px - ux * pierHalfLen, pz - uz * pierHalfLen,
                px + ux * pierHalfLen, pz + uz * pierHalfLen,
                pierHalfW,
                () => gy, 0, pierH,
            );
        }
        accum += segLen;
    }
}

function buildBuildingsFromMst1(mst1Buffers, frame, hiddenFeatureIds = null, { colorPolys = null, passages = null } = {}) {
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
    if (collector.indices.length === 0) return { buildings: null, walls: [], coloredBuildings: 0 };
    let positions = Float32Array.from(collector.positions);
    let normals = Float32Array.from(collector.normals);
    let indices = Uint32Array.from(collector.indices);
    let finalFeatures = features;
    if (passages?.length) {
        const carved = carveTrianglesAgainstPassages(positions, normals, indices, features, passages);
        positions = carved.positions;
        normals = carved.normals;
        indices = carved.indices;
        finalFeatures = carved.features;
    }
    const { wall, style } = computeBuildingFacadeAttributes({ positions, indices, features: finalFeatures });
    const { colors: color, matchedFeatures: coloredBuildings } = assignMeasuredBuildingColors(
        positions, indices, finalFeatures, colorPolys,
    );
    const walls = [];
    extractWallSegmentsFromTriangles(positions, indices, walls);
    return { buildings: { positions, normals, indices, wall, style, color }, walls, coloredBuildings };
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

function buildBuildingsFromGeoJson(buildingFeatures, frame, sampleLocal, { colorPolys = null, passages = null } = {}) {
    const collector = createMeshCollector();
    const features = [];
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
                measuredRgb: parseHexRgb(feature?.properties?.facade_color),
            });
        }
    }
    if (collector.indices.length === 0) return { buildings: null, walls: [], coloredBuildings: 0 };
    let positions = Float32Array.from(collector.positions);
    let normals = Float32Array.from(collector.normals);
    let indices = Uint32Array.from(collector.indices);
    let finalFeatures = features;
    if (passages?.length) {
        const carved = carveTrianglesAgainstPassages(positions, normals, indices, features, passages);
        positions = carved.positions;
        normals = carved.normals;
        indices = carved.indices;
        finalFeatures = carved.features;
    }
    const { wall, style } = computeBuildingFacadeAttributes({ positions, indices, features: finalFeatures });
    const { colors: color, matchedFeatures: coloredBuildings } = assignMeasuredBuildingColors(
        positions, indices, finalFeatures, colorPolys,
    );
    const walls = [];
    extractWallSegmentsFromTriangles(positions, indices, walls);
    return { buildings: { positions, normals, indices, wall, style, color }, walls, coloredBuildings };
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

function extractCenterlines(feature, frame) {
    const geom = feature?.properties?.centerline_geometry || (
        feature?.geometry?.type === 'LineString' || feature?.geometry?.type === 'MultiLineString'
            ? feature.geometry
            : null
    );
    if (!geom) return [];
    const lines = geom.type === 'LineString'
        ? [geom.coordinates]
        : geom.type === 'MultiLineString'
            ? geom.coordinates
            : [];
    const out = [];
    for (const coords of lines) {
        if (!Array.isArray(coords) || coords.length < 2) continue;
        const pts = [];
        for (const c of coords) {
            if (!Array.isArray(c) || c.length < 2) continue;
            const p = geoToTileLocal(c[0], c[1], frame);
            pts.push([p.x, p.z]);
        }
        if (pts.length >= 2) out.push(pts);
    }
    return out;
}

function insideTile(x, z, frame, margin = 1) {
    return x >= -margin && x <= frame.spanX + margin && z >= -margin && z <= frame.spanZ + margin;
}

function emitRibbonQuad(collector, ax, az, bx, bz, halfW, heightAt, liftM, heightM = 0) {
    const dx = bx - ax;
    const dz = bz - az;
    const len = Math.hypot(dx, dz);
    if (len < 0.05) return;
    const nx = (-dz / len) * halfW;
    const nz = (dx / len) * halfW;
    const ya = heightAt(ax, az) + liftM;
    const yb = heightAt(bx, bz) + liftM;
    const topA = ya + heightM;
    const topB = yb + heightM;
    // Top face (+Y normal)
    const v0 = collector.pushVertex(ax - nx, topA, az - nz, 0, 1, 0);
    const v1 = collector.pushVertex(ax + nx, topA, az + nz, 0, 1, 0);
    const v2 = collector.pushVertex(bx + nx, topB, bz + nz, 0, 1, 0);
    const v3 = collector.pushVertex(bx - nx, topB, bz - nz, 0, 1, 0);
    // Ensure upward-facing winding
    const crossY = ((az + nz) - (az - nz)) * ((bx + nx) - (ax - nx))
        - ((ax + nx) - (ax - nx)) * ((bz + nz) - (az - nz));
    if (crossY >= 0) {
        collector.pushTri(v0, v1, v2);
        collector.pushTri(v0, v2, v3);
    } else {
        collector.pushTri(v0, v2, v1);
        collector.pushTri(v0, v3, v2);
    }
    if (heightM > 0.01) {
        // Vertical sides of raised steel rail
        collector.pushFlatTri(ax - nx, ya, az - nz, bx - nx, yb, bz - nz, bx - nx, topB, bz - nz);
        collector.pushFlatTri(ax - nx, ya, az - nz, bx - nx, topB, bz - nz, ax - nx, topA, az - nz);
        collector.pushFlatTri(bx + nx, yb, bz + nz, ax + nx, ya, az + nz, ax + nx, topA, az + nz);
        collector.pushFlatTri(bx + nx, yb, bz + nz, ax + nx, topA, az + nz, bx + nx, topB, bz + nz);
    }
}

function laneOffsetsForRoad(props) {
    const hw = String(props?.highway_type || props?.highway || '').toLowerCase();
    const tags = props?.tags || props || {};
    const lanes = Number(tags.lanes);
    const laneW = 3.1;
    if (Number.isFinite(lanes) && lanes >= 2 && lanes <= 8) {
        const count = Math.round(lanes);
        const offsets = [];
        for (let i = 1; i < count; i += 1) {
            offsets.push((i - count * 0.5) * laneW);
        }
        return offsets;
    }
    if (hw === 'primary' || hw === 'trunk' || hw === 'motorway') return [-laneW, 0, laneW];
    if (hw === 'secondary' || hw === 'tertiary' || hw === 'residential' || hw === 'unclassified') return [0];
    return [];
}

function roadHalfWidthM(props) {
    const tags = props?.tags || props || {};
    const w = Number(props?.width_meters ?? tags.width);
    if (Number.isFinite(w) && w >= 2 && w <= 40) return w * 0.5;
    const lanes = Number(tags.lanes);
    if (Number.isFinite(lanes) && lanes >= 1 && lanes <= 8) return Math.max(2.6, lanes * 1.65);
    const hw = String(props?.highway_type || props?.highway || '').toLowerCase();
    return DEFAULT_ROAD_HALF_WIDTH_M[hw] ?? 3.2;
}

function tracePolylineDirection(line, startIndex, step, targetDistM = 8, minDistM = 4.5) {
    const origin = line[startIndex];
    let total = 0;
    let prev = origin;
    let samplePt = null;
    for (let idx = startIndex + step; idx >= 0 && idx < line.length; idx += step) {
        const cur = line[idx];
        const seg = Math.hypot(cur[0] - prev[0], cur[1] - prev[1]);
        if (seg < 0.05) continue;
        if (!samplePt && total + seg >= targetDistM) {
            const t = (targetDistM - total) / seg;
            samplePt = [prev[0] + (cur[0] - prev[0]) * t, prev[1] + (cur[1] - prev[1]) * t];
        }
        total += seg;
        prev = cur;
        if (total >= targetDistM) break;
    }
    if (total < minDistM) return null;
    const end = samplePt || prev;
    const dx = end[0] - origin[0];
    const dz = end[1] - origin[1];
    const len = Math.hypot(dx, dz);
    if (len < 0.5) return null;
    return { dx: dx / len, dz: dz / len };
}

function addDashedLaneMarkings(collector, line, offsets, heightAt, frame, clearZones = null) {
    const dashLen = 3.0;
    const period = 6.0;
    const halfW = 0.075;
    for (const lateral of offsets) {
        let accum = 0;
        for (let i = 0; i < line.length - 1; i += 1) {
            const a = line[i];
            const b = line[i + 1];
            const dx = b[0] - a[0];
            const dz = b[1] - a[1];
            const segLen = Math.hypot(dx, dz);
            if (segLen < 0.2) continue;
            const ux = dx / segLen;
            const uz = dz / segLen;
            const rx = -uz;
            const rz = ux;
            let pos = 0;
            while (pos < segLen) {
                const phase = (accum + pos) % period;
                if (phase < dashLen) {
                    const take = Math.min(dashLen - phase, segLen - pos);
                    if (take >= 0.4) {
                        const sx = a[0] + ux * pos + rx * lateral;
                        const sz = a[1] + uz * pos + rz * lateral;
                        const ex = a[0] + ux * (pos + take) + rx * lateral;
                        const ez = a[1] + uz * (pos + take) + rz * lateral;
                        const mx = (sx + ex) * 0.5;
                        const mz = (sz + ez) * 0.5;
                        let blocked = false;
                        if (clearZones) {
                            for (const zc of clearZones) {
                                const ddx = mx - zc.x;
                                const ddz = mz - zc.z;
                                if (ddx * ddx + ddz * ddz < zc.r2) { blocked = true; break; }
                            }
                        }
                        if (!blocked && insideTile(mx, mz, frame, 0.5)) {
                            emitRibbonQuad(collector, sx, sz, ex, ez, halfW, heightAt, SURFACE_LIFT_M.roadMarking, 0);
                        }
                    }
                    pos += Math.max(0.1, dashLen - phase);
                } else {
                    pos += period - phase;
                }
            }
            accum += segLen;
        }
    }
}

function addZebraCrosswalk(collector, x, z, dirX, dirZ, roadHalfW, heightAt, frame) {
    if (!insideTile(x, z, frame, 0)) return;
    const rx = -dirZ;
    const rz = dirX;
    const stripeLen = 2.6;
    const stripeHalfW = 0.22;
    const pitch = 0.85;
    const usable = Math.max(1.2, roadHalfW - 0.55);
    const count = Math.floor(usable / pitch);
    for (let k = -count; k <= count; k += 1) {
        const off = k * pitch;
        const cx = x + rx * off;
        const cz = z + rz * off;
        emitRibbonQuad(
            collector,
            cx - dirX * (stripeLen * 0.5), cz - dirZ * (stripeLen * 0.5),
            cx + dirX * (stripeLen * 0.5), cz + dirZ * (stripeLen * 0.5),
            stripeHalfW, heightAt, SURFACE_LIFT_M.roadMarking, 0,
        );
    }
}

function railGaugeMeters(props, railType) {
    const raw = props?.gauge ?? props?.tags?.gauge;
    if (raw != null && raw !== '') {
        const parsed = Number.parseFloat(String(raw).trim());
        if (Number.isFinite(parsed) && parsed > 0) {
            const m = parsed >= 100 ? parsed / 1000 : parsed;
            if (m >= 0.6 && m <= 2.0) return m;
        }
    }
    return railType === 'tram' ? 1.0 : 1.435;
}

function addSteelRails(collector, line, gaugeM, heightAt, frame) {
    const halfGauge = gaugeM * 0.5;
    const railHalfW = 0.035;
    const railHeightM = 0.04;
    const maxStep = 8.0;
    for (let i = 0; i < line.length - 1; i += 1) {
        const a = line[i];
        const b = line[i + 1];
        const dx = b[0] - a[0];
        const dz = b[1] - a[1];
        const segLen = Math.hypot(dx, dz);
        if (segLen < 0.1) continue;
        const rx = (-dz / segLen) * halfGauge;
        const rz = (dx / segLen) * halfGauge;
        const steps = Math.max(1, Math.ceil(segLen / maxStep));
        for (let s = 0; s < steps; s += 1) {
            const t0 = s / steps;
            const t1 = (s + 1) / steps;
            const x0 = a[0] + dx * t0;
            const z0 = a[1] + dz * t0;
            const x1 = a[0] + dx * t1;
            const z1 = a[1] + dz * t1;
            if (!insideTile((x0 + x1) * 0.5, (z0 + z1) * 0.5, frame, 1.0)) continue;
            emitRibbonQuad(collector, x0 - rx, z0 - rz, x1 - rx, z1 - rz, railHalfW, heightAt, SURFACE_LIFT_M.railSteel, railHeightM);
            emitRibbonQuad(collector, x0 + rx, z0 + rz, x1 + rx, z1 + rz, railHalfW, heightAt, SURFACE_LIFT_M.railSteel, railHeightM);
        }
    }
}

function placeStreetLampsForRoad(line, halfW, heightAt, frame, lampGrid, outLamps, maxLamps) {
    const spacingM = 28;
    const minDistM = 14;
    const cellM = 14;
    const offsetM = halfW + 0.45;
    let accum = spacingM * 0.5;
    let side = 1;
    for (let i = 0; i < line.length - 1 && outLamps.length < maxLamps * 4; i += 1) {
        const a = line[i];
        const b = line[i + 1];
        const dx = b[0] - a[0];
        const dz = b[1] - a[1];
        const segLen = Math.hypot(dx, dz);
        if (segLen < 0.5) continue;
        const ux = dx / segLen;
        const uz = dz / segLen;
        let pos = 0;
        while (pos < segLen && outLamps.length < maxLamps * 4) {
            const rem = spacingM - accum;
            if (pos + rem > segLen) {
                accum += segLen - pos;
                break;
            }
            pos += rem;
            accum = 0;
            side = -side;
            const rx = -uz * side;
            const rz = ux * side;
            const lx = a[0] + ux * pos + rx * offsetM;
            const lz = a[1] + uz * pos + rz * offsetM;
            if (lx < 1 || lx >= frame.spanX - 1 || lz < 1 || lz >= frame.spanZ - 1) continue;
            const cx = Math.floor(lx / cellM);
            const cz = Math.floor(lz / cellM);
            let tooClose = false;
            for (let gx = cx - 1; gx <= cx + 1 && !tooClose; gx += 1) {
                for (let gz = cz - 1; gz <= cz + 1 && !tooClose; gz += 1) {
                    const bucket = lampGrid.get(`${gx}:${gz}`);
                    if (!bucket) continue;
                    for (let k = 0; k < bucket.length; k += 2) {
                        if (Math.hypot(bucket[k] - lx, bucket[k + 1] - lz) < minDistM) {
                            tooClose = true;
                            break;
                        }
                    }
                }
            }
            if (tooClose) continue;
            const key = `${cx}:${cz}`;
            let bucket = lampGrid.get(key);
            if (!bucket) lampGrid.set(key, bucket = []);
            bucket.push(lx, lz);
            // Yaw rotates local +X arm to point inward toward the road centreline (-rx, -rz).
            const yaw = Math.atan2(rz, -rx);
            const ly = heightAt(lx, lz) + SURFACE_LIFT_M.sidewalk;
            outLamps.push(lx, ly, lz, yaw);
        }
    }
}

function addTramCatenaryWires(collector, line, heightAt, frame) {
    const contactH = 5.45;
    const messengerH = 6.15;
    const maxStep = 14.0;
    const contactHalfW = 0.028;
    const messengerHalfW = 0.02;
    let dropperAccum = 6.0;
    for (let i = 0; i < line.length - 1; i += 1) {
        const a = line[i];
        const b = line[i + 1];
        const dx = b[0] - a[0];
        const dz = b[1] - a[1];
        const segLen = Math.hypot(dx, dz);
        if (segLen < 0.2) continue;
        const steps = Math.max(1, Math.ceil(segLen / maxStep));
        for (let s = 0; s < steps; s += 1) {
            const t0 = s / steps;
            const t1 = (s + 1) / steps;
            const x0 = a[0] + dx * t0;
            const z0 = a[1] + dz * t0;
            const x1 = a[0] + dx * t1;
            const z1 = a[1] + dz * t1;
            if (!insideTile((x0 + x1) * 0.5, (z0 + z1) * 0.5, frame, 2.0)) continue;
            emitRibbonQuad(collector, x0, z0, x1, z1, contactHalfW, heightAt, contactH, 0.035);
            emitRibbonQuad(collector, x0, z0, x1, z1, messengerHalfW, heightAt, messengerH, 0.025);
        }
        // Subtle vertical dropper struts connecting messenger to contact wire every ~14 m
        let pos = 0;
        while (pos < segLen) {
            const need = 14.0 - dropperAccum;
            if (pos + need > segLen) {
                dropperAccum += segLen - pos;
                break;
            }
            pos += need;
            dropperAccum = 0;
            const px = a[0] + (dx / segLen) * pos;
            const pz = a[1] + (dz / segLen) * pos;
            if (!insideTile(px, pz, frame, 0.5)) continue;
            const gy = heightAt(px, pz);
            const hw = 0.018;
            collector.pushFlatTri(px - hw, gy + contactH, pz, px + hw, gy + contactH, pz, px + hw, gy + messengerH, pz);
            collector.pushFlatTri(px - hw, gy + contactH, pz, px + hw, gy + messengerH, pz, px - hw, gy + messengerH, pz);
        }
    }
}

function placeCatenaryMastsForTrack(line, heightAt, frame, mastGrid, outProps, maxMasts) {
    const spacingM = 34;
    const minDistM = 20;
    const cellM = 20;
    const offsetM = 2.45;
    let accum = spacingM * 0.5;
    let placed = 0;
    for (let i = 0; i < line.length - 1 && placed < maxMasts; i += 1) {
        const a = line[i];
        const b = line[i + 1];
        const dx = b[0] - a[0];
        const dz = b[1] - a[1];
        const segLen = Math.hypot(dx, dz);
        if (segLen < 0.5) continue;
        const ux = dx / segLen;
        const uz = dz / segLen;
        const rx = -uz;
        const rz = ux;
        let pos = 0;
        while (pos < segLen && placed < maxMasts) {
            const rem = spacingM - accum;
            if (pos + rem > segLen) {
                accum += segLen - pos;
                break;
            }
            pos += rem;
            accum = 0;
            const mx = a[0] + ux * pos + rx * offsetM;
            const mz = a[1] + uz * pos + rz * offsetM;
            if (mx < 1.5 || mx >= frame.spanX - 1.5 || mz < 1.5 || mz >= frame.spanZ - 1.5) continue;
            const cx = Math.floor(mx / cellM);
            const cz = Math.floor(mz / cellM);
            let tooClose = false;
            for (let gx = cx - 1; gx <= cx + 1 && !tooClose; gx += 1) {
                for (let gz = cz - 1; gz <= cz + 1 && !tooClose; gz += 1) {
                    const bucket = mastGrid.get(`${gx}:${gz}`);
                    if (!bucket) continue;
                    for (let k = 0; k < bucket.length; k += 2) {
                        if (Math.hypot(bucket[k] - mx, bucket[k + 1] - mz) < minDistM) {
                            tooClose = true;
                            break;
                        }
                    }
                }
            }
            if (tooClose) continue;
            const key = `${cx}:${cz}`;
            let bucket = mastGrid.get(key);
            if (!bucket) mastGrid.set(key, bucket = []);
            bucket.push(mx, mz);
            // Cantilever arm along local +X reaches back over the track (-rx, -rz).
            const yaw = Math.atan2(rz, -rx);
            const my = heightAt(mx, mz) + SURFACE_LIFT_M.sidewalk;
            outProps.push(PROP_KINDS.CATENARY_MAST, mx, my, mz, yaw, 1);
            placed += 1;
        }
    }
}

function addHedgePolyline(collector, rawCoords, heightAt, frame) {
    if (!Array.isArray(rawCoords) || rawCoords.length < 2) return;
    const pts = [];
    for (const pt of rawCoords) {
        if (!Array.isArray(pt) || pt.length < 2) continue;
        const p = geoToTileLocal(pt[0], pt[1], frame);
        pts.push([p.x, p.z]);
    }
    const halfW = 0.36;
    const hedgeH = 1.05;
    for (let i = 0; i < pts.length - 1; i += 1) {
        const a = pts[i];
        const b = pts[i + 1];
        const segLen = Math.hypot(b[0] - a[0], b[1] - a[1]);
        if (segLen < 0.25) continue;
        const steps = Math.max(1, Math.ceil(segLen / 10));
        for (let s = 0; s < steps; s += 1) {
            const t0 = s / steps;
            const t1 = (s + 1) / steps;
            const x0 = a[0] + (b[0] - a[0]) * t0;
            const z0 = a[1] + (b[1] - a[1]) * t0;
            const x1 = a[0] + (b[0] - a[0]) * t1;
            const z1 = a[1] + (b[1] - a[1]) * t1;
            if (!insideTile((x0 + x1) * 0.5, (z0 + z1) * 0.5, frame, 1.0)) continue;
            emitRibbonQuad(collector, x0, z0, x1, z1, halfW, heightAt, SURFACE_LIFT_M.greenery, hedgeH);
        }
    }
}

function addFootpathSegment(collector, seg, heightAt, frame) {
    if (!Array.isArray(seg) || seg.length < 4) return;
    const p0 = geoToTileLocal(seg[0], seg[1], frame);
    const p1 = geoToTileLocal(seg[2], seg[3], frame);
    const widthM = finite(seg[4]) ? Math.max(0.8, Math.min(4.0, seg[4])) : 1.4;
    const segLen = Math.hypot(p1.x - p0.x, p1.z - p0.z);
    if (segLen < 0.25) return;
    const steps = Math.max(1, Math.ceil(segLen / 10));
    for (let s = 0; s < steps; s += 1) {
        const t0 = s / steps;
        const t1 = (s + 1) / steps;
        const x0 = p0.x + (p1.x - p0.x) * t0;
        const z0 = p0.z + (p1.z - p0.z) * t0;
        const x1 = p0.x + (p1.x - p0.x) * t1;
        const z1 = p0.z + (p1.z - p0.z) * t1;
        if (!insideTile((x0 + x1) * 0.5, (z0 + z1) * 0.5, frame, 1.5)) continue;
        emitRibbonQuad(collector, x0, z0, x1, z1, widthM * 0.5, heightAt, SURFACE_LIFT_M.footpath, 0);
    }
}

function nearestPointOnLines(x, z, lines, maxDistM = 18) {
    let bestDistSq = maxDistM * maxDistM;
    let best = null;
    for (const line of lines) {
        for (let i = 0; i < line.length - 1; i += 1) {
            const a = line[i];
            const b = line[i + 1];
            const dx = b[0] - a[0];
            const dz = b[1] - a[1];
            const lenSq = dx * dx + dz * dz;
            if (lenSq < 0.04) continue;
            const t = Math.max(0, Math.min(1, ((x - a[0]) * dx + (z - a[1]) * dz) / lenSq));
            const px = a[0] + dx * t;
            const pz = a[1] + dz * t;
            const dSq = (x - px) * (x - px) + (z - pz) * (z - pz);
            if (dSq < bestDistSq) {
                const len = Math.sqrt(lenSq);
                bestDistSq = dSq;
                best = { px, pz, tx: dx / len, tz: dz / len, dist: Math.sqrt(dSq) };
            }
        }
    }
    return best;
}

function addTransitStop(platformCollector, tactileCollector, stop, tramLines, roadLines, heightAt, frame, outProps) {
    if (!stop || !finite(stop.lon) || !finite(stop.lat)) return;
    const p = geoToTileLocal(stop.lon, stop.lat, frame);
    if (p.x < 1 || p.x >= frame.spanX - 1 || p.z < 1 || p.z >= frame.spanZ - 1) return;
    const isTram = stop.mode === 'tram' || stop.routeType === 0;
    const hit = (isTram ? nearestPointOnLines(p.x, p.z, tramLines, 20) : null)
        || nearestPointOnLines(p.x, p.z, roadLines, 18)
        || nearestPointOnLines(p.x, p.z, tramLines, 20);
    let tx = 1, tz = 0;
    let cx = p.x, cz = p.z;
    let lx = 0, lz = 1;
    if (hit) {
        tx = hit.tx;
        tz = hit.tz;
        if (hit.dist > 0.3) {
            lx = (p.x - hit.px) / hit.dist;
            lz = (p.z - hit.pz) / hit.dist;
        } else {
            lx = -tz;
            lz = tx;
        }
        // Ensure lateral vector is strictly orthogonal to tangent
        const dot = lx * tx + lz * tz;
        lx -= tx * dot;
        lz -= tz * dot;
        const lLen = Math.hypot(lx, lz);
        if (lLen > 0.01) { lx /= lLen; lz /= lLen; } else { lx = -tz; lz = tx; }
        const clearance = isTram ? 2.25 : 4.2;
        cx = hit.px + lx * clearance;
        cz = hit.pz + lz * clearance;
    }
    const platHalfLen = isTram ? 8.5 : 5.5;
    const platHalfW = isTram ? 1.15 : 1.0;
    const platH = isTram ? 0.22 : 0.18;
    const ax = cx - tx * platHalfLen;
    const az = cz - tz * platHalfLen;
    const bx = cx + tx * platHalfLen;
    const bz = cz + tz * platHalfLen;
    emitRibbonQuad(platformCollector, ax, az, bx, bz, platHalfW, heightAt, SURFACE_LIFT_M.platform, platH);
    // Yellow tactile safety strip along the boarding edge facing the track/road (-lx, -lz).
    const edgeOff = platHalfW - 0.24;
    emitRibbonQuad(
        tactileCollector,
        ax - lx * edgeOff, az - lz * edgeOff,
        bx - lx * edgeOff, bz - lz * edgeOff,
        0.16, heightAt, SURFACE_LIFT_M.platform + platH + 0.012, 0,
    );
    // Place waiting shelter toward the back of the platform facing the track/road (-lx, -lz).
    const sx = cx + lx * 0.35;
    const sz = cz + lz * 0.35;
    const sy = heightAt(sx, sz) + SURFACE_LIFT_M.platform + platH;
    const yaw = Math.atan2(lz, -lx);
    outProps.push(PROP_KINDS.SHELTER, sx, sy, sz, yaw, 1);
}

function compassDegToYaw(deg) {
    const rad = (Number(deg) || 0) * Math.PI / 180;
    // Compass bearing: 0° = north (0, -1), 90° = east (+1, 0) → local +X yaw = atan2(-fz, fx)
    return Math.atan2(Math.cos(rad), Math.sin(rad));
}

// Compiles one complete S3T1 binary tile from provider data.
export function compileBakedCityTile({
    tile,
    elevationGrid,
    roads = [],
    decor = [],
    water = [],
    footpaths = [],
    hedges = [],
    crossings = [],
    benches = [],
    trafficLights = [],
    fountains = [],
    stops = [],
    facadeColorPolygons = [],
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
        footpath: createMeshCollector(),
        cycleway: createMeshCollector(),
        greenery: createMeshCollector(),
        hedge: createMeshCollector(),
        water: createMeshCollector(),
        rail: createMeshCollector(),
        curb: createMeshCollector(),
        platform: createMeshCollector(),
        tactileStrip: createMeshCollector(),
        roadMarking: createMeshCollector(),
        railSteel: createMeshCollector(),
        catenaryWire: createMeshCollector(),
        passage: createMeshCollector(),
        bridgeDeck: createMeshCollector(),
        bridgeStructure: createMeshCollector(),
    };

    const minX = -CLIP_MARGIN_M;
    const maxX = frame.spanX + CLIP_MARGIN_M;
    const minZ = -CLIP_MARGIN_M;
    const maxZ = frame.spanZ + CLIP_MARGIN_M;

    const asphaltRings = [];
    const addFeaturePolygons = (feature, kind, collectCurb = false) => {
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
            if (collectCurb) {
                asphaltRings.push(makeIndexedRing(clippedOuter));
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

    const lampGrid = new Map();
    const mastGrid = new Map();
    const packedLampCoords = [];
    const packedProps = [];
    const junctionNodes = new Map();
    const drivableRoads = [];
    const tramLines = [];
    const roadCenterlines = [];
    const seenCenterlineIds = new Set();

    let bridgeCount = 0;
    for (const f of roads) {
        const props = f?.properties || {};
        const tags = props.tags || {};
        const railType = String(props.railway_type || props.railway || '').toLowerCase();
        const hwType = String(props.highway_type || props.highway || '').toLowerCase();
        const brTag = String(props.bridge || tags.bridge || '').toLowerCase();
        const tunTag = String(props.tunnel || tags.tunnel || '').toLowerCase();
        const layerNum = Number(props.layer ?? tags.layer);
        const isBridge = (brTag && brTag !== 'no' && brTag !== 'false') || (Number.isFinite(layerNum) && layerNum >= 1);
        const isUnderground = ((tunTag && tunTag !== 'no' && tunTag !== 'false' && tunTag !== 'building_passage')
            || (Number.isFinite(layerNum) && layerNum <= -1)) && !isBridge;

        // Skip draping underground tunnels onto surface streets (avoids z-fighting with roads above).
        if (isUnderground) continue;

        const kind = classifyRoadSurface(f);
        if (!isBridge) {
            addFeaturePolygons(f, kind, kind === 'asphalt');
        }

        const osmKey = `${props.osm_id ?? ''}:${props.railway_type || props.highway_type || ''}:${isBridge ? 'b' : 'g'}`;
        if (props.osm_id != null && seenCenterlineIds.has(osmKey)) continue;
        if (props.osm_id != null) seenCenterlineIds.add(osmKey);

        const lines = extractCenterlines(f, frame);
        if (!lines.length) continue;

        if (isBridge) {
            bridgeCount += 1;
            const level = Number.isFinite(layerNum) && layerNum >= 1 ? Math.min(3, Math.round(layerNum)) : 1;
            const isPed = hwType === 'footway' || hwType === 'pedestrian' || hwType === 'steps' || hwType === 'path' || hwType === 'cycleway';
            const deckLiftM = (isPed ? 3.8 : 5.2) * level;
            const halfW = railType ? (railType === 'tram' ? 1.8 : 2.6) : (isPed ? 1.6 : roadHalfWidthM(props));
            const bridgeHeightAt = (x, z) => sampleLocal(x, z) + deckLiftM;
            for (const line of lines) {
                addBridgeStructure(collectors.bridgeDeck, collectors.bridgeStructure, line, halfW, deckLiftM, sampleLocal, frame);
                if (railType === 'tram' || railType === 'rail' || railType === 'light_rail') {
                    const gaugeM = railGaugeMeters(props, railType);
                    addSteelRails(collectors.railSteel, line, gaugeM, bridgeHeightAt, frame);
                }
            }
            continue;
        }

        if (railType === 'tram' || railType === 'rail' || railType === 'light_rail') {
            const gaugeM = railGaugeMeters(props, railType);
            for (const line of lines) {
                if (railType === 'rail') {
                    // Heavy-rail gravel ballast bed + cross sleepers beneath the 1.435 m steel rails.
                    for (let i = 0; i < line.length - 1; i += 1) {
                        const a = line[i];
                        const b = line[i + 1];
                        const dx = b[0] - a[0];
                        const dz = b[1] - a[1];
                        const segLen = Math.hypot(dx, dz);
                        if (segLen < 0.2) continue;
                        if (insideTile((a[0] + b[0]) * 0.5, (a[1] + b[1]) * 0.5, frame, 2.5)) {
                            emitRibbonQuad(collectors.rail, a[0], a[1], b[0], b[1], 2.25, sampleLocal, SURFACE_LIFT_M.rail, 0);
                        }
                    }
                }
                addSteelRails(collectors.railSteel, line, gaugeM, sampleLocal, frame);
                if (railType === 'tram' || railType === 'light_rail') {
                    tramLines.push(line);
                    addTramCatenaryWires(collectors.catenaryWire, line, sampleLocal, frame);
                    placeCatenaryMastsForTrack(line, sampleLocal, frame, mastGrid, packedProps, 80);
                }
            }
        }

        if (DRIVABLE_HIGHWAYS.has(hwType) && !railType) {
            const offsets = laneOffsetsForRoad(props);
            const halfW = roadHalfWidthM(props);
            for (const line of lines) {
                roadCenterlines.push(line);
                if (offsets.length) drivableRoads.push({ line, offsets });
                // Track road vertices to find 3+ way intersections for zebra crosswalks.
                for (let i = 0; i < line.length; i += 1) {
                    const p = line[i];
                    if (!insideTile(p[0], p[1], frame, 2)) continue;
                    const qk = `${Math.round(p[0] * 2)}:${Math.round(p[1] * 2)}`;
                    let entry = junctionNodes.get(qk);
                    if (!entry) junctionNodes.set(qk, entry = { x: p[0], z: p[1], arms: [] });
                    const pushArm = (dir) => {
                        if (!dir) return;
                        for (const existing of entry.arms) {
                            if (existing.dx * dir.dx + existing.dz * dir.dz > 0.88) {
                                existing.halfW = Math.max(existing.halfW, halfW);
                                return;
                            }
                        }
                        entry.arms.push({ dx: dir.dx, dz: dir.dz, halfW });
                    };
                    if (i > 0) pushArm(tracePolylineDirection(line, i, -1));
                    if (i + 1 < line.length) pushArm(tracePolylineDirection(line, i, 1));
                }
            }
        }

        if (LAMP_HIGHWAYS.has(hwType) && !railType) {
            const halfW = roadHalfWidthM(props);
            for (const line of lines) {
                placeStreetLampsForRoad(line, halfW, sampleLocal, frame, lampGrid, packedLampCoords, 160);
            }
        }
    }

    // Emit curbs only on true road edges (skipping overlapping segments inside intersections).
    for (let i = 0; i < asphaltRings.length; i += 1) {
        addCurbRibbon(collectors.curb, asphaltRings[i].ring, sampleLocal, SURFACE_LIFT_M.asphalt, frame, asphaltRings, i);
    }

    // Emit zebra crosswalks on approaches to 3+ way drivable road junctions, and record clear zones
    // so dashed lane markings stop cleanly before entering intersections.
    const clearZones = [];
    const placedZebras = [];
    for (const node of junctionNodes.values()) {
        if (node.arms.length < 3) continue;
        let maxHalfW = 3.5;
        for (const arm of node.arms) {
            if (arm.halfW > maxHalfW) maxHalfW = arm.halfW;
        }
        const crossRadius = Math.min(10, maxHalfW + 3.2);
        clearZones.push({ x: node.x, z: node.z, r2: crossRadius * crossRadius });
        for (const arm of node.arms) {
            const setback = Math.min(9.5, Math.max(5.2, maxHalfW + 1.8));
            const zx = node.x + arm.dx * setback;
            const zz = node.z + arm.dz * setback;
            if (!insideTile(zx, zz, frame, 0)) continue;
            let dup = false;
            for (const prev of placedZebras) {
                if (Math.hypot(prev[0] - zx, prev[1] - zz) < 4.5) { dup = true; break; }
            }
            if (dup) continue;
            placedZebras.push([zx, zz]);
            addZebraCrosswalk(
                collectors.roadMarking,
                zx,
                zz,
                arm.dx,
                arm.dz,
                arm.halfW,
                sampleLocal,
                frame,
            );
        }
    }

    for (const road of drivableRoads) {
        addDashedLaneMarkings(collectors.roadMarking, road.line, road.offsets, sampleLocal, frame, clearZones);
    }

    // Add real OSM pedestrian crossings (deduped against junction zebras).
    for (const item of crossings) {
        if (!Array.isArray(item) || item.length < 2) continue;
        const p = geoToTileLocal(item[1], item[0], frame);
        if (!insideTile(p.x, p.z, frame, 0)) continue;
        let dup = false;
        for (const prev of placedZebras) {
            if (Math.hypot(prev[0] - p.x, prev[1] - p.z) < 5.0) { dup = true; break; }
        }
        if (dup) continue;
        placedZebras.push([p.x, p.z]);
        const rad = (Number(item[2]) || 0) * Math.PI / 180;
        addZebraCrosswalk(collectors.roadMarking, p.x, p.z, Math.sin(rad), -Math.cos(rad), 3.6, sampleLocal, frame);
    }

    // Bake park footpaths & 3D hedges.
    for (const seg of footpaths) addFootpathSegment(collectors.footpath, seg, sampleLocal, frame);
    for (const hedge of hedges) addHedgePolyline(collectors.hedge, hedge, sampleLocal, frame);

    // Bake transit stop platforms, tactile strips, and shelters.
    for (const stop of stops) {
        addTransitStop(collectors.platform, collectors.tactileStrip, stop, tramLines, roadCenterlines, sampleLocal, frame, packedProps);
    }

    // Bake instanced street furniture props (benches, traffic lights, fountains).
    for (const item of benches) {
        if (!Array.isArray(item) || item.length < 2) continue;
        const p = geoToTileLocal(item[1], item[0], frame);
        if (p.x < 0.5 || p.x >= frame.spanX - 0.5 || p.z < 0.5 || p.z >= frame.spanZ - 0.5) continue;
        const y = sampleLocal(p.x, p.z) + SURFACE_LIFT_M.sidewalk;
        packedProps.push(PROP_KINDS.BENCH, p.x, y, p.z, compassDegToYaw(item[2]), 1);
    }
    for (const item of trafficLights) {
        if (!Array.isArray(item) || item.length < 2) continue;
        const p = geoToTileLocal(item[1], item[0], frame);
        if (p.x < 0.5 || p.x >= frame.spanX - 0.5 || p.z < 0.5 || p.z >= frame.spanZ - 0.5) continue;
        const y = sampleLocal(p.x, p.z) + SURFACE_LIFT_M.sidewalk;
        packedProps.push(PROP_KINDS.TRAFFIC_LIGHT, p.x, y, p.z, compassDegToYaw(item[2]), 1);
    }
    for (const item of fountains) {
        if (!Array.isArray(item) || item.length < 2) continue;
        const p = geoToTileLocal(item[1], item[0], frame);
        if (p.x < 1 || p.x >= frame.spanX - 1 || p.z < 1 || p.z >= frame.spanZ - 1) continue;
        const radius = finite(item[2]) ? Math.max(1.1, Math.min(5.5, item[2])) : 1.8;
        const y = sampleLocal(p.x, p.z) + SURFACE_LIFT_M.sidewalk;
        packedProps.push(PROP_KINDS.FOUNTAIN, p.x, y, p.z, 0, radius);
    }

    const passages = buildPassageCorridors(roads, frame, sampleLocal);
    const colorPolys = buildIndexedColorPolygons(facadeColorPolygons, frame);

    const builtBuildings = mst1Buildings.length > 0
        ? buildBuildingsFromMst1(mst1Buildings, frame, hiddenFeatureIds, { colorPolys, passages })
        : buildBuildingsFromGeoJson(geojsonBuildings, frame, sampleLocal, { colorPolys, passages });

    emitPassageLinings(collectors.passage, passages);
    const carvedPassages = passages.filter(c => c.carvedCount > 0).length;

    const surfaces = [terrainSurface];
    for (const kind of [
        'water', 'greenery', 'sidewalk', 'footpath', 'asphalt', 'cycleway',
        'rail', 'curb', 'platform', 'tactileStrip', 'roadMarking', 'railSteel',
        'hedge', 'catenaryWire', 'passage', 'bridgeDeck', 'bridgeStructure',
    ]) {
        const mesh = collectors[kind].finish(kind);
        if (mesh) surfaces.push(mesh);
    }

    const packedTrees = packTrees(trees, frame, sampleLocal);
    const packedLamps = Float32Array.from(packedLampCoords);
    const packedPropsArr = Float32Array.from(packedProps);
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
        lamps: packedLamps,
        props: packedPropsArr,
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
            coloredBuildings: builtBuildings.coloredBuildings || 0,
            passages: carvedPassages,
            bridges: bridgeCount,
            trees: Math.floor(packedTrees.length / 6),
            lamps: Math.floor(packedLamps.length / 4),
            props: Math.floor(packedPropsArr.length / 6),
            walls: Math.floor(packedWalls.length / 8),
        },
    };
}
