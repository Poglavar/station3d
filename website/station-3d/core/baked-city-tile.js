// Binary S3T1 baked-city tile codec, Slippy tile math, facade attribute builder,
// and height/wall spatial queries. Pure JS with no DOM or Three.js dependencies.

import { classifyBuildingFabric, FACADE_FLAGS } from './baked-building-fabric.js';
import {
    decodeBakedTileProvenance,
    encodeBakedTileProvenance,
} from './baked-tile-provenance.js';
import { DEG_TO_RAD, EARTH_RADIUS_M, geoToLocal } from './math.js';

export const S3T1_MAGIC = 0x31543353; // 'S3T1' little-endian
export const S3T1_VERSION = 1;
export const S3T1_MAX_BYTES = 32 * 1024 * 1024;

export const SURFACE_KINDS = Object.freeze([
    'terrain',
    'asphalt',
    'sidewalk',
    'footpath',
    'cycleway',
    'greenery',
    'hedge',
    'water',
    'rail',
    'tramBed',
    'curb',
    'platform',
    'tactileStrip',
    'roadMarking',
    'railSteel',
    'catenaryWire',
    'passage',
    'bridgeDeck',
    'bridgeStructure',
    'railSleepers',
]);

export const PROP_KINDS = Object.freeze({
    BENCH: 0,
    TRAFFIC_LIGHT: 1,
    FOUNTAIN: 2,
    CATENARY_MAST: 3,
    SHELTER: 4,
    KIOSK: 5,
});

// Geometric non-house rule matching /zgrade/3d/js/building-attributes.js:
// narrow tall shapes (monument pedestals including Ban Jelacic's 5.76 m x 5.3 m,
// chimneys, vents) and tiny low structures (booths, sheds, utility huts) render as
// bare stone/plaster without fake apartment windows or pitched roof tiles.
const PLAIN_MAX_SIDE_M = 5.5;
const PLAIN_MIN_HEIGHT_M = 2.5;
const PLAIN_TALL_MAX_SIDE_M = 5.8;
const PLAIN_TALL_RATIO = 0.9;
const PLAIN_LOW_MAX_SIDE_M = 6.2;
const PLAIN_LOW_MAX_HEIGHT_M = 3.6;

export function isPlainBuilding(sideM, heightM) {
    if (!Number.isFinite(sideM) || !Number.isFinite(heightM)) return false;
    if (heightM < PLAIN_LOW_MAX_HEIGHT_M && sideM <= PLAIN_LOW_MAX_SIDE_M) return true;
    return heightM >= PLAIN_MIN_HEIGHT_M
        && (sideM <= PLAIN_MAX_SIDE_M || (sideM <= PLAIN_TALL_MAX_SIDE_M && heightM >= PLAIN_TALL_RATIO * sideM));
}

const EARTH_CIRCUMFERENCE_M = 2 * Math.PI * 6378137;
const HALF_WORLD_M = EARTH_CIRCUMFERENCE_M / 2;
const WALL_MAX_UP = 0.35;
const LEVEL_M = 0.05;
const ANGLE_BINS = 45;
const PLANE_STEP_M = 0.50;
const COLUMN_M = 0.5;
const CM_MAX = 65535;
const INT16_MIN = -32768;
const INT16_MAX = 32767;

export function lonToMercatorX(lon) {
    return (lon / 180) * HALF_WORLD_M;
}

export function latToMercatorY(lat) {
    const clamped = Math.max(-85.05112878, Math.min(85.05112878, lat));
    const rad = clamped * DEG_TO_RAD;
    return Math.log(Math.tan(Math.PI / 4 + rad / 2)) * 6378137;
}

export function mercatorXToLon(x) {
    return (x / HALF_WORLD_M) * 180;
}

export function mercatorYToLat(y) {
    return (2 * Math.atan(Math.exp(y / 6378137)) - Math.PI / 2) / DEG_TO_RAD;
}

export function lonLatToTile(lon, lat, zoom) {
    const n = 2 ** zoom;
    const x = Math.floor(((lon + 180) / 360) * n);
    const rad = Math.max(-85.05112878, Math.min(85.05112878, lat)) * DEG_TO_RAD;
    const y = Math.floor((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2 * n);
    return {
        z: zoom,
        x: Math.max(0, Math.min(n - 1, x)),
        y: Math.max(0, Math.min(n - 1, y)),
    };
}

export function tileBoundsGeo(z, x, y) {
    const n = 2 ** z;
    const west = (x / n) * 360 - 180;
    const east = ((x + 1) / n) * 360 - 180;
    const north = Math.atan(Math.sinh(Math.PI * (1 - (2 * y) / n))) / DEG_TO_RAD;
    const south = Math.atan(Math.sinh(Math.PI * (1 - (2 * (y + 1)) / n))) / DEG_TO_RAD;
    return { west, south, east, north };
}

export function tileLocalFrame(z, x, y) {
    const bounds = tileBoundsGeo(z, x, y);
    const centerLat = (bounds.north + bounds.south) * 0.5;
    const centerLon = (bounds.west + bounds.east) * 0.5;
    const se = geoToLocal(bounds.east, bounds.south, bounds.west, bounds.north);
    return {
        z,
        x,
        y,
        bounds,
        originLon: bounds.west,
        originLat: bounds.north,
        centerLon,
        centerLat,
        spanX: Math.max(1, se.x),
        spanZ: Math.max(1, se.z),
    };
}

// Converts lon/lat to tile-local metres (x east from west edge, z south from north edge).
export function geoToTileLocal(lon, lat, frame) {
    const cosLat = Math.cos(frame.originLat * DEG_TO_RAD);
    const x = (lon - frame.originLon) * DEG_TO_RAD * EARTH_RADIUS_M * cosLat;
    const z = (frame.originLat - lat) * DEG_TO_RAD * EARTH_RADIUS_M;
    return { x, z };
}

export function seedOfId(id) {
    const text = String(id ?? '0');
    let hash = 0x811c9dc5;
    for (let i = 0; i < text.length; i += 1) {
        hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193) >>> 0;
    }
    return (hash ^ (hash >>> 13) ^ (hash >>> 21)) & 255;
}

function clampUint16(value) {
    const rounded = Math.round(value);
    return rounded < 0 ? 0 : (rounded > 65535 ? 65535 : rounded);
}

function clampInt16(value) {
    const rounded = Math.round(value);
    return rounded < INT16_MIN ? INT16_MIN : (rounded > INT16_MAX ? INT16_MAX : rounded);
}

function clampInt8(value) {
    const rounded = Math.round(value);
    return rounded < -127 ? -127 : (rounded > 127 ? 127 : rounded);
}

function centimetres(metres) {
    const v = Math.round(metres * 100);
    return v < 0 ? 0 : (v > CM_MAX ? CM_MAX : v);
}

function halfMetres(metres) {
    return Math.max(0, Math.min(255, Math.round(metres * 2)));
}

function edgeAt(sa, ya, sb, yb, s) {
    if (s < Math.min(sa, sb) || s > Math.max(sa, sb)) return -Infinity;
    const run = sb - sa;
    return Math.abs(run) < 1e-9 ? Math.max(ya, yb) : ya + (yb - ya) * (s - sa) / run;
}

// Computes per-vertex facade attributes for GPU procedural window/roof rendering:
//   wall:  Uint16x4 [heightAboveBaseCm, alongWallCm, wallLengthCm, windowTopCm]
//   style: Uint8x4  [seed, heightHalfM, FACADE_FLAGS, roofCode]
export function computeBuildingFacadeAttributes({ positions, indices, features }) {
    const vertexCount = Math.floor(positions.length / 3);
    const wall = new Uint16Array(vertexCount * 4);
    const style = new Uint8Array(vertexCount * 4);
    let columnScratch = new Float32Array(2048);

    const buildings = [];
    const roofsKnown = features.some(f => f.statusCode === 1 || f.statusCode === 5 || f.surveyed === true);
    for (const feature of features) {
        const first = feature.firstIndex;
        const end = first + feature.indexCount;
        let base = Infinity;
        let top = -Infinity;
        let west = Infinity;
        let east = -Infinity;
        let north = Infinity;
        let south = -Infinity;
        for (let i = first; i < end; i += 1) {
            const at = indices[i] * 3;
            const x = positions[at];
            const y = positions[at + 1];
            const z = positions[at + 2];
            if (x < west) west = x;
            if (x > east) east = x;
            if (z < north) north = z;
            if (z > south) south = z;
            if (y < base) base = y;
            if (y > top) top = y;
        }
        if (!(top >= base)) continue;

        const seed = seedOfId(feature.featureId);
        const surveyed = feature.surveyed === true || feature.statusCode === 1 ? 1 : 0;
        const maxPlanSide = Math.max(east - west, south - north);
        const plainFlag = (feature.plain === true || isPlainBuilding(maxPlanSide, top - base)) ? FACADE_FLAGS.PLAIN : 0;
        // Match /zgrade/3d ROOF codes: 0 = unknown, 1 = flat, 2 = pitched (statusCode 5)
        const measuredRoof = feature.statusCode === 5
            ? 2
            : feature.statusCode != null
                ? ((surveyed || (feature.statusCode === 2 && roofsKnown)) ? 1 : 0)
                : ((surveyed || feature.measuredRoof === true) ? 1 : 0);
        let lowestWallTop = Infinity;
        const faces = new Map();
        const triCount = Math.floor((end - first) / 3);
        const triangleFaces = new Array(triCount);
        const wallTops = [];
        let wallArea = 0;

        for (let i = first, tri = 0; i < end; i += 3, tri += 1) {
            const a = indices[i] * 3;
            const b = indices[i + 1] * 3;
            const c = indices[i + 2] * 3;
            const abx = positions[b] - positions[a];
            const aby = positions[b + 1] - positions[a + 1];
            const abz = positions[b + 2] - positions[a + 2];
            const acx = positions[c] - positions[a];
            const acy = positions[c + 1] - positions[a + 1];
            const acz = positions[c + 2] - positions[a + 2];
            const nx = aby * acz - abz * acy;
            const ny = abz * acx - abx * acz;
            const nz = abx * acy - aby * acx;
            const flat = Math.hypot(nx, nz);
            const len = Math.hypot(nx, ny, nz);
            if (!(len > 0) || Math.abs(ny) / len >= WALL_MAX_UP || !(flat > 0)) continue;
            const wallTop = Math.max(positions[a + 1], positions[b + 1], positions[c + 1]);
            if (wallTop < lowestWallTop) lowestWallTop = wallTop;
            wallTops.push([wallTop, len]);
            wallArea += len;
            const hx = nx / flat;
            const hz = nz / flat;
            const angle = Math.round(Math.atan2(hz, hx) / (2 * Math.PI) * ANGLE_BINS);
            const offset = Math.round((hx * positions[a] + hz * positions[a + 2]) / PLANE_STEP_M);
            const key = ((angle + ANGLE_BINS) % ANGLE_BINS) * 1048576 + (offset & 1048575);
            let face = faces.get(key);
            if (!face) {
                face = {
                    tx: -hz, tz: hx, plane: hx * positions[a] + hz * positions[a + 2],
                    start: Infinity, finish: -Infinity, low: Infinity, top: -Infinity, count: 0, offset: 0,
                };
                faces.set(key, face);
            }
            for (const v of [a, b, c]) {
                const along = face.tx * positions[v] + face.tz * positions[v + 2];
                if (along < face.start) face.start = along;
                if (along > face.finish) face.finish = along;
                if (positions[v + 1] > face.top) face.top = positions[v + 1];
                if (positions[v + 1] < face.low) face.low = positions[v + 1];
            }
            triangleFaces[tri] = face;
        }

        // Without a survey the eaves count, not the ridge. A sliver beside a passage or a porch is
        // not the eaves, so the lowest tenth of the wall's area has no say; nor is a low base the
        // eaves of the tower on it, so walls mostly much taller than that decide instead.
        let height = top - base;
        if (!surveyed && wallTops.length) {
            wallTops.sort((p, q) => p[0] - q[0]);
            const reaching = (share) => {
                let below = 0;
                return wallTops.find(([, area]) => (below += area) >= wallArea * share)[0] - base;
            };
            const eaves = reaching(0.1), usual = reaching(0.5);
            height = eaves < usual * 0.6 ? usual : eaves;
        }
        const heightCode = halfMetres(height);
        const columnsNeeded = surveyed === 1 || lowestWallTop < top - LEVEL_M;
        if (columnsNeeded) {
            let columns = 0;
            for (const face of faces.values()) {
                face.count = Math.max(1, Math.ceil((face.finish - face.start) / COLUMN_M));
                face.offset = columns;
                columns += face.count;
            }
            if (columns > columnScratch.length) columnScratch = new Float32Array(columns * 2);
            columnScratch.fill(-Infinity, 0, columns);
            for (let i = first, tri = 0; i < end; i += 3, tri += 1) {
                const face = triangleFaces[tri];
                if (!face) continue;
                const a = indices[i] * 3;
                const b = indices[i + 1] * 3;
                const c = indices[i + 2] * 3;
                const sa = face.tx * positions[a] + face.tz * positions[a + 2];
                const sb = face.tx * positions[b] + face.tz * positions[b + 2];
                const sc = face.tx * positions[c] + face.tz * positions[c + 2];
                const ya = positions[a + 1];
                const yb = positions[b + 1];
                const yc = positions[c + 1];
                const low = Math.min(sa, sb, sc);
                const high = Math.max(sa, sb, sc);
                const fromCol = Math.max(0, Math.ceil((low - face.start) / COLUMN_M - 0.5));
                const toCol = Math.min(face.count - 1, Math.floor((high - face.start) / COLUMN_M - 0.5));
                for (let col = fromCol; col <= toCol; col += 1) {
                    const s = face.start + (col + 0.5) * COLUMN_M;
                    const h = Math.max(edgeAt(sa, ya, sb, yb, s), edgeAt(sb, yb, sc, yc, s), edgeAt(sc, yc, sa, ya, s));
                    if (h > columnScratch[face.offset + col]) columnScratch[face.offset + col] = h;
                }
            }
        }

        for (let i = first, tri = 0; i < end; i += 3, tri += 1) {
            const face = triangleFaces[tri];
            let windowTop = face ? face.top : 0;
            if (columnsNeeded && face) {
                const sa = face.tx * positions[indices[i] * 3] + face.tz * positions[indices[i] * 3 + 2];
                const sb = face.tx * positions[indices[i + 1] * 3] + face.tz * positions[indices[i + 1] * 3 + 2];
                const sc = face.tx * positions[indices[i + 2] * 3] + face.tz * positions[indices[i + 2] * 3 + 2];
                const fromCol = Math.max(0, Math.ceil((Math.min(sa, sb, sc) - face.start) / COLUMN_M - 0.5));
                const toCol = Math.min(face.count - 1, Math.floor((Math.max(sa, sb, sc) - face.start) / COLUMN_M - 0.5));
                let lowest = Infinity;
                for (let col = fromCol; col <= toCol; col += 1) {
                    const h = columnScratch[face.offset + col];
                    if (h < lowest && h > -Infinity) lowest = h;
                }
                if (lowest < Infinity) windowTop = lowest;
            }
            const faceLength = face ? centimetres(face.finish - face.start) : 0;
            const windowTopCm = face ? centimetres(windowTop - base) : 0;
            for (let corner = 0; corner < 3; corner += 1) {
                const v = indices[i + corner];
                const src = v * 3;
                const dst = v * 4;
                wall[dst] = centimetres(positions[src + 1] - base);
                if (face && faceLength >= wall[dst + 2]) {
                    wall[dst + 1] = centimetres(face.tx * positions[src] + face.tz * positions[src + 2] - face.start);
                    wall[dst + 2] = faceLength;
                    wall[dst + 3] = windowTopCm;
                }
                style[dst] = seed;
                style[dst + 1] = heightCode;
                style[dst + 2] = plainFlag;
                style[dst + 3] = measuredRoof;
            }
        }
        buildings.push({ first, end, base, faces: [...faces.values()], triangleFaces });
    }

    // Facts that need the neighbours: party walls, the ends of slabs, old town fabric.
    classifyBuildingFabric({ positions, indices, buildings });
    for (const building of buildings) {
        const shared = building.oldFabric ? FACADE_FLAGS.OLD_FABRIC : 0;
        for (let i = building.first, tri = 0; i < building.end; i += 3, tri += 1) {
            const face = building.triangleFaces[tri];
            const own = face && centimetres(face.finish - face.start) >= wall[indices[i] * 4 + 2] ? face.flags : 0;
            for (let corner = 0; corner < 3; corner += 1) style[indices[i + corner] * 4 + 2] |= shared | own;
        }
    }
    return { wall, style, buildings };
}

