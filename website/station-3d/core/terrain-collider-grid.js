// Compile the evidenced terrain lattice without holding an entire moving
// physics bubble in one queue item. The caller owns the captured read/query.
import { triangleInsideTerrainCutout } from './formation-terrain-cutout-query.js';

const nowMs = () => performance.now();
const SLICE_MS = 0.5;

// A streamed miss is temporary; a bounded, fully published terrain can end
// inside the physics bubble. Never invent triangles across that boundary.
export function* sampleTerrainColliderGridSteps({ columns, rows, startX, startZ, step, sample, bounded = false,
    now = nowMs, isCurrent = () => true }) {
    const heights = new Float64Array((columns + 1) * (rows + 1));
    let index = 0;
    let known = 0;
    if (!isCurrent()) return null;
    let deadline = now() + SLICE_MS;
    for (let row = 0; row <= rows; row++) {
        for (let column = 0; column <= columns; column++) {
            const y = sample(startX + column * step, startZ + row * step);
            if (!Number.isFinite(y) && !bounded) return null;
            heights[index++] = Number.isFinite(y) ? y : NaN;
            if (Number.isFinite(y)) known++;
            // Check every sample: a count-only batch is not a time budget.
            if (now() >= deadline) {
                yield { phase: 'ground-terrain-sample' };
                if (!isCurrent()) return null;
                deadline = now() + SLICE_MS;
            }
        }
    }
    return known && isCurrent() ? heights : null;
}

export function sampleTerrainColliderGrid(options) {
    const steps = sampleTerrainColliderGridSteps(options);
    let next;
    do { next = steps.next(); } while (!next.done);
    return next.value;
}

export function terrainColliderTriangleHasEvidence(heights, a, b, c) {
    return Number.isFinite(heights[a]) && Number.isFinite(heights[b]) && Number.isFinite(heights[c]);
}

// The same b-c diagonal as the displayed terrain. Sampling raw DTM here would
// invent a different surface, even if all four corner heights happened to agree.
export function* buildTerrainColliderMeshSteps({ columns, rows, startX, startZ, step, heights,
    cutoutQuery, originX = 0, originZ = 0, now = nowMs, isCurrent = () => true }) {
    if (!heights || !isCurrent()) return null;
    const sideX = columns + 1, sideZ = rows + 1;
    const vertices = new Float32Array(sideX * sideZ * 3);
    const indices = new Uint32Array(columns * rows * 6);
    let deadline = now() + SLICE_MS, offset = 0, heightIndex = 0;
    for (let row = 0; row < sideZ; row++) for (let column = 0; column < sideX; column++) {
        vertices[offset++] = startX + column * step - originX;
        const height = heights[heightIndex++];
        // Missing vertices are never referenced by an active triangle.
        vertices[offset++] = Number.isFinite(height) ? height : 0;
        vertices[offset++] = startZ + row * step - originZ;
        if (now() >= deadline) {
            yield { phase: 'ground-terrain-vertices' };
            if (!isCurrent()) return null;
            deadline = now() + SLICE_MS;
        }
    }
    offset = 0;
    for (let row = 0; row < rows; row++) for (let column = 0; column < columns; column++) {
        const a = row * sideX + column, b = a + 1, c = a + sideX, d = c + 1;
        const minX = startX + column * step, minZ = startZ + row * step;
        const topLeft = { x: minX, z: minZ }, topRight = { x: minX + step, z: minZ };
        const bottomLeft = { x: minX, z: minZ + step }, bottomRight = { x: minX + step, z: minZ + step };
        if (terrainColliderTriangleHasEvidence(heights, a, c, b)
            && !triangleInsideTerrainCutout(cutoutQuery, topLeft, bottomLeft, topRight)) {
            indices[offset++] = a; indices[offset++] = c; indices[offset++] = b;
        }
        if (terrainColliderTriangleHasEvidence(heights, b, c, d)
            && !triangleInsideTerrainCutout(cutoutQuery, topRight, bottomLeft, bottomRight)) {
            indices[offset++] = b; indices[offset++] = c; indices[offset++] = d;
        }
        if (now() >= deadline) {
            yield { phase: 'ground-terrain-triangles' };
            if (!isCurrent()) return null;
            deadline = now() + SLICE_MS;
        }
    }
    if (!offset || !isCurrent()) return null;
    // A view avoids copying the whole index buffer in the final queue item.
    return { vertices, indices: offset === indices.length ? indices : indices.subarray(0, offset) };
}

