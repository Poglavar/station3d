// Splits unindexed triangle buffers into bounded upload ranges without cutting
// a triangle. Renderers can use the same ranges for position and UV attributes.

export function trianglePositionChunkRanges(
    positionValueCount,
    { maxVertices = 24_000 } = {},
) {
    const completePositionValues = Math.floor(
        Math.max(0, Number(positionValueCount) || 0) / 9,
    ) * 9;
    if (completePositionValues === 0) return [];
    const requestedVertices = Math.max(3, Math.floor(Number(maxVertices) || 24_000));
    const maxPositionValues = Math.max(9, Math.floor(requestedVertices / 3) * 9);
    const ranges = [];
    for (let start = 0; start < completePositionValues; start += maxPositionValues) {
        ranges.push({
            positionStart: start,
            positionEnd: Math.min(completePositionValues, start + maxPositionValues),
            uvStart: start / 3 * 2,
            uvEnd: Math.min(completePositionValues, start + maxPositionValues) / 3 * 2,
        });
    }
    return ranges;
}

// Detached, unindexed Float32 triangles have one flat normal per face. Keep
// the intermediate single-precision rounding of BufferGeometry, including
// degenerate triangles. Accumulate bounds while these coordinates are hot.
export function* flatTriangleChunkSteps(positions) {
    if (!ArrayBuffer.isView(positions) || Object.prototype.toString.call(positions) !== '[object Float32Array]'
        || !positions.length || positions.length % 9) {
        throw new TypeError('Expected complete Float32 triangles');
    }
    const normals = new Float32Array(positions.length);
    let minX = Infinity, minY = Infinity, minZ = Infinity;
    let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    for (let i = 0; i < positions.length; i += 9) {
        if (i % (384 * 9) === 0) yield { phase: 'mesh-normals' };
        const ax = positions[i], ay = positions[i + 1], az = positions[i + 2];
        const bx = positions[i + 3], by = positions[i + 4], bz = positions[i + 5];
        const cx = positions[i + 6], cy = positions[i + 7], cz = positions[i + 8];
        minX = Math.min(minX, ax, bx, cx); maxX = Math.max(maxX, ax, bx, cx);
        minY = Math.min(minY, ay, by, cy); maxY = Math.max(maxY, ay, by, cy);
        minZ = Math.min(minZ, az, bz, cz); maxZ = Math.max(maxZ, az, bz, cz);
        const nx = Math.fround((cy - by) * (az - bz) - (cz - bz) * (ay - by));
        const ny = Math.fround((cz - bz) * (ax - bx) - (cx - bx) * (az - bz));
        const nz = Math.fround((cx - bx) * (ay - by) - (cy - by) * (ax - bx));
        const scale = 1 / (Math.sqrt(nx * nx + ny * ny + nz * nz) || 1);
        normals[i] = normals[i + 3] = normals[i + 6] = nx * scale;
        normals[i + 1] = normals[i + 4] = normals[i + 7] = ny * scale;
        normals[i + 2] = normals[i + 5] = normals[i + 8] = nz * scale;
    }
    const x = (minX + maxX) * .5, y = (minY + maxY) * .5, z = (minZ + maxZ) * .5;
    let radiusSq = 0;
    for (let i = 0; i < positions.length; i += 3) {
        if (i % (384 * 9) === 0) yield { phase: 'mesh-bounds' };
        const dx = x - positions[i], dy = y - positions[i + 1], dz = z - positions[i + 2];
        radiusSq = Math.max(radiusSq, dx * dx + dy * dy + dz * dz);
    }
    return { normals, x, y, z, radius: Math.sqrt(radiusSq) };
}