function align4(n) {
    return (n + 3) & ~3;
}

function packQuantizedPositions(positions, minX, spanX, minZ, spanZ, baseY) {
    const count = Math.floor(positions.length / 3);
    const out = new ArrayBuffer(count * 6);
    const view = new DataView(out);
    const invX = spanX > 0 ? 65535 / spanX : 0;
    const invZ = spanZ > 0 ? 65535 / spanZ : 0;
    for (let i = 0; i < count; i += 1) {
        const src = i * 3;
        const off = i * 6;
        view.setUint16(off, clampUint16((positions[src] - minX) * invX), true);
        view.setInt16(off + 2, clampInt16((positions[src + 1] - baseY) * 100), true);
        view.setUint16(off + 4, clampUint16((positions[src + 2] - minZ) * invZ), true);
    }
    return new Uint8Array(out);
}

function unpackQuantizedPositions(bytes, vertexCount, minX, spanX, minZ, spanZ, baseY) {
    const out = new Float32Array(vertexCount * 3);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const scaleX = spanX / 65535;
    const scaleZ = spanZ / 65535;
    for (let i = 0; i < vertexCount; i += 1) {
        const off = i * 6;
        const dst = i * 3;
        out[dst] = minX + view.getUint16(off, true) * scaleX;
        out[dst + 1] = baseY + view.getInt16(off + 2, true) * 0.01;
        out[dst + 2] = minZ + view.getUint16(off + 4, true) * scaleZ;
    }
    return out;
}

function packNormals(normals) {
    const out = new Int8Array(normals.length);
    for (let i = 0; i < normals.length; i += 1) {
        out[i] = clampInt8(normals[i] * 127);
    }
    return out;
}

function unpackNormals(packed) {
    const out = new Float32Array(packed.length);
    for (let i = 0; i < packed.length; i += 1) {
        out[i] = packed[i] / 127;
    }
    return out;
}

function meshBoundsXZ(positions, fallbackSpanX, fallbackSpanZ) {
    let minX = Infinity;
    let maxX = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    for (let i = 0; i < positions.length; i += 3) {
        const x = positions[i];
        const z = positions[i + 2];
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (z < minZ) minZ = z;
        if (z > maxZ) maxZ = z;
    }
    if (!Number.isFinite(minX)) return { minX: 0, spanX: fallbackSpanX, minZ: 0, spanZ: fallbackSpanZ };
    return {
        minX,
        spanX: Math.max(1e-3, maxX - minX),
        minZ,
        spanZ: Math.max(1e-3, maxZ - minZ),
    };
}

function toBytes(view) {
    return new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
}

// Encodes a baked tile into a compact, little-endian S3T1 binary buffer.
export function encodeBakedCityTile({
    tile,
    frame,
    baseY,
    heightGridSize,
    heightGrid,
    surfaces = [],
    buildings = null,
    shells = null,
    trees = null,
    lamps = null,
    props = null,
    walls = null,
    tunnelMarkers = null,
    provenance = null,
}) {
    if (!tile || !frame) throw new TypeError('encodeBakedCityTile requires tile and frame');
    const chunks = [];
    let offset = 0;
    const pushBytes = (bytes) => {
        const start = offset;
        const u8 = bytes instanceof Uint8Array ? bytes : toBytes(bytes);
        chunks.push(u8);
        offset += u8.byteLength;
        const pad = align4(offset) - offset;
        if (pad > 0) {
            chunks.push(new Uint8Array(pad));
            offset += pad;
        }
        return { offset: start, byteLength: u8.byteLength };
    };

    const gridBytes = heightGrid?.length ? pushBytes(heightGrid) : null;

    const surfaceHeaders = [];
    for (const surface of surfaces) {
        const vertexCount = Math.floor((surface.positions?.length || 0) / 3);
        const indexCount = surface.indices?.length || 0;
        if (!vertexCount || !indexCount) continue;
        const b = surface.sharedTileBounds
            ? { minX: 0, spanX: frame.spanX, minZ: 0, spanZ: frame.spanZ }
            : meshBoundsXZ(surface.positions, frame.spanX, frame.spanZ);
        const posRef = pushBytes(packQuantizedPositions(surface.positions, b.minX, b.spanX, b.minZ, b.spanZ, baseY));
        const normRef = pushBytes(packNormals(surface.normals));
        let uvRef = null;
        if (surface.uvs?.length === vertexCount * 2) {
            const packedUv = new Int16Array(vertexCount * 2);
            for (let u = 0; u < packedUv.length; u += 1) {
                packedUv[u] = clampInt16(surface.uvs[u] * 100);
            }
            uvRef = pushBytes(packedUv);
        }
        const indexBytes = vertexCount <= 65535 ? 2 : 4;
        const packedIdx = indexBytes === 2 ? Uint16Array.from(surface.indices) : Uint32Array.from(surface.indices);
        const idxRef = pushBytes(packedIdx);
        surfaceHeaders.push({
            kind: surface.kind,
            vertexCount,
            indexCount,
            indexBytes,
            minX: b.minX,
            spanX: b.spanX,
            minZ: b.minZ,
            spanZ: b.spanZ,
            pos: posRef,
            norm: normRef,
            uv: uvRef,
            idx: idxRef,
        });
    }

    let buildingHeader = null;
    if (buildings?.positions?.length && buildings?.indices?.length) {
        const vertexCount = Math.floor(buildings.positions.length / 3);
        const indexCount = buildings.indices.length;
        const b = meshBoundsXZ(buildings.positions, frame.spanX, frame.spanZ);
        const posRef = pushBytes(packQuantizedPositions(buildings.positions, b.minX, b.spanX, b.minZ, b.spanZ, baseY));
        const normRef = pushBytes(packNormals(buildings.normals));
        const indexBytes = vertexCount <= 65535 ? 2 : 4;
        const packedIdx = indexBytes === 2 ? Uint16Array.from(buildings.indices) : Uint32Array.from(buildings.indices);
        const idxRef = pushBytes(packedIdx);
        const wallRef = pushBytes(buildings.wall);
        const styleRef = pushBytes(buildings.style);
        const colorRef = buildings.color?.length ? pushBytes(buildings.color) : null;
        buildingHeader = {
            vertexCount,
            indexCount,
            indexBytes,
            minX: b.minX,
            spanX: b.spanX,
            minZ: b.minZ,
            spanZ: b.spanZ,
            pos: posRef,
            norm: normRef,
            idx: idxRef,
            wall: wallRef,
            style: styleRef,
            color: colorRef,
        };
    }

    let shellsHeader = null;
    if (shells?.positions?.length && shells?.indices?.length && Array.isArray(shells.ranges) && shells.ranges.length > 0) {
        const vertexCount = Math.floor(shells.positions.length / 3);
        const indexCount = shells.indices.length;
        const b = meshBoundsXZ(shells.positions, frame.spanX, frame.spanZ);
        const posRef = pushBytes(packQuantizedPositions(shells.positions, b.minX, b.spanX, b.minZ, b.spanZ, baseY));
        const normRef = pushBytes(packNormals(shells.normals));
        const indexBytes = vertexCount <= 65535 ? 2 : 4;
        const packedIdx = indexBytes === 2 ? Uint16Array.from(shells.indices) : Uint32Array.from(shells.indices);
        const idxRef = pushBytes(packedIdx);
        const colorRef = shells.color?.length ? pushBytes(shells.color) : null;
        const ranges = shells.ranges
            .filter(r => r && Array.isArray(r.modelIds) && r.modelIds.length > 0 && r.indexCount >= 3)
            .map(r => ({
                modelIds: r.modelIds.map(String),
                firstIndex: r.firstIndex,
                indexCount: r.indexCount,
                heightM: Math.max(0, Math.round((Number(r.heightM) || 0) * 10) / 10),
                featureId: r.featureId != null ? String(r.featureId) : '',
                ...(r.statusCode != null ? { statusCode: r.statusCode } : {}),
                ...(r.plain ? { plain: true } : {}),
            }));
        if (ranges.length > 0) {
            shellsHeader = {
                vertexCount,
                indexCount,
                indexBytes,
                minX: b.minX,
                spanX: b.spanX,
                minZ: b.minZ,
                spanZ: b.spanZ,
                pos: posRef,
                norm: normRef,
                idx: idxRef,
                color: colorRef,
                ranges,
            };
        }
    }

    const treeCount = trees ? Math.floor(trees.length / 6) : 0;
    const treesRef = treeCount > 0 ? pushBytes(trees instanceof Float32Array ? trees : Float32Array.from(trees)) : null;

    const lampCount = lamps ? Math.floor(lamps.length / 4) : 0;
    const lampsRef = lampCount > 0 ? pushBytes(lamps instanceof Float32Array ? lamps : Float32Array.from(lamps)) : null;

    const propCount = props ? Math.floor(props.length / 6) : 0;
    const propsRef = propCount > 0 ? pushBytes(props instanceof Float32Array ? props : Float32Array.from(props)) : null;

    const wallCount = walls ? Math.floor(walls.length / 8) : 0;
    const wallsRef = wallCount > 0 ? pushBytes(walls instanceof Float32Array ? walls : Float32Array.from(walls)) : null;

    const provenanceBytes = provenance
        ? (provenance instanceof Uint8Array ? provenance : encodeBakedTileProvenance(provenance))
        : null;
    const provenanceRef = provenanceBytes?.byteLength ? pushBytes(provenanceBytes) : null;

    const header = {
        v: S3T1_VERSION,
        tile: { z: tile.z, x: tile.x, y: tile.y },
        originLon: frame.originLon,
        originLat: frame.originLat,
        spanX: frame.spanX,
        spanZ: frame.spanZ,
        baseY,
        heightGridSize: heightGridSize || 0,
        heightGrid: gridBytes,
        surfaces: surfaceHeaders,
        buildings: buildingHeader,
        shells: shellsHeader || undefined,
        trees: treeCount > 0 ? { count: treeCount, ...treesRef } : null,
        lamps: lampCount > 0 ? { count: lampCount, ...lampsRef } : null,
        props: propCount > 0 ? { count: propCount, ...propsRef } : null,
        walls: wallCount > 0 ? { count: wallCount, ...wallsRef } : null,
        tunnelMarkers: Array.isArray(tunnelMarkers) && tunnelMarkers.length > 0 ? tunnelMarkers : undefined,
        provenance: provenanceRef || undefined,
    };
    const headerBytes = new TextEncoder().encode(JSON.stringify(header));
    const headerPadded = align4(headerBytes.byteLength);
    const totalLength = 12 + headerPadded + offset;
    if (totalLength > S3T1_MAX_BYTES) throw new Error(`S3T1 tile exceeds ${S3T1_MAX_BYTES} byte limit`);

    const out = new Uint8Array(totalLength);
    const view = new DataView(out.buffer);
    view.setUint32(0, S3T1_MAGIC, true);
    view.setUint32(4, S3T1_VERSION, true);
    view.setUint32(8, headerBytes.byteLength, true);
    out.set(headerBytes, 12);
    let cursor = 12 + headerPadded;
    for (const chunk of chunks) {
        out.set(chunk, cursor);
        cursor += chunk.byteLength;
    }
    return out;
}

