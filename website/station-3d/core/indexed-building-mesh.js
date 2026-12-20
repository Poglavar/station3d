// The packet is independent of the tile, anchor, feature ID and material.
// Coordinates stay in survey precision until the renderer writes its buffers.
import { DEG_TO_RAD, EARTH_RADIUS_M } from './math.js';

export const MAGIC = 0x314d4253; // "SBM1", little endian
export const HEADER = 16;
export const MAX_PART_BYTES = 16 * 1024 * 1024;
export const MAX_BATCH_COUNT = 32;
export const MAX_BATCH_BYTES = 8 * 1024 * 1024;
export const validPartId = id => typeof id === 'string' && /^[a-f0-9]{64}$/.test(id);

export function* meshBatches(refs) {
    let batch = [], size = 0;
    for (const ref of refs) {
        if (!validPartId(ref.id) || !Number.isInteger(ref.bytes)
            || ref.bytes <= HEADER || ref.bytes > MAX_PART_BYTES) {
            throw new Error('Invalid building part reference');
        }
        if (batch.length && (batch.length === MAX_BATCH_COUNT || size + ref.bytes > MAX_BATCH_BYTES)) {
            yield batch;
            batch = [];
            size = 0;
        }
        batch.push(ref);
        size += ref.bytes;
    }
    if (batch.length) yield batch;
}

function readMesh(buffer, anchorLat, anchorLon, projection) {
    const header = new DataView(buffer);
    const count = header.getUint32(4, true);
    const corners = header.getUint32(8, true);
    const Indices = count <= 65536 ? Uint16Array : Uint32Array;
    const start = HEADER + count * 24;
    if (header.getUint32(0, true) !== MAGIC || header.getUint32(12, true) !== 0
        || !count || !corners || corners % 3 || start + corners * Indices.BYTES_PER_ELEMENT !== buffer.byteLength
        || new Uint8Array(new Uint16Array([1]).buffer)[0] !== 1) {
        throw new Error('Invalid indexed building packet');
    }
    const vertices = new Float64Array(buffer, HEADER, count * 3);
    const indices = new Indices(buffer, start, corners);
    // The persistent worker verified this exact source and its previously
    // decoded projection. Retain the immutable triangle order at every origin.
    if (projection?.length === vertices.length + 10) {
        const [west, south, east, north] = projection.subarray(6, 10);
        return { vertices, indices, local: projection.subarray(10), anchorLat, anchorLon,
            bounds: [[west, south], [east, north]] };
    }
    const local = new Float64Array(vertices.length);
    const scaleLat = DEG_TO_RAD * EARTH_RADIUS_M;
    const scaleLon = scaleLat * Math.cos(anchorLat * DEG_TO_RAD);
    let west = Infinity, east = -Infinity, south = Infinity, north = -Infinity;
    for (let i = 0; i < vertices.length; i += 3) {
        const lon = vertices[i], lat = vertices[i + 1], height = vertices[i + 2];
        if (!(Math.abs(lon) <= 180 && Math.abs(lat) <= 90 && Number.isFinite(height))) {
            throw new Error('Invalid building vertex');
        }
        local[i] = (lon - anchorLon) * scaleLon;
        local[i + 1] = height;
        local[i + 2] = -(lat - anchorLat) * scaleLat;
        west = Math.min(west, lon);
        east = Math.max(east, lon);
        south = Math.min(south, lat);
        north = Math.max(north, lat);
    }
    for (const index of indices) {
        if (index >= count) throw new Error('Invalid building index');
    }
    return { vertices, indices, local, anchorLat, anchorLon, bounds: [[west, south], [east, north]] };
}

// A faulty response never publishes a partial batch. Slice so a small
// surviving model cannot pin the rest of a multi-megabyte response.
export async function decodeMeshBatch(buffer, refs, anchorLat, anchorLon, projection = null) {
    if (buffer.byteLength !== refs.reduce((n, ref) => n + ref.bytes, 0)) {
        throw new Error('Invalid building batch length');
    }
    let offset = 0;
    return Promise.all(refs.map(async ({ id, bytes }) => {
        const packet = refs.length === 1 ? buffer : buffer.slice(offset, offset + bytes);
        offset += bytes;
        const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', packet));
        if (hash.some((byte, i) => byte !== parseInt(id.slice(i * 2, i * 2 + 2), 16))) {
            throw new Error('Building part digest mismatch');
        }
        return readMesh(packet, anchorLat, anchorLon, refs.length === 1 ? projection : null);
    }));
}

const parts = new WeakMap();
export const indexedMesh = geometry => parts.get(geometry);

export function meshPolygon({ vertices, indices }, face) {
    const ring = [];
    for (let i = face * 3; i < face * 3 + 3; i++) {
        const j = indices[i] * 3;
        ring.push([vertices[j], vertices[j + 1], vertices[j + 2]]);
    }
    ring.push([...ring[0]]);
    return [ring];
}

export function meshGeometry(part) {
    // Consumers such as a proposal cutting a solid still need exact geographic
    // rings. Keep that uncommon path lazy and out of the resident tile cache.
    const geometry = {
        type: 'MultiPolygon',
        get coordinates() {
            return Array.from({ length: part.indices.length / 3 }, (_, i) => meshPolygon(part, i));
        },
    };
    parts.set(geometry, part);
    return geometry;
}

export function* meshPositionSteps(geometry, zMin, anchorLat, anchorLon) {
    const part = indexedMesh(geometry);
    if (!part || part.anchorLat !== anchorLat || part.anchorLon !== anchorLon) return null;
    const { indices, local } = part;
    const result = new Float64Array(indices.length * 3);
    for (let i = 0; i < indices.length; i++) {
        if (i && i % (3 * 512) === 0) yield 'landmark-project';
        const j = indices[i] * 3;
        result[i * 3] = local[j];
        result[i * 3 + 1] = local[j + 1] - zMin;
        result[i * 3 + 2] = local[j + 2];
    }
    return result;
}

export function meshPositions(...args) {
    const steps = meshPositionSteps(...args);
    let step;
    do { step = steps.next(); } while (!step.done);
    return step.value;
}