// Builds chunked Rapier trimeshes directly from exact triangulated non-road ground
// surfaces (e.g. baked-city S3T1 ground partitions) clipped to the physics bubble,
// replacing coarse 8 m heightfield resampling that bridges ramps across underpasses
// and sunken roads.
export function* buildExactTerrainPartsSupportSteps({
    parts = [],
    bounds,
    centerX = 0,
    centerZ = 0,
    originX = 0,
    originZ = 0,
    limits = {},
    now = nowMs,
    isCurrent = () => true,
} = {}) {
    if (!bounds || !isCurrent()) return null;
    const minX = bounds.minX;
    const maxX = bounds.maxX;
    const minZ = bounds.minZ;
    const maxZ = bounds.maxZ;
    if (![minX, maxX, minZ, maxZ, centerX, centerZ, originX, originZ].every(Number.isFinite)
        || minX >= maxX || minZ >= maxZ) {
        return null;
    }
    const maxTrianglesPerMesh = Math.max(1, Math.trunc(limits.maxTrianglesPerMesh || 4096));
    const maxTriangles = Math.max(maxTrianglesPerMesh, Math.trunc(limits.maxTriangles || 262144));
    const maxMeshes = Math.max(1, Math.trunc(limits.maxMeshes || Math.ceil(maxTriangles / maxTrianglesPerMesh)));
    const batchX = (minX + maxX) * 0.5;
    const batchZ = (minZ + maxZ) * 0.5;
    const translation = Object.freeze({ x: batchX - originX, y: 0, z: batchZ - originZ });

    const meshes = [];
    let vertices = null;
    let indices = null;
    let vertexCount = 0;
    let indexCount = 0;
    let totalTriangles = 0;
    let remap = null;
    let deadline = now() + SLICE_MS;

    const finishChunk = () => {
        if (!indexCount) return;
        meshes.push({
            vertices: vertices.subarray(0, vertexCount * 3),
            indices: indices.subarray(0, indexCount),
            translation,
        });
        vertices = null;
        indices = null;
        vertexCount = 0;
        indexCount = 0;
        remap = null;
    };

    const ensureChunk = () => {
        if (vertices) return true;
        if (meshes.length >= maxMeshes) return false;
        vertices = new Float32Array(maxTrianglesPerMesh * 9);
        indices = new Uint32Array(maxTrianglesPerMesh * 3);
        remap = new Map();
        return true;
    };

    for (let pIdx = 0; pIdx < parts.length; pIdx += 1) {
        const part = parts[pIdx];
        const pos = part?.positions;
        const idx = part?.indices;
        if (!pos?.length || !idx?.length) continue;
        const pb = part.bounds;
        if (pb && (pb.maxX < minX || pb.minX > maxX || pb.maxZ < minZ || pb.minZ > maxZ)) continue;
        const ox = Number.isFinite(part.offsetX) ? part.offsetX : 0;
        const oz = Number.isFinite(part.offsetZ) ? part.offsetZ : 0;
        const relX = ox - batchX;
        const relZ = oz - batchZ;
        const minRSq = (part.minRadiusM > 0) ? part.minRadiusM * part.minRadiusM : 0;
        let partRemap = null;

        for (let i = 0; i + 2 < idx.length; i += 3) {
            if ((i & 383) === 0 && now() >= deadline) {
                yield { phase: 'ground-terrain-exact' };
                if (!isCurrent()) return null;
                deadline = now() + SLICE_MS;
            }
            const ia = idx[i];
            const ib = idx[i + 1];
            const ic = idx[i + 2];
            const oa = ia * 3;
            const ob = ib * 3;
            const oc = ic * 3;
            const ax = ox + pos[oa];
            const az = oz + pos[oa + 2];
            const bx = ox + pos[ob];
            const bz = oz + pos[ob + 2];
            const cx = ox + pos[oc];
            const cz = oz + pos[oc + 2];
            const tMaxX = ax > bx ? (ax > cx ? ax : cx) : (bx > cx ? bx : cx);
            if (tMaxX < minX) continue;
            const tMinX = ax < bx ? (ax < cx ? ax : cx) : (bx < cx ? bx : cx);
            if (tMinX > maxX) continue;
            const tMaxZ = az > bz ? (az > cz ? az : cz) : (bz > cz ? bz : cz);
            if (tMaxZ < minZ) continue;
            const tMinZ = az < bz ? (az < cz ? az : cz) : (bz < cz ? bz : cz);
            if (tMinZ > maxZ) continue;
            if (minRSq > 0) {
                const dmx = (ax + bx + cx) / 3 - centerX;
                const dmz = (az + bz + cz) / 3 - centerZ;
                if (dmx * dmx + dmz * dmz < minRSq) continue;
            }
            const ay = pos[oa + 1];
            const by = pos[ob + 1];
            const cy = pos[oc + 1];
            if (!Number.isFinite(ay) || !Number.isFinite(by) || !Number.isFinite(cy)) continue;
            if (totalTriangles >= maxTriangles) break;
            if (!ensureChunk()) break;
            if (!partRemap) {
                partRemap = remap.get(part);
                if (!partRemap) remap.set(part, partRemap = new Map());
            }

            const ny = (bz - az) * (cx - ax) - (bx - ax) * (cz - az);
            const v0 = ia;
            const v1 = ny < -1e-6 ? ic : ib;
            const v2 = ny < -1e-6 ? ib : ic;
            const tri = [v0, v1, v2];
            for (let c = 0; c < 3; c += 1) {
                const src = tri[c];
                let dst = partRemap.get(src);
                if (dst === undefined) {
                    const so = src * 3;
                    dst = vertexCount++;
                    partRemap.set(src, dst);
                    const vo = dst * 3;
                    vertices[vo] = pos[so] + relX;
                    vertices[vo + 1] = pos[so + 1];
                    vertices[vo + 2] = pos[so + 2] + relZ;
                }
                indices[indexCount++] = dst;
            }
            totalTriangles += 1;
            if (indexCount === indices.length) {
                finishChunk();
                partRemap = null;
            }
        }
        if (totalTriangles >= maxTriangles || meshes.length >= maxMeshes) break;
    }
    if (!isCurrent()) return null;
    finishChunk();
    return { meshes, triangles: totalTriangles, translation };
}