// The replacement record lies on the same ground as the tile's meshes, so it is rescaled with them.
function scaleProvenanceXZ(provenance, scaleX, scaleZ) {
    if (!provenance) return;
    const scalePairs = (values) => {
        for (let i = 0; i + 1 < values.length; i += 2) { values[i] *= scaleX; values[i + 1] *= scaleZ; }
    };
    for (const way of provenance.railWays || []) scalePairs(way.polyline);
    for (const bore of provenance.tunnelBores || []) {
        for (const member of bore.members) scalePairs(member.polyline);
        for (const ring of bore.rings) { ring.cx *= scaleX; ring.cz *= scaleZ; }
    }
    for (const cap of provenance.portalCaps || []) {
        cap.x *= scaleX;
        cap.z *= scaleZ;
        for (let i = 0; i + 2 < cap.positions.length; i += 3) { cap.positions[i] *= scaleX; cap.positions[i + 2] *= scaleZ; }
        for (let i = 0; i + 3 < cap.walls.length; i += 8) scalePairs(cap.walls.subarray(i, i + 4));
    }
}

// Decodes an S3T1 binary tile into GPU-ready typed arrays (safe to run inside a Web Worker).
// When anchorLat/anchorLon are provided, rescales the tile's local XZ span from its
// own tile-north projection to the session anchor's local metre projection so adjacent
// tiles meet seamlessly (0 mm gap) at any latitude distance from the session anchor.
export function decodeBakedCityTile(input, { anchorLat = null, anchorLon = null, decodeProvenance = true } = {}) {
    const bytes = input instanceof Uint8Array
        ? input
        : input instanceof ArrayBuffer
            ? new Uint8Array(input)
            : ArrayBuffer.isView(input)
                ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength)
                : null;
    if (!bytes || bytes.byteLength < 12) throw new Error('Truncated S3T1 tile header');
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (view.getUint32(0, true) !== S3T1_MAGIC) throw new Error('Invalid S3T1 magic');
    const version = view.getUint32(4, true);
    if (version !== S3T1_VERSION) throw new Error(`Unsupported S3T1 version ${version}`);
    const headerLen = view.getUint32(8, true);
    const dataStart = 12 + align4(headerLen);
    if (dataStart > bytes.byteLength) throw new Error('Truncated S3T1 header JSON');
    const header = JSON.parse(new TextDecoder().decode(bytes.subarray(12, 12 + headerLen)));

    const sliceBytes = (ref) => {
        const start = dataStart + ref.offset;
        const end = start + ref.byteLength;
        if (end > bytes.byteLength) throw new Error('Truncated S3T1 section');
        return bytes.subarray(start, end);
    };
    const copyTyped = (Typed, ref) => {
        const sub = sliceBytes(ref);
        const copy = new Uint8Array(sub.byteLength);
        copy.set(sub);
        return new Typed(copy.buffer);
    };

    const heightGrid = header.heightGrid ? copyTyped(Int16Array, header.heightGrid) : null;

    const surfaces = [];
    for (const s of header.surfaces || []) {
        const positions = unpackQuantizedPositions(
            sliceBytes(s.pos), s.vertexCount, s.minX, s.spanX, s.minZ, s.spanZ, header.baseY,
        );
        const normals = unpackNormals(new Int8Array(
            bytes.buffer, bytes.byteOffset + dataStart + s.norm.offset, s.norm.byteLength,
        ));
        const indices = s.indexBytes === 2
            ? copyTyped(Uint16Array, s.idx)
            : copyTyped(Uint32Array, s.idx);
        let uvs = null;
        if (s.uv) {
            const rawUv = copyTyped(Int16Array, s.uv);
            uvs = new Float32Array(rawUv.length);
            for (let u = 0; u < rawUv.length; u += 1) uvs[u] = rawUv[u] * 0.01;
        }
        surfaces.push({ kind: s.kind, positions, normals, uvs, indices });
    }

    let buildings = null;
    if (header.buildings) {
        const b = header.buildings;
        const positions = unpackQuantizedPositions(
            sliceBytes(b.pos), b.vertexCount, b.minX, b.spanX, b.minZ, b.spanZ, header.baseY,
        );
        const normals = unpackNormals(new Int8Array(
            bytes.buffer, bytes.byteOffset + dataStart + b.norm.offset, b.norm.byteLength,
        ));
        const indices = b.indexBytes === 2
            ? copyTyped(Uint16Array, b.idx)
            : copyTyped(Uint32Array, b.idx);
        const wall = copyTyped(Uint16Array, b.wall);
        const style = copyTyped(Uint8Array, b.style);
        const color = b.color ? copyTyped(Uint8Array, b.color) : null;
        buildings = { positions, normals, indices, wall, style, color };
    }

    let shells = null;
    if (header.shells) {
        const sh = header.shells;
        const positions = unpackQuantizedPositions(
            sliceBytes(sh.pos), sh.vertexCount, sh.minX, sh.spanX, sh.minZ, sh.spanZ, header.baseY,
        );
        const normals = unpackNormals(new Int8Array(
            bytes.buffer, bytes.byteOffset + dataStart + sh.norm.offset, sh.norm.byteLength,
        ));
        const indices = sh.indexBytes === 2
            ? copyTyped(Uint16Array, sh.idx)
            : copyTyped(Uint32Array, sh.idx);
        const color = sh.color ? copyTyped(Uint8Array, sh.color) : null;
        const ranges = Array.isArray(sh.ranges)
            ? sh.ranges.map((r) => {
                const statusCode = r.statusCode ?? null;
                return {
                    modelIds: Array.isArray(r.modelIds) ? r.modelIds.map(String) : [],
                    firstIndex: Number(r.firstIndex) || 0,
                    indexCount: Number(r.indexCount) || 0,
                    heightM: Number(r.heightM) || 0,
                    featureId: r.featureId != null ? String(r.featureId) : '',
                    statusCode,
                    surveyed: statusCode === 1,
                    measuredRoof: statusCode === 1 || statusCode === 2 || statusCode === 5,
                    plain: Boolean(r.plain),
                };
            })
            : [];
        shells = { positions, normals, indices, color, ranges, wall: null, style: null };
    }

    const trees = header.trees ? copyTyped(Float32Array, header.trees) : new Float32Array(0);
    const lamps = header.lamps ? copyTyped(Float32Array, header.lamps) : new Float32Array(0);
    const props = header.props ? copyTyped(Float32Array, header.props) : new Float32Array(0);
    const walls = header.walls ? copyTyped(Float32Array, header.walls) : new Float32Array(0);
    const provenance = (decodeProvenance && header.provenance)
        ? decodeBakedTileProvenance(sliceBytes(header.provenance))
        : null;
    let tunnelMarkers = Array.isArray(header.tunnelMarkers) ? header.tunnelMarkers : [];
    let spanX = header.spanX;
    let spanZ = header.spanZ;
    if (Number.isFinite(anchorLat) && Number.isFinite(anchorLon)
        && header.tile && Number.isFinite(header.tile.z)
        && Number.isFinite(header.tile.x) && Number.isFinite(header.tile.y)
        && spanX > 0 && spanZ > 0) {
        const bounds = tileBoundsGeo(header.tile.z, header.tile.x, header.tile.y);
        const nw = geoToLocal(bounds.west, bounds.north, anchorLon, anchorLat);
        const se = geoToLocal(bounds.east, bounds.south, anchorLon, anchorLat);
        const targetSpanX = se.x - nw.x;
        const targetSpanZ = se.z - nw.z;
        if (targetSpanX > 0 && targetSpanZ > 0) {
            const scaleX = targetSpanX / spanX;
            const scaleZ = targetSpanZ / spanZ;
            if (Math.abs(scaleX - 1) > 1e-7 || Math.abs(scaleZ - 1) > 1e-7) {
                for (const s of surfaces) {
                    const p = s.positions;
                    for (let i = 0; i < p.length; i += 3) {
                        p[i] *= scaleX;
                        p[i + 2] *= scaleZ;
                    }
                }
                if (buildings) {
                    const p = buildings.positions;
                    for (let i = 0; i < p.length; i += 3) {
                        p[i] *= scaleX;
                        p[i + 2] *= scaleZ;
                    }
                }
                if (shells) {
                    const p = shells.positions;
                    for (let i = 0; i < p.length; i += 3) {
                        p[i] *= scaleX;
                        p[i + 2] *= scaleZ;
                    }
                }
                for (let i = 0; i + 2 < trees.length; i += 6) {
                    trees[i] *= scaleX;
                    trees[i + 2] *= scaleZ;
                }
                for (let i = 0; i + 2 < lamps.length; i += 4) {
                    lamps[i] *= scaleX;
                    lamps[i + 2] *= scaleZ;
                }
                for (let i = 0; i + 3 < props.length; i += 6) {
                    props[i + 1] *= scaleX;
                    props[i + 3] *= scaleZ;
                }
                for (let i = 0; i + 3 < walls.length; i += 8) {
                    walls[i] *= scaleX;
                    walls[i + 1] *= scaleZ;
                    walls[i + 2] *= scaleX;
                    walls[i + 3] *= scaleZ;
                }
                if (tunnelMarkers.length) {
                    tunnelMarkers = tunnelMarkers.map(m => (
                        m && Number.isFinite(m.x) && Number.isFinite(m.z)
                            ? { ...m, x: m.x * scaleX, z: m.z * scaleZ }
                            : m
                    ));
                }
                scaleProvenanceXZ(provenance, scaleX, scaleZ);
                spanX = targetSpanX;
                spanZ = targetSpanZ;
            }
        }
    }

    return {
        tile: header.tile,
        originLon: header.originLon,
        originLat: header.originLat,
        spanX,
        spanZ,
        baseY: header.baseY,
        heightGridSize: header.heightGridSize,
        heightGrid,
        surfaces,
        buildings,
        shells,
        trees,
        lamps,
        props,
        walls,
        tunnelMarkers,
        provenance,
    };
}

