// Reference provider for static baking or an HTTP adapter. The caller owns
// persistence and must publish the immutable packets before the tile manifest.
import { createHash } from 'node:crypto';
import {
    HEADER, MAGIC, MAX_PART_BYTES, MAX_BATCH_BYTES, MAX_BATCH_COUNT, validPartId,
} from '../../website/station-3d/core/indexed-building-mesh.js';

function packetFor(geometry) {
    const polygons = geometry?.coordinates;
    if (geometry?.type !== 'MultiPolygon' || !Array.isArray(polygons) || !polygons.length
        || polygons.length * 6 > MAX_PART_BYTES || Object.keys(geometry).length !== 2) return null;
    const ids = new Map(), vertices = [], indices = [];
    for (const polygon of polygons) {
        const ring = polygon?.[0];
        if (!Array.isArray(polygon) || polygon.length !== 1 || !Array.isArray(ring)
            || ring.length !== 4 || !Array.isArray(ring[3]) || ring[3].length !== 3) return null;
        for (let i = 0; i < 3; i++) {
            const point = ring[i];
            if (!Array.isArray(point) || point.length !== 3 || !point.every(Number.isFinite)
                || Math.abs(point[0]) > 180 || Math.abs(point[1]) > 90) return null;
            if (i === 0 && point.some((v, j) => v !== ring[3][j])) return null;
            const key = point.join(',');
            if (!ids.has(key)) {
                ids.set(key, ids.size);
                vertices.push(...point);
            }
            indices.push(ids.get(key));
        }
    }
    const width = ids.size <= 65536 ? 2 : 4;
    const size = HEADER + vertices.length * 8 + indices.length * width;
    if (size > MAX_PART_BYTES) return null;
    const packet = Buffer.alloc(size);
    packet.writeUInt32LE(MAGIC);
    packet.writeUInt32LE(ids.size, 4);
    packet.writeUInt32LE(indices.length, 8);
    let offset = HEADER;
    for (const value of vertices) offset = packet.writeDoubleLE(value, offset);
    for (const index of indices) offset = packet.writeUIntLE(index, offset, width);
    return packet;
}

export async function indexBuildingTile(collection, putPart) {
    if (collection?.type !== 'FeatureCollection' || !Array.isArray(collection.features)
        || collection.error || collection.metadata?.truncated) throw new Error('Incomplete building tile');
    const features = [];
    for (const feature of collection.features) {
        const packet = feature.properties?.material && packetFor(feature.geometry);
        if (!packet) {
            features.push(feature);
            continue;
        }
        const id = createHash('sha256').update(packet).digest('hex');
        await putPart(id, packet);
        features.push({ ...feature, geometry: { type: 'IndexedMesh', id, bytes: packet.length } });
    }
    return { ...collection, meshFormat: 'indexed-v1', features };
}

// Validate before consulting storage. A missing part must fail the entire
// request, never move the byte offsets of later models in the response.
export async function readBuildingBatch(ids, getPart) {
    if (!Array.isArray(ids) || !ids.length || ids.length > MAX_BATCH_COUNT
        || !ids.every(validPartId) || new Set(ids).size !== ids.length) {
        throw new Error('Invalid building part IDs');
    }
    let size = 0;
    const parts = [];
    for (const id of ids) {
        const packet = await getPart(id);
        if (!(packet instanceof Uint8Array) || packet.length <= HEADER || packet.length > MAX_PART_BYTES
            || size + packet.length > (ids.length === 1 ? MAX_PART_BYTES : MAX_BATCH_BYTES)) {
            throw new Error('Missing or oversized building part');
        }
        parts.push(packet);
        size += packet.length;
    }
    return Buffer.concat(parts, size);
}