// Bilinear ground height lookup in O(1) from a decoded tile's embedded height grid.
export function sampleTileHeightGrid(decoded, localX, localZ) {
    const size = decoded?.heightGridSize || 0;
    const grid = decoded?.heightGrid;
    if (size < 2 || !grid) return null;
    const u = (localX / decoded.spanX) * (size - 1);
    const v = (localZ / decoded.spanZ) * (size - 1);
    if (u < -0.01 || v < -0.01 || u > size - 0.99 || v > size - 0.99) return null;
    const cu = Math.max(0, Math.min(size - 1, u));
    const cv = Math.max(0, Math.min(size - 1, v));
    const x0 = Math.min(size - 2, Math.floor(cu));
    const z0 = Math.min(size - 2, Math.floor(cv));
    const tx = cu - x0;
    const tz = cv - z0;
    const i00 = z0 * size + x0;
    const i10 = i00 + 1;
    const i01 = i00 + size;
    const i11 = i01 + 1;
    const h00 = grid[i00];
    const h10 = grid[i10];
    const h01 = grid[i01];
    const h11 = grid[i11];
    const h0 = h00 + (h10 - h00) * tx;
    const h1 = h01 + (h11 - h01) * tx;
    return decoded.baseY + (h0 + (h1 - h0) * tz) * 0.01;
}

const GROUND_SURFACE_KINDS = new Set([
    'terrain', 'asphalt', 'sidewalk', 'footpath', 'cycleway',
    'greenery', 'water', 'rail', 'platform',
]);
const TRAM_UNDERLYING_SURFACE_KINDS = new Set([
    'terrain', 'asphalt', 'sidewalk', 'footpath', 'cycleway',
    'greenery', 'rail',
]);

export const TRAM_BED_CLEARANCE_M = 0.025;
export const TRAM_RAIL_BASE_CLEARANCE_M = 0.028;
export const TRAM_RAIL_TOP_CLEARANCE_M = 0.060;
const TRAM_RAIL_ABOVE_BED_BASE_M = 0.003;
const TRAM_RAIL_ABOVE_BED_TOP_M = 0.035;
const MAX_GROUND_BELOW_TRAM_M = 0.12;
const MAX_GROUND_ABOVE_TRAM_M = 0.40;

// Fast 2D CSR triangle elevation query over an arbitrary list of { pos, idx } meshes.
// Used both when compiling baked tiles and when repairing already-baked tiles on load.
export function buildSurfaceTriQuery(meshes, spanX, spanZ, cellSizeM = 6) {
    const valid = (meshes || []).filter(m => m?.pos?.length >= 9 && m?.idx?.length >= 3);
    if (valid.length === 0) {
        return { maxYAt: () => null };
    }
    const gSpanX = Math.max(1, Number(spanX) || 1);
    const gSpanZ = Math.max(1, Number(spanZ) || 1);
    const cols = Math.max(1, Math.ceil(gSpanX / cellSizeM));
    const rows = Math.max(1, Math.ceil(gSpanZ / cellSizeM));
    const grid = buildCsrTriGrid(valid, cellSizeM, 0, 0, cols, rows, { upwardOnly: false });

    function maxYAt(x, z, nearY = null, maxBelow = Infinity, maxAbove = Infinity) {
        if (x < -0.25 || x > gSpanX + 0.25 || z < -0.25 || z > gSpanZ + 0.25) return null;
        const cx = Math.max(0, Math.min(cols - 1, Math.floor(x / cellSizeM)));
        const cz = Math.max(0, Math.min(rows - 1, Math.floor(z / cellSizeM)));
        const cell = cz * cols + cx;
        const start = grid.offsets[cell] * 2;
        const end = grid.offsets[cell + 1] * 2;
        if (start >= end) return null;
        const entries = grid.entries;
        let best = -Infinity;
        const minAllowed = nearY !== null ? nearY - maxBelow : -Infinity;
        const maxAllowed = nearY !== null ? nearY + maxAbove : Infinity;
        for (let k = start; k < end; k += 2) {
            const { pos, idx } = valid[entries[k]];
            const tri = entries[k + 1];
            const ia = idx[tri] * 3;
            const ib = idx[tri + 1] * 3;
            const ic = idx[tri + 2] * 3;
            const ax = pos[ia];
            const az = pos[ia + 2];
            const v0x = pos[ib] - ax;
            const v0z = pos[ib + 2] - az;
            const v1x = pos[ic] - ax;
            const v1z = pos[ic + 2] - az;
            const denom = v0x * v1z - v1x * v0z;
            if (Math.abs(denom) < 1e-7) continue;
            const v2x = x - ax;
            const v2z = z - az;
            const u = (v2x * v1z - v1x * v2z) / denom;
            const v = (v0x * v2z - v2x * v0z) / denom;
            if (u < -0.002 || v < -0.002 || u + v > 1.002) continue;
            const y = pos[ia + 1] + u * (pos[ib + 1] - pos[ia + 1]) + v * (pos[ic + 1] - pos[ia + 1]);
            if (y < minAllowed || y > maxAllowed) continue;
            if (y > best) best = y;
        }
        return best > -Infinity ? best : null;
    }

    return { maxYAt };
}

// Guarantees that at-grade tramBed and railSteel sit strictly above the actual emitted
// ground mesh triangles (sidewalk / square paving, terrain, asphalt, footpath, etc.),
// preventing coarse terrain-triangle chords or convex ridges from cutting through tracks.
// Bridges and tunnels lie outside the tight vertical window and are left untouched.
export function conformTramSurfacesToGround({
    surfaces,
    spanX,
    spanZ,
    cellSizeM = 6,
    tramBedClearanceM = TRAM_BED_CLEARANCE_M,
    railBaseClearanceM = TRAM_RAIL_BASE_CLEARANCE_M,
    railTopClearanceM = TRAM_RAIL_TOP_CLEARANCE_M,
} = {}) {
    if (!Array.isArray(surfaces) || surfaces.length === 0) return false;
    const tramBed = surfaces.find(s => s?.kind === 'tramBed' && s.positions?.length >= 9 && s.indices?.length >= 3);
    const railSteel = surfaces.find(s => s?.kind === 'railSteel' && s.positions?.length >= 9 && s.indices?.length >= 3);
    if (!tramBed && !railSteel) return false;

    const groundMeshes = [];
    for (const s of surfaces) {
        if (TRAM_UNDERLYING_SURFACE_KINDS.has(s?.kind) && s.positions?.length >= 9 && s.indices?.length >= 3) {
            groundMeshes.push({ pos: s.positions, idx: s.indices });
        }
    }
    if (groundMeshes.length === 0) return false;

    const groundQuery = buildSurfaceTriQuery(groundMeshes, spanX, spanZ, cellSizeM);
    let changed = false;

    if (tramBed) {
        const pos = tramBed.positions;
        const idx = tramBed.indices;
        const vCount = Math.floor(pos.length / 3);
        for (let v = 0; v < vCount; v += 1) {
            const off = v * 3;
            const x = pos[off];
            const y = pos[off + 1];
            const z = pos[off + 2];
            const gY = groundQuery.maxYAt(x, z, y, MAX_GROUND_BELOW_TRAM_M, MAX_GROUND_ABOVE_TRAM_M);
            if (gY === null) continue;
            const minY = gY + tramBedClearanceM;
            if (y < minY - 1e-4) {
                pos[off + 1] = minY;
                changed = true;
            }
        }
        // Clear any convex ridge crossing edge midpoints or triangle centroids.
        const extraLift = new Float32Array(vCount);
        for (let t = 0; t + 2 < idx.length; t += 3) {
            const i0 = idx[t];
            const i1 = idx[t + 1];
            const i2 = idx[t + 2];
            const o0 = i0 * 3;
            const o1 = i1 * 3;
            const o2 = i2 * 3;
            const x0 = pos[o0]; const y0 = pos[o0 + 1]; const z0 = pos[o0 + 2];
            const x1 = pos[o1]; const y1 = pos[o1 + 1]; const z1 = pos[o1 + 2];
            const x2 = pos[o2]; const y2 = pos[o2 + 1]; const z2 = pos[o2 + 2];
            let maxDeficit = 0;
            const samples = [
                [(x0 + x1) * 0.5, (y0 + y1) * 0.5, (z0 + z1) * 0.5],
                [(x1 + x2) * 0.5, (y1 + y2) * 0.5, (z1 + z2) * 0.5],
                [(x2 + x0) * 0.5, (y2 + y0) * 0.5, (z2 + z0) * 0.5],
                [(x0 + x1 + x2) / 3, (y0 + y1 + y2) / 3, (z0 + z1 + z2) / 3],
            ];
            for (let s = 0; s < 4; s += 1) {
                const [sx, sy, sz] = samples[s];
                const gY = groundQuery.maxYAt(sx, sz, sy, MAX_GROUND_BELOW_TRAM_M, MAX_GROUND_ABOVE_TRAM_M);
                if (gY === null) continue;
                const deficit = (gY + tramBedClearanceM) - sy;
                if (deficit > maxDeficit && deficit <= MAX_GROUND_ABOVE_TRAM_M) {
                    maxDeficit = deficit;
                }
            }
            if (maxDeficit > 0.001) {
                if (maxDeficit > extraLift[i0]) extraLift[i0] = maxDeficit;
                if (maxDeficit > extraLift[i1]) extraLift[i1] = maxDeficit;
                if (maxDeficit > extraLift[i2]) extraLift[i2] = maxDeficit;
            }
        }
        for (let v = 0; v < vCount; v += 1) {
            if (extraLift[v] > 0) {
                pos[v * 3 + 1] += extraLift[v];
                changed = true;
            }
        }
    }

    if (railSteel) {
        const tramBedQuery = tramBed
            ? buildSurfaceTriQuery([{ pos: tramBed.positions, idx: tramBed.indices }], spanX, spanZ, cellSizeM)
            : null;
        const pos = railSteel.positions;
        const idx = railSteel.indices;
        const reqAt = (x, y, z, isTop) => {
            const gY = groundQuery.maxYAt(x, z, y, MAX_GROUND_BELOW_TRAM_M, MAX_GROUND_ABOVE_TRAM_M);
            const bY = tramBedQuery
                ? tramBedQuery.maxYAt(x, z, y, MAX_GROUND_BELOW_TRAM_M, MAX_GROUND_ABOVE_TRAM_M)
                : null;
            let req = -Infinity;
            if (gY !== null) {
                req = Math.max(req, gY + (isTop ? railTopClearanceM : railBaseClearanceM));
            }
            if (bY !== null) {
                req = Math.max(req, bY + (isTop ? TRAM_RAIL_ABOVE_BED_TOP_M : TRAM_RAIL_ABOVE_BED_BASE_M));
            }
            return req;
        };
        for (let t = 0; t + 2 < idx.length; t += 3) {
            const i0 = idx[t];
            const i1 = idx[t + 1];
            const i2 = idx[t + 2];
            const o0 = i0 * 3;
            const o1 = i1 * 3;
            const o2 = i2 * 3;
            const x0 = pos[o0]; const y0 = pos[o0 + 1]; const z0 = pos[o0 + 2];
            const x1 = pos[o1]; const y1 = pos[o1 + 1]; const z1 = pos[o1 + 2];
            const x2 = pos[o2]; const y2 = pos[o2 + 1]; const z2 = pos[o2 + 2];
            const abx = x1 - x0; const aby = y1 - y0; const abz = z1 - z0;
            const acx = x2 - x0; const acy = y2 - y0; const acz = z2 - z0;
            const nx = aby * acz - abz * acy;
            const ny = abz * acx - abx * acz;
            const nz = abx * acy - aby * acx;
            const nLen = Math.hypot(nx, ny, nz);
            if (!(nLen > 1e-7)) continue;
            const isTopFace = Math.abs(ny) / nLen > 0.5;
            if (isTopFace) {
                for (const off of [o0, o1, o2]) {
                    const req = reqAt(pos[off], pos[off + 1], pos[off + 2], true);
                    if (pos[off + 1] < req - 1e-4) {
                        pos[off + 1] = req;
                        changed = true;
                    }
                }
                const ny0 = pos[o0 + 1]; const ny1 = pos[o1 + 1]; const ny2 = pos[o2 + 1];
                let maxDeficit = 0;
                const samples = [
                    [(x0 + x1) * 0.5, (ny0 + ny1) * 0.5, (z0 + z1) * 0.5],
                    [(x1 + x2) * 0.5, (ny1 + ny2) * 0.5, (z1 + z2) * 0.5],
                    [(x2 + x0) * 0.5, (ny2 + ny0) * 0.5, (z2 + z0) * 0.5],
                    [(x0 + x1 + x2) / 3, (ny0 + ny1 + ny2) / 3, (z0 + z1 + z2) / 3],
                ];
                for (let s = 0; s < 4; s += 1) {
                    const [sx, sy, sz] = samples[s];
                    const req = reqAt(sx, sy, sz, true);
                    const deficit = req - sy;
                    if (deficit > maxDeficit && deficit <= MAX_GROUND_ABOVE_TRAM_M) {
                        maxDeficit = deficit;
                    }
                }
                if (maxDeficit > 0.001) {
                    pos[o0 + 1] += maxDeficit;
                    pos[o1 + 1] += maxDeficit;
                    pos[o2 + 1] += maxDeficit;
                    changed = true;
                }
            } else {
                const minY = Math.min(y0, y1, y2);
                const maxY = Math.max(y0, y1, y2);
                const midY = (minY + maxY) * 0.5;
                const hasHeight = (maxY - minY) > 0.01;
                for (const off of [o0, o1, o2]) {
                    const isTopVert = hasHeight && pos[off + 1] > midY;
                    const req = reqAt(pos[off], pos[off + 1], pos[off + 2], isTopVert);
                    if (pos[off + 1] < req - 1e-4) {
                        pos[off + 1] = req;
                        changed = true;
                    }
                }
            }
        }
    }

    return changed;
}

function collectSupportMeshes(decoded) {
    const out = [];
    if (decoded?.buildings?.positions?.length && decoded?.buildings?.indices?.length) {
        out.push({ pos: decoded.buildings.positions, idx: decoded.buildings.indices, isBridge: false });
    }
    for (const s of decoded?.surfaces || []) {
        if (s?.kind === 'bridgeDeck' && s.positions?.length && s.indices?.length) {
            out.push({ pos: s.positions, idx: s.indices, isBridge: true });
        }
    }
    return out;
}

function collectGroundMeshes(decoded) {
    const out = [];
    for (const s of decoded?.surfaces || []) {
        if (s?.kind === 'platform' && s.positions?.length && s.indices?.length) {
            out.push({ kind: s.kind, pos: s.positions, idx: s.indices });
        }
    }
    for (const s of decoded?.surfaces || []) {
        if (s?.kind !== 'platform' && GROUND_SURFACE_KINDS.has(s?.kind) && s.positions?.length && s.indices?.length) {
            out.push({ kind: s.kind, pos: s.positions, idx: s.indices });
        }
    }
    const caps = decoded?.provenance?.portalCaps;
    if (Array.isArray(caps)) {
        for (let pIdx = 0; pIdx < caps.length; pIdx += 1) {
            const cap = caps[pIdx];
            if (cap?.positions?.length && cap?.groundIndices?.length) {
                out.push({
                    kind: 'terrain',
                    pos: cap.positions,
                    idx: cap.groundIndices,
                    portalCapIndex: pIdx,
                });
            }
        }
    }
    return out;
}

function buildCsrWallGrid(walls, wallCount, cellSizeM, originX, originZ, cols, rows) {
    const cellCount = cols * rows;
    const counts = new Int32Array(cellCount);
    const invCell = 1 / cellSizeM;
    for (let i = 0; i < wallCount; i += 1) {
        const off = i * 8;
        const ax = walls[off];
        const az = walls[off + 1];
        const bx = walls[off + 2];
        const bz = walls[off + 3];
        const cx0 = Math.max(0, Math.min(cols - 1, Math.floor((Math.min(ax, bx) - originX) * invCell)));
        const cx1 = Math.max(0, Math.min(cols - 1, Math.floor((Math.max(ax, bx) - originX) * invCell)));
        const cz0 = Math.max(0, Math.min(rows - 1, Math.floor((Math.min(az, bz) - originZ) * invCell)));
        const cz1 = Math.max(0, Math.min(rows - 1, Math.floor((Math.max(az, bz) - originZ) * invCell)));
        for (let cz = cz0; cz <= cz1; cz += 1) {
            const rowOff = cz * cols;
            for (let cx = cx0; cx <= cx1; cx += 1) counts[rowOff + cx] += 1;
        }
    }
    const offsets = new Int32Array(cellCount + 1);
    for (let c = 0; c < cellCount; c += 1) offsets[c + 1] = offsets[c] + counts[c];
    const entries = new Int32Array(offsets[cellCount]);
    const cursor = offsets.slice(0, cellCount);
    for (let i = 0; i < wallCount; i += 1) {
        const off = i * 8;
        const ax = walls[off];
        const az = walls[off + 1];
        const bx = walls[off + 2];
        const bz = walls[off + 3];
        const cx0 = Math.max(0, Math.min(cols - 1, Math.floor((Math.min(ax, bx) - originX) * invCell)));
        const cx1 = Math.max(0, Math.min(cols - 1, Math.floor((Math.max(ax, bx) - originX) * invCell)));
        const cz0 = Math.max(0, Math.min(rows - 1, Math.floor((Math.min(az, bz) - originZ) * invCell)));
        const cz1 = Math.max(0, Math.min(rows - 1, Math.floor((Math.max(az, bz) - originZ) * invCell)));
        for (let cz = cz0; cz <= cz1; cz += 1) {
            const rowOff = cz * cols;
            for (let cx = cx0; cx <= cx1; cx += 1) {
                const cell = rowOff + cx;
                entries[cursor[cell]++] = i;
            }
        }
    }
    return { cellSizeM, originX, originZ, cols, rows, offsets, entries };
}

function buildCsrTriGrid(meshes, cellSizeM, originX, originZ, cols, rows, { upwardOnly = false } = {}) {
    const cellCount = cols * rows;
    const counts = new Int32Array(cellCount);
    const invCell = 1 / cellSizeM;
    // Pass 1: count triangle-cell overlaps (filtering upward normals when requested).
    const accepted = upwardOnly ? meshes.map(m => new Uint8Array(Math.floor(m.idx.length / 3))) : null;
    for (let m = 0; m < meshes.length; m += 1) {
        const { pos, idx } = meshes[m];
        const mask = accepted ? accepted[m] : null;
        for (let i = 0; i < idx.length; i += 3) {
            const ia = idx[i] * 3;
            const ib = idx[i + 1] * 3;
            const ic = idx[i + 2] * 3;
            if (mask) {
                const abx = pos[ib] - pos[ia];
                const aby = pos[ib + 1] - pos[ia + 1];
                const abz = pos[ib + 2] - pos[ia + 2];
                const acx = pos[ic] - pos[ia];
                const acy = pos[ic + 1] - pos[ia + 1];
                const acz = pos[ic + 2] - pos[ia + 2];
                const nx = aby * acz - abz * acy;
                const ny = abz * acx - abx * acz;
                const nz = abx * acy - aby * acx;
                const len = Math.hypot(nx, ny, nz);
                if (!(len > 1e-6) || ny / len < 0.35) continue;
                mask[i / 3] = 1;
            }
            const minX = Math.min(pos[ia], pos[ib], pos[ic]);
            const maxX = Math.max(pos[ia], pos[ib], pos[ic]);
            const minZ = Math.min(pos[ia + 2], pos[ib + 2], pos[ic + 2]);
            const maxZ = Math.max(pos[ia + 2], pos[ib + 2], pos[ic + 2]);
            const cx0 = Math.max(0, Math.min(cols - 1, Math.floor((minX - originX) * invCell)));
            const cx1 = Math.max(0, Math.min(cols - 1, Math.floor((maxX - originX) * invCell)));
            const cz0 = Math.max(0, Math.min(rows - 1, Math.floor((minZ - originZ) * invCell)));
            const cz1 = Math.max(0, Math.min(rows - 1, Math.floor((maxZ - originZ) * invCell)));
            for (let cz = cz0; cz <= cz1; cz += 1) {
                const rowOff = cz * cols;
                for (let cx = cx0; cx <= cx1; cx += 1) counts[rowOff + cx] += 1;
            }
        }
    }
    const offsets = new Int32Array(cellCount + 1);
    for (let c = 0; c < cellCount; c += 1) offsets[c + 1] = offsets[c] + counts[c];
    const entries = new Int32Array(offsets[cellCount] * 2);
    const cursor = offsets.slice(0, cellCount);
    for (let m = 0; m < meshes.length; m += 1) {
        const { pos, idx } = meshes[m];
        const mask = accepted ? accepted[m] : null;
        for (let i = 0; i < idx.length; i += 3) {
            if (mask && !mask[i / 3]) continue;
            const ia = idx[i] * 3;
            const ib = idx[i + 1] * 3;
            const ic = idx[i + 2] * 3;
            const minX = Math.min(pos[ia], pos[ib], pos[ic]);
            const maxX = Math.max(pos[ia], pos[ib], pos[ic]);
            const minZ = Math.min(pos[ia + 2], pos[ib + 2], pos[ic + 2]);
            const maxZ = Math.max(pos[ia + 2], pos[ib + 2], pos[ic + 2]);
            const cx0 = Math.max(0, Math.min(cols - 1, Math.floor((minX - originX) * invCell)));
            const cx1 = Math.max(0, Math.min(cols - 1, Math.floor((maxX - originX) * invCell)));
            const cz0 = Math.max(0, Math.min(rows - 1, Math.floor((minZ - originZ) * invCell)));
            const cz1 = Math.max(0, Math.min(rows - 1, Math.floor((maxZ - originZ) * invCell)));
            for (let cz = cz0; cz <= cz1; cz += 1) {
                const rowOff = cz * cols;
                for (let cx = cx0; cx <= cx1; cx += 1) {
                    const cell = rowOff + cx;
                    const out = cursor[cell]++ * 2;
                    entries[out] = m;
                    entries[out + 1] = i;
                }
            }
        }
    }
    return { cellSizeM, originX, originZ, cols, rows, offsets, entries };
}

// Worker-safe spatial index builder: packs wall, roof/bridge, and ground triangle
// lookup tables into flat transferable CSR Int32Arrays so the main thread mounts
// tiles and samples ground/roof collision in O(1) with zero lazy hitching.
export function buildBakedTileSpatialIndex(decoded, {
    cellSizeM = 32,
    groundCellSizeM = 6,
} = {}) {
    const walls = decoded?.walls || new Float32Array(0);
    const wallCount = Math.floor(walls.length / 8);
    const supportMeshes = collectSupportMeshes(decoded);
    const groundMeshes = collectGroundMeshes(decoded);

    let minX = 0;
    let maxX = Number(decoded?.spanX) || 0;
    let minZ = 0;
    let maxZ = Number(decoded?.spanZ) || 0;
    if (!(maxX > 0) || !(maxZ > 0)) {
        minX = Infinity; maxX = -Infinity; minZ = Infinity; maxZ = -Infinity;
        for (let i = 0; i < wallCount; i += 1) {
            const off = i * 8;
            if (walls[off] < minX) minX = walls[off];
            if (walls[off] > maxX) maxX = walls[off];
            if (walls[off + 2] < minX) minX = walls[off + 2];
            if (walls[off + 2] > maxX) maxX = walls[off + 2];
            if (walls[off + 1] < minZ) minZ = walls[off + 1];
            if (walls[off + 1] > maxZ) maxZ = walls[off + 1];
            if (walls[off + 3] < minZ) minZ = walls[off + 3];
            if (walls[off + 3] > maxZ) maxZ = walls[off + 3];
        }
        for (const m of supportMeshes) {
            const pos = m.pos;
            for (let i = 0; i < pos.length; i += 3) {
                if (pos[i] < minX) minX = pos[i];
                if (pos[i] > maxX) maxX = pos[i];
                if (pos[i + 2] < minZ) minZ = pos[i + 2];
                if (pos[i + 2] > maxZ) maxZ = pos[i + 2];
            }
        }
        if (!Number.isFinite(minX)) { minX = 0; maxX = cellSizeM; minZ = 0; maxZ = cellSizeM; }
    } else {
        // Pad tile bounds by 16 m so boundary-overlapping structures never clip out of the grid.
        minX = -16;
        minZ = -16;
        maxX += 16;
        maxZ += 16;
    }

    const coarseCols = Math.max(1, Math.ceil((maxX - minX) / cellSizeM));
    const coarseRows = Math.max(1, Math.ceil((maxZ - minZ) / cellSizeM));
    const wallGrid = wallCount > 0
        ? buildCsrWallGrid(walls, wallCount, cellSizeM, minX, minZ, coarseCols, coarseRows)
        : null;
    const roofGrid = supportMeshes.length > 0
        ? buildCsrTriGrid(supportMeshes, cellSizeM, minX, minZ, coarseCols, coarseRows, { upwardOnly: true })
        : null;

    let groundGrid = null;
    if (groundMeshes.length > 0) {
        const gSpanX = Math.max(1, Number(decoded?.spanX) || (maxX - minX));
        const gSpanZ = Math.max(1, Number(decoded?.spanZ) || (maxZ - minZ));
        const gCols = Math.max(1, Math.ceil(gSpanX / groundCellSizeM));
        const gRows = Math.max(1, Math.ceil(gSpanZ / groundCellSizeM));
        groundGrid = buildCsrTriGrid(groundMeshes, groundCellSizeM, 0, 0, gCols, gRows, { upwardOnly: false });
    }

    return { wallCount, wallGrid, roofGrid, groundGrid };
}

// Fast spatial query for building roofs, ground surfaces, and walls inside one decoded baked tile.
// Consumes prebuilt worker CSR grids in O(1) when present, falling back transparently if called
// directly on a raw decoded tile in tests or non-worker contexts.
export function createBakedTileCollision(decoded, offsetX, offsetZ, {
    cellSizeM = 32,
    getCollisionMask = null,
} = {}) {
    const walls = decoded.walls || new Float32Array(0);
    const supportMeshes = collectSupportMeshes(decoded);
    const groundMeshes = collectGroundMeshes(decoded);
    const spatial = decoded.spatialIndex || buildBakedTileSpatialIndex(decoded, { cellSizeM });
    const wallCount = spatial.wallCount ?? Math.floor(walls.length / 8);
    const wallGrid = spatial.wallGrid;
    const roofGrid = spatial.roofGrid;
    const groundGrid = spatial.groundGrid;
    let currentMask = null;
    const setCollisionMask = (mask) => {
        currentMask = mask || null;
    };
    const readMask = () => (typeof getCollisionMask === 'function' ? getCollisionMask() : currentMask);

    function roofYAt(x, z, maxY = Infinity, { bridgeOnly = false } = {}) {
        if (supportMeshes.length === 0 || !roofGrid) return null;
        const lx = x - offsetX;
        const lz = z - offsetZ;
        const cx = Math.floor((lx - roofGrid.originX) / roofGrid.cellSizeM);
        const cz = Math.floor((lz - roofGrid.originZ) / roofGrid.cellSizeM);
        if (cx < 0 || cx >= roofGrid.cols || cz < 0 || cz >= roofGrid.rows) return null;
        const cell = cz * roofGrid.cols + cx;
        const start = roofGrid.offsets[cell] * 2;
        const end = roofGrid.offsets[cell + 1] * 2;
        if (start >= end) return null;
        const mask = readMask();
        const entries = roofGrid.entries;
        let best = -Infinity;
        for (let k = start; k < end; k += 2) {
            const mesh = supportMeshes[entries[k]];
            if (bridgeOnly && !mesh.isBridge) continue;
            const tri = entries[k + 1];
            if (mask) {
                const triIdx = tri / 3;
                if (!mesh.isBridge && mask.disabledBuildingTris?.[triIdx]) continue;
                if (mesh.isBridge && mask.disabledBridgeDeckTris?.[triIdx]) continue;
            }
            const { pos: bPos, idx: bIdx } = mesh;
            const ia = bIdx[tri] * 3;
            const ib = bIdx[tri + 1] * 3;
            const ic = bIdx[tri + 2] * 3;
            const ax = bPos[ia];
            const az = bPos[ia + 2];
            const v0x = bPos[ib] - ax;
            const v0z = bPos[ib + 2] - az;
            const v1x = bPos[ic] - ax;
            const v1z = bPos[ic + 2] - az;
            const denom = v0x * v1z - v1x * v0z;
            if (Math.abs(denom) < 1e-7) continue;
            const v2x = lx - ax;
            const v2z = lz - az;
            const u = (v2x * v1z - v1x * v2z) / denom;
            const v = (v0x * v2z - v2x * v0z) / denom;
            if (u < -1e-4 || v < -1e-4 || u + v > 1.0001) continue;
            const y = bPos[ia + 1] + u * (bPos[ib + 1] - bPos[ia + 1]) + v * (bPos[ic + 1] - bPos[ia + 1]);
            if (y <= maxY && y > best) best = y;
        }
        return best > -Infinity ? best : null;
    }

    function wallsNear(x, z, radiusM, verticalRange = null, tileTag = '') {
        const mask = readMask();
        const extraWalls = mask?.activePortalCapWalls;
        const hasBaseWalls = Boolean(wallGrid && wallCount > 0);
        if (!hasBaseWalls && !extraWalls?.length) return [];
        const minY = verticalRange?.minY ?? -Infinity;
        const maxY = verticalRange?.maxY ?? Infinity;
        const segments = [];
        if (hasBaseWalls) {
            const lx = x - offsetX;
            const lz = z - offsetZ;
            const minCx = Math.max(0, Math.floor((lx - radiusM - wallGrid.originX) / wallGrid.cellSizeM));
            const maxCx = Math.min(wallGrid.cols - 1, Math.floor((lx + radiusM - wallGrid.originX) / wallGrid.cellSizeM));
            const minCz = Math.max(0, Math.floor((lz - radiusM - wallGrid.originZ) / wallGrid.cellSizeM));
            const maxCz = Math.min(wallGrid.rows - 1, Math.floor((lz + radiusM - wallGrid.originZ) / wallGrid.cellSizeM));
            if (minCx <= maxCx && minCz <= maxCz) {
                const seen = new Set();
                const offsets = wallGrid.offsets;
                const entries = wallGrid.entries;
                const disabledWalls = mask?.disabledWalls;
                for (let cz = minCz; cz <= maxCz; cz += 1) {
                    const rowOff = cz * wallGrid.cols;
                    for (let cx = minCx; cx <= maxCx; cx += 1) {
                        const cell = rowOff + cx;
                        const start = offsets[cell];
                        const end = offsets[cell + 1];
                        for (let k = start; k < end; k += 1) {
                            const idx = entries[k];
                            if (disabledWalls?.[idx]) continue;
                            if (seen.has(idx)) continue;
                            seen.add(idx);
                            const off = idx * 8;
                            const baseY = walls[off + 4];
                            const topY = walls[off + 5];
                            if (topY <= minY || baseY >= maxY) continue;
                            const ax = walls[off] + offsetX;
                            const az = walls[off + 1] + offsetZ;
                            const bx = walls[off + 2] + offsetX;
                            const bz = walls[off + 3] + offsetZ;
                            if (Math.max(ax, bx) < x - radiusM || Math.min(ax, bx) > x + radiusM) continue;
                            if (Math.max(az, bz) < z - radiusM || Math.min(az, bz) > z + radiusM) continue;
                            segments.push({
                                ax,
                                az,
                                bx,
                                bz,
                                baseY,
                                topY,
                                normalX: walls[off + 6],
                                normalZ: walls[off + 7],
                            });
                        }
                    }
                }
            }
        }
        if (extraWalls?.length) {
            for (const w of extraWalls) {
                if (w.topY <= minY || w.baseY >= maxY) continue;
                const ax = w.ax + offsetX;
                const az = w.az + offsetZ;
                const bx = w.bx + offsetX;
                const bz = w.bz + offsetZ;
                if (Math.max(ax, bx) < x - radiusM || Math.min(ax, bx) > x + radiusM) continue;
                if (Math.max(az, bz) < z - radiusM || Math.min(az, bz) > z + radiusM) continue;
                segments.push({
                    ax,
                    az,
                    bx,
                    bz,
                    baseY: w.baseY,
                    topY: w.topY,
                    normalX: w.normalX,
                    normalZ: w.normalZ,
                });
            }
        }
        if (segments.length === 0) return [];
        return [{
            objectId: `baked:${tileTag}`,
            source: 'baked-tiles',
            closed: true,
            segments,
        }];
    }

    function groundAt(x, z, maxY = Infinity, preferKind = null) {
        if (!groundGrid || groundMeshes.length === 0) return null;
        const lx = x - offsetX;
        const lz = z - offsetZ;
        if (lx < -0.25 || lx > decoded.spanX + 0.25 || lz < -0.25 || lz > decoded.spanZ + 0.25) return null;
        const cx = Math.max(0, Math.min(groundGrid.cols - 1, Math.floor((lx - groundGrid.originX) / groundGrid.cellSizeM)));
        const cz = Math.max(0, Math.min(groundGrid.rows - 1, Math.floor((lz - groundGrid.originZ) / groundGrid.cellSizeM)));
        const cell = cz * groundGrid.cols + cx;
        const start = groundGrid.offsets[cell] * 2;
        const end = groundGrid.offsets[cell + 1] * 2;
        if (start >= end) return null;
        const mask = readMask();
        const entries = groundGrid.entries;
        let fallback = null;
        for (let k = start; k < end; k += 2) {
            const mesh = groundMeshes[entries[k]];
            if (mesh.portalCapIndex !== undefined && !mask?.enabledPortalCaps?.[mesh.portalCapIndex]) {
                continue;
            }
            const { pos, idx } = mesh;
            const tri = entries[k + 1];
            const ia = idx[tri] * 3;
            const ib = idx[tri + 1] * 3;
            const ic = idx[tri + 2] * 3;
            const ax = pos[ia];
            const az = pos[ia + 2];
            const v0x = pos[ib] - ax;
            const v0z = pos[ib + 2] - az;
            const v1x = pos[ic] - ax;
            const v1z = pos[ic + 2] - az;
            const denom = v0x * v1z - v1x * v0z;
            if (Math.abs(denom) < 1e-7) continue;
            const v2x = lx - ax;
            const v2z = lz - az;
            const u = (v2x * v1z - v1x * v2z) / denom;
            const v = (v0x * v2z - v2x * v0z) / denom;
            if (u < -0.002 || v < -0.002 || u + v > 1.002) continue;
            const y = pos[ia + 1] + u * (pos[ib + 1] - pos[ia + 1]) + v * (pos[ic + 1] - pos[ia + 1]);
            if (y > maxY) continue;
            if (!preferKind || mesh.kind === preferKind) return { y, kind: mesh.kind };
            if (!fallback || y > fallback.y) fallback = { y, kind: mesh.kind };
        }
        return fallback;
    }

    function groundYAt(x, z, maxY = Infinity, preferKind = null) {
        const hit = groundAt(x, z, maxY, preferKind);
        return hit ? hit.y : null;
    }

    return { roofYAt, groundAt, groundYAt, wallsNear, wallCount, setCollisionMask };
}

// Surface albedo colors (sRGB) matching baked-facade-material.js for seamless far-tile ground LOD.
// What people walk on, and yards, are slabs in a town built of stone and asphalt elsewhere.
const FAR_WALKED_COLORS = Object.freeze({
    stone: Object.freeze({ sidewalk: [203, 196, 184], yard: [196, 191, 183] }),
    asphalt: Object.freeze({ sidewalk: [98, 96, 91], yard: [92, 89, 85] }),
});
const FAR_GROUND_SURFACE_COLORS = Object.freeze([
    ['greenery', 76, 107, 42],
    ['sidewalk'],
    ['footpath', 200, 189, 169],
    ['cycleway', 155, 84, 76],
    ['rail', 124, 120, 114],
    ['asphalt', 76, 74, 70],
    ['water', 104, 152, 188],
    ['platform', 190, 185, 176],
]);

function smoothstep(edge0, edge1, x) {
    const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
    return t * t * (3 - 2 * t);
}

// Builds a lightweight far-LOD ground mesh (33x33 heightfield + 4-edge anti-crack skirt,
// ~2,304 tris instead of ~87k) and a matching 256x256 sRGB surface albedo map directly
// from a decoded tile's heightGrid and partitioned ground surfaces. Pure JS (worker-safe).
export function buildFarGroundLod(decoded, {
    targetDivisions = 32,
    mapSize = 256,
    skirtDepthM = 1.4,
    stonePaved = false,
} = {}) {
    const walked = FAR_WALKED_COLORS[stonePaved ? 'stone' : 'asphalt'];
    const gridSize = decoded?.heightGridSize || 0;
    const grid = decoded?.heightGrid;
    const spanX = decoded?.spanX || 0;
    const spanZ = decoded?.spanZ || 0;
    if (gridSize < 5 || !grid || grid.length < gridSize * gridSize || !(spanX > 0) || !(spanZ > 0)) {
        return null;
    }

    const baseY = decoded.baseY || 0;
    const intervals = gridSize - 1;
    const step = Math.max(1, Math.floor(intervals / targetDivisions));
    const cols = [];
    for (let c = 0; c < intervals; c += step) cols.push(c);
    if (cols[cols.length - 1] !== intervals) cols.push(intervals);
    const dim = cols.length;
    const nSeg = dim - 1;

    const gridStepX = spanX / intervals;
    const gridStepZ = spanZ / intervals;
    const hAt = (r, c) => baseY + grid[r * gridSize + c] * 0.01;
    const normalAt = (r, c) => {
        const cL = Math.max(0, c - 1);
        const cR = Math.min(intervals, c + 1);
        const rU = Math.max(0, r - 1);
        const rD = Math.min(intervals, r + 1);
        const dHdx = (hAt(r, cR) - hAt(r, cL)) / Math.max(1e-4, (cR - cL) * gridStepX);
        const dHdz = (hAt(rD, c) - hAt(rU, c)) / Math.max(1e-4, (rD - rU) * gridStepZ);
        const len = Math.hypot(-dHdx, 1, -dHdz) || 1;
        return [-dHdx / len, 1 / len, -dHdz / len];
    };

    const topVerts = dim * dim;
    const skirtVerts = dim * 4;
    const totalVerts = topVerts + skirtVerts;
    const positions = new Float32Array(totalVerts * 3);
    const normals = new Float32Array(totalVerts * 3);
    const uvs = new Float32Array(totalVerts * 2);

    for (let rr = 0; rr < dim; rr += 1) {
        const r = cols[rr];
        const z = r * gridStepZ;
        const v = r / intervals;
        for (let cc = 0; cc < dim; cc += 1) {
            const c = cols[cc];
            const x = c * gridStepX;
            const y = hAt(r, c);
            const [nx, ny, nz] = normalAt(r, c);
            const vi = rr * dim + cc;
            positions[vi * 3] = x;
            positions[vi * 3 + 1] = y;
            positions[vi * 3 + 2] = z;
            normals[vi * 3] = nx;
            normals[vi * 3 + 1] = ny;
            normals[vi * 3 + 2] = nz;
            uvs[vi * 2] = c / intervals;
            uvs[vi * 2 + 1] = v;
        }
    }

    // Add 4-edge downward skirt vertices so hillsides never show cracks against near tiles.
    let nextVert = topVerts;
    const northSkirtStart = nextVert;
    const copySkirtVert = (topIdx) => {
        const dst = nextVert++;
        positions[dst * 3] = positions[topIdx * 3];
        positions[dst * 3 + 1] = positions[topIdx * 3 + 1] - skirtDepthM;
        positions[dst * 3 + 2] = positions[topIdx * 3 + 2];
        normals[dst * 3] = normals[topIdx * 3];
        normals[dst * 3 + 1] = normals[topIdx * 3 + 1];
        normals[dst * 3 + 2] = normals[topIdx * 3 + 2];
        uvs[dst * 2] = uvs[topIdx * 2];
        uvs[dst * 2 + 1] = uvs[topIdx * 2 + 1];
        return dst;
    };
    for (let cc = 0; cc < dim; cc += 1) copySkirtVert(cc);
    const southSkirtStart = nextVert;
    for (let cc = 0; cc < dim; cc += 1) copySkirtVert((dim - 1) * dim + cc);
    const westSkirtStart = nextVert;
    for (let rr = 0; rr < dim; rr += 1) copySkirtVert(rr * dim);
    const eastSkirtStart = nextVert;
    for (let rr = 0; rr < dim; rr += 1) copySkirtVert(rr * dim + (dim - 1));

    // Build sRGB RGBA albedo map: start from terrain slope shading matching terrainMat.
    const colorMap = new Uint8Array(mapSize * mapSize * 4);
    for (let py = 0; py < mapSize; py += 1) {
        const r = Math.min(intervals, Math.round(((py + 0.5) / mapSize) * intervals));
        for (let px = 0; px < mapSize; px += 1) {
            const c = Math.min(intervals, Math.round(((px + 0.5) / mapSize) * intervals));
            const ny = normalAt(r, c)[1];
            const slopeMask = 1 - smoothstep(0.86, 0.96, ny);
            const cliffMask = 1 - smoothstep(0.55, 0.78, ny);
            const natR = 107 + (144 - 107) * cliffMask;
            const natG = 136 + (139 - 136) * cliffMask;
            const natB = 85 + (132 - 85) * cliffMask;
            const out = (py * mapSize + px) * 4;
            colorMap[out] = Math.round(walked.yard[0] + (natR - walked.yard[0]) * slopeMask);
            colorMap[out + 1] = Math.round(walked.yard[1] + (natG - walked.yard[1]) * slopeMask);
            colorMap[out + 2] = Math.round(walked.yard[2] + (natB - walked.yard[2]) * slopeMask);
            colorMap[out + 3] = 255;
        }
    }

    // Rasterize partitioned ground surfaces into the albedo map so distant parks, roads,
    // sidewalks, and rivers read accurately from rooftops and hills. Track water coverage and
    // exact water surface elevation so far-LOD terrain never pokes above live `surfaces.water`.
    const surfaceByKind = new Map();
    for (const s of decoded.surfaces || []) {
        if (s?.positions?.length && s?.indices?.length) surfaceByKind.set(s.kind, s);
    }
    const waterMask = new Uint8Array(mapSize * mapSize);
    const waterYMap = new Float32Array(mapSize * mapSize);
    waterYMap.fill(NaN);
    const sx = mapSize / spanX;
    const sz = mapSize / spanZ;
    const maxPix = mapSize - 1;

    for (const [kind, ...own] of FAR_GROUND_SURFACE_COLORS) {
        const [cr, cg, cb] = walked[kind] || own;
        const surf = surfaceByKind.get(kind);
        if (!surf) continue;
        const isWater = kind === 'water';
        const pos = surf.positions;
        const idx = surf.indices;
        for (let i = 0; i < idx.length; i += 3) {
            const ia = idx[i] * 3;
            const ib = idx[i + 1] * 3;
            const ic = idx[i + 2] * 3;
            const triY = isWater ? (pos[ia + 1] + pos[ib + 1] + pos[ic + 1]) / 3 : 0;
            const ax = pos[ia] * sx;
            const az = pos[ia + 2] * sz;
            let bx = pos[ib] * sx;
            let bz = pos[ib + 2] * sz;
            let cx = pos[ic] * sx;
            let cz = pos[ic + 2] * sz;

            let area = (bx - ax) * (cz - az) - (bz - az) * (cx - ax);
            if (Math.abs(area) < 1e-4) {
                const mx = Math.floor((ax + bx + cx) / 3);
                const mz = Math.floor((az + bz + cz) / 3);
                if (mx >= 0 && mx <= maxPix && mz >= 0 && mz <= maxPix) {
                    const pIdx = mz * mapSize + mx;
                    const out = pIdx * 4;
                    colorMap[out] = cr;
                    colorMap[out + 1] = cg;
                    colorMap[out + 2] = cb;
                    if (isWater) {
                        waterMask[pIdx] = 1;
                        waterYMap[pIdx] = Number.isFinite(waterYMap[pIdx]) ? Math.min(waterYMap[pIdx], triY) : triY;
                    }
                }
                continue;
            }
            if (area < 0) {
                const tx = bx; bx = cx; cx = tx;
                const tz = bz; bz = cz; cz = tz;
                area = -area;
            }
            const minX = Math.max(0, Math.floor(Math.min(ax, bx, cx)));
            const maxX = Math.min(maxPix, Math.floor(Math.max(ax, bx, cx)));
            const minZ = Math.max(0, Math.floor(Math.min(az, bz, cz)));
            const maxZ = Math.min(maxPix, Math.floor(Math.max(az, bz, cz)));
            if (minX > maxX || minZ > maxZ) continue;

            let hitAny = false;
            const e0x = bx - ax; const e0z = bz - az;
            const e1x = cx - bx; const e1z = cz - bz;
            const e2x = ax - cx; const e2z = az - cz;
            for (let pz = minZ; pz <= maxZ; pz += 1) {
                const sampleZ = pz + 0.5;
                const rowOff = pz * mapSize;
                for (let px = minX; px <= maxX; px += 1) {
                    const sampleX = px + 0.5;
                    const w0 = e0x * (sampleZ - az) - e0z * (sampleX - ax);
                    if (w0 < -0.001) continue;
                    const w1 = e1x * (sampleZ - bz) - e1z * (sampleX - bx);
                    if (w1 < -0.001) continue;
                    const w2 = e2x * (sampleZ - cz) - e2z * (sampleX - cx);
                    if (w2 < -0.001) continue;
                    const pIdx = rowOff + px;
                    const out = pIdx * 4;
                    colorMap[out] = cr;
                    colorMap[out + 1] = cg;
                    colorMap[out + 2] = cb;
                    if (isWater) {
                        waterMask[pIdx] = 1;
                        waterYMap[pIdx] = Number.isFinite(waterYMap[pIdx]) ? Math.min(waterYMap[pIdx], triY) : triY;
                    }
                    hitAny = true;
                }
            }
            if (!hitAny) {
                const mx = Math.floor((ax + bx + cx) / 3);
                const mz = Math.floor((az + bz + cz) / 3);
                if (mx >= 0 && mx <= maxPix && mz >= 0 && mz <= maxPix) {
                    const pIdx = mz * mapSize + mx;
                    const out = pIdx * 4;
                    colorMap[out] = cr;
                    colorMap[out + 1] = cg;
                    colorMap[out + 2] = cb;
                    if (isWater) {
                        waterMask[pIdx] = 1;
                        waterYMap[pIdx] = Number.isFinite(waterYMap[pIdx]) ? Math.min(waterYMap[pIdx], triY) : triY;
                    }
                }
            }
        }
    }

    // Clamp far-LOD terrain vertices lying inside water cells strictly below the actual
    // water elevation (even if coastal heightGrid has positive NoData/pier bias) and omit
    // wholly-submerged quads so the seamless animated `surfaces.water` mesh always wins.
    const vertInWater = new Uint8Array(dim * dim);
    if (surfaceByKind.has('water')) {
        for (let rr = 0; rr < dim; rr += 1) {
            const py = Math.max(0, Math.min(maxPix, Math.round((cols[rr] / intervals) * maxPix)));
            for (let cc = 0; cc < dim; cc += 1) {
                const px = Math.max(0, Math.min(maxPix, Math.round((cols[cc] / intervals) * maxPix)));
                const pIdx = py * mapSize + px;
                if (!waterMask[pIdx]) continue;
                const vi = rr * dim + cc;
                vertInWater[vi] = 1;
                const wy = waterYMap[pIdx];
                const targetY = Number.isFinite(wy)
                    ? Math.min(positions[vi * 3 + 1] - 1.8, wy - 1.8)
                    : positions[vi * 3 + 1] - 1.8;
                positions[vi * 3 + 1] = targetY;
                if (rr === 0) positions[(northSkirtStart + cc) * 3 + 1] = targetY - skirtDepthM;
                if (rr === dim - 1) positions[(southSkirtStart + cc) * 3 + 1] = targetY - skirtDepthM;
                if (cc === 0) positions[(westSkirtStart + rr) * 3 + 1] = targetY - skirtDepthM;
                if (cc === dim - 1) positions[(eastSkirtStart + rr) * 3 + 1] = targetY - skirtDepthM;
            }
        }
    }

    const indexList = [];
    for (let rr = 0; rr < nSeg; rr += 1) {
        const row0 = rr * dim;
        const row1 = row0 + dim;
        for (let cc = 0; cc < nSeg; cc += 1) {
            const i00 = row0 + cc;
            const i10 = i00 + 1;
            const i01 = row1 + cc;
            const i11 = i01 + 1;
            if (vertInWater[i00] && vertInWater[i10] && vertInWater[i01] && vertInWater[i11]) continue;
            // Right-handed +Y upward normals in XZ (+X east, +Z south)
            indexList.push(i00, i01, i10, i10, i01, i11);
        }
    }
    // North edge skirt (outward -Z)
    for (let cc = 0; cc < nSeg; cc += 1) {
        const i0 = cc;
        const i1 = cc + 1;
        if (vertInWater[i0] && vertInWater[i1]) continue;
        const s0 = northSkirtStart + cc;
        const s1 = northSkirtStart + cc + 1;
        indexList.push(i0, i1, s0, i1, s1, s0);
    }
    // South edge skirt (outward +Z)
    for (let cc = 0; cc < nSeg; cc += 1) {
        const i0 = (dim - 1) * dim + cc;
        const i1 = i0 + 1;
        if (vertInWater[i0] && vertInWater[i1]) continue;
        const s0 = southSkirtStart + cc;
        const s1 = southSkirtStart + cc + 1;
        indexList.push(i0, s0, i1, i1, s0, s1);
    }
    // West edge skirt (outward -X)
    for (let rr = 0; rr < nSeg; rr += 1) {
        const i0 = rr * dim;
        const i1 = (rr + 1) * dim;
        if (vertInWater[i0] && vertInWater[i1]) continue;
        const s0 = westSkirtStart + rr;
        const s1 = westSkirtStart + rr + 1;
        indexList.push(i0, s0, i1, i1, s0, s1);
    }
    // East edge skirt (outward +X)
    for (let rr = 0; rr < nSeg; rr += 1) {
        const i0 = rr * dim + (dim - 1);
        const i1 = (rr + 1) * dim + (dim - 1);
        if (vertInWater[i0] && vertInWater[i1]) continue;
        const s0 = eastSkirtStart + rr;
        const s1 = eastSkirtStart + rr + 1;
        indexList.push(i0, i1, s0, i1, s1, s0);
    }

    const indices = Uint16Array.from(indexList);
    return {
        positions,
        normals,
        uvs,
        indices,
        colorMap,
        mapSize,
        triangles: indexList.length / 3,
    };
}

// Dark-themed minimap surface palette matching ui/minimap.js.
const MINIMAP_SURFACE_COLORS = Object.freeze([
    ['greenery', 29, 59, 43],
    ['sidewalk', 51, 61, 75],
    ['footpath', 58, 69, 84],
    ['water', 20, 60, 92],
    ['asphalt', 104, 119, 138],
    ['bridgeDeck', 120, 136, 156],
    ['rail', 88, 152, 216],
]);

// Worker-safe 128x128 dark-themed RGBA minimap bitmap rasterizer so the main
// thread blits tiles via putImageData in <0.1 ms instead of rasterizing 100k+
// triangles synchronously via Canvas2D.
export function buildTileMinimapPixels(decoded, { mapSize = 128 } = {}) {
    const spanX = Math.max(1, Number(decoded?.spanX) || 400);
    const spanZ = Math.max(1, Number(decoded?.spanZ) || 400);
    const pixels = new Uint8ClampedArray(mapSize * mapSize * 4);
    for (let i = 0; i < pixels.length; i += 4) {
        pixels[i] = 35;
        pixels[i + 1] = 42;
        pixels[i + 2] = 52;
        pixels[i + 3] = 255;
    }
    const sx = mapSize / spanX;
    const sz = mapSize / spanZ;
    const maxPix = mapSize - 1;

    const rasterizeMesh = (pos, idx, cr, cg, cb, norms = null) => {
        if (!pos?.length || !idx?.length) return;
        for (let i = 0; i < idx.length; i += 3) {
            const ia = idx[i] * 3;
            if (norms && norms[ia + 1] < 0.45) continue;
            const ib = idx[i + 1] * 3;
            const ic = idx[i + 2] * 3;
            const ax = pos[ia] * sx;
            const az = pos[ia + 2] * sz;
            let bx = pos[ib] * sx;
            let bz = pos[ib + 2] * sz;
            let cx = pos[ic] * sx;
            let cz = pos[ic + 2] * sz;
            let area = (bx - ax) * (cz - az) - (bz - az) * (cx - ax);
            if (Math.abs(area) < 1e-4) {
                const mx = Math.floor((ax + bx + cx) / 3);
                const mz = Math.floor((az + bz + cz) / 3);
                if (mx >= 0 && mx <= maxPix && mz >= 0 && mz <= maxPix) {
                    const out = (mz * mapSize + mx) * 4;
                    pixels[out] = cr; pixels[out + 1] = cg; pixels[out + 2] = cb;
                }
                continue;
            }
            if (area < 0) {
                const tx = bx; bx = cx; cx = tx;
                const tz = bz; bz = cz; cz = tz;
            }
            const minX = Math.max(0, Math.floor(Math.min(ax, bx, cx)));
            const maxX = Math.min(maxPix, Math.floor(Math.max(ax, bx, cx)));
            const minZ = Math.max(0, Math.floor(Math.min(az, bz, cz)));
            const maxZ = Math.min(maxPix, Math.floor(Math.max(az, bz, cz)));
            if (minX > maxX || minZ > maxZ) continue;
            let hitAny = false;
            const e0x = bx - ax; const e0z = bz - az;
            const e1x = cx - bx; const e1z = cz - bz;
            const e2x = ax - cx; const e2z = az - cz;
            for (let pz = minZ; pz <= maxZ; pz += 1) {
                const sampleZ = pz + 0.5;
                const rowOff = pz * mapSize;
                for (let px = minX; px <= maxX; px += 1) {
                    const sampleX = px + 0.5;
                    if (e0x * (sampleZ - az) - e0z * (sampleX - ax) < -0.001) continue;
                    if (e1x * (sampleZ - bz) - e1z * (sampleX - bx) < -0.001) continue;
                    if (e2x * (sampleZ - cz) - e2z * (sampleX - cx) < -0.001) continue;
                    const out = (rowOff + px) * 4;
                    pixels[out] = cr; pixels[out + 1] = cg; pixels[out + 2] = cb;
                    hitAny = true;
                }
            }
            if (!hitAny) {
                const mx = Math.floor((ax + bx + cx) / 3);
                const mz = Math.floor((az + bz + cz) / 3);
                if (mx >= 0 && mx <= maxPix && mz >= 0 && mz <= maxPix) {
                    const out = (mz * mapSize + mx) * 4;
                    pixels[out] = cr; pixels[out + 1] = cg; pixels[out + 2] = cb;
                }
            }
        }
    };

    const byKind = new Map();
    for (const s of decoded?.surfaces || []) {
        if (s?.positions?.length && s?.indices?.length) byKind.set(s.kind, s);
    }
    for (const [kind, cr, cg, cb] of MINIMAP_SURFACE_COLORS) {
        const surf = byKind.get(kind);
        if (surf) rasterizeMesh(surf.positions, surf.indices, cr, cg, cb);
    }
    const b = decoded?.buildings;
    if (b?.positions?.length && b?.normals?.length && b?.indices?.length) {
        rasterizeMesh(b.positions, b.indices, 60, 71, 87, b.normals);
    }
    const sh = decoded?.shells;
    if (sh?.positions?.length && sh?.normals?.length && sh?.indices?.length) {
        rasterizeMesh(sh.positions, sh.indices, 60, 71, 87, sh.normals);
    }
    return { size: mapSize, pixels };
}

// Pure session policy deciding when Station3D activates the baked S3T1 city
// engine versus specialized classic modes (?photo Google 3D Tiles, authored
// Sloboda campaign packs, and legacy underground-only sessions). User-drawn
// Prijevoz transit projects (customTrackCorridors) and applied designs
// (?proposals=, ?plan=) are drawn over the baked city tiles.
// Note: ?elevation=1 is Sloboda's default terrain flag and baked S3T1 tiles
// already carry full LiDAR/DTM elevation, so elevationMode stays on bakedCity.
export function shouldUseBakedCitySession({
    bakedTilesConfig = null,
    isPhotoWorld = false,
    isUndergroundSession = false,
    campaignWorldPack = null,
} = {}) {
    if (!bakedTilesConfig) return false;
    if (isPhotoWorld) return false;
    if (isUndergroundSession) return false;
    if (campaignWorldPack) return false;
    return true;
}

const BAKED_EXISTING_TRACK_SOURCES = new Set(['osm', 'reference-project']);
const BAKED_PROJECT_TRACK_SOURCES = new Set([
    'user',
    'user-line',
    'proposal',
    'cb-proposal',
    'transit-project',
]);

function isBakedProjectOverlayTrack(feature) {
    const props = feature?.properties;
    if (!props) return false;
    if (BAKED_PROJECT_TRACK_SOURCES.has(props.source)) return true;
    return props.proposalId != null;
}

function normalizeBakedProjectOverlayTrack(feature) {
    const props = feature?.properties || {};
    if (props.elevationDatum === 'asl'
        || props.elevationMode === 'absolute'
        || props.elevationMode === 'ground-relative') {
        return feature;
    }
    return {
        ...feature,
        properties: { ...props, elevationMode: 'ground-relative' },
    };
}

// Existing OSM trams and HŽ reference rails are already baked into S3T1 tiles.
// Keep only dynamic user/project/proposal tracks as live overlays (including
// Prijevoz cab tracks with source:'user-line', walk tracks with source:'user',
// and proposal tracks), falling back to customTrackCorridors when callers pass
// custom corridors without a recognized source tag or cloned separately by
// smoothing. Any relative-level sketch without an explicit elevation mode is
// promoted to ground-relative so it seats on real EVRF2000 baked ground.
export function filterBakedProjectOverlayTracks(otherTracks, customTrackCorridors) {
    const rawOther = Array.isArray(otherTracks) ? otherTracks : [];
    const rawCustom = Array.isArray(customTrackCorridors) ? customTrackCorridors : [];
    const matched = rawOther.filter(isBakedProjectOverlayTrack);
    const selected = matched.length > 0
        ? matched
        : rawCustom.filter(feature => !BAKED_EXISTING_TRACK_SOURCES.has(feature?.properties?.source));
    return selected.map(normalizeBakedProjectOverlayTrack);
}
