import { Box3, Matrix4, Mesh, Ray } from 'three';

// Most support rays and published building meshes share the same vertical
// axis. A translation (including the floating origin) needs no matrix inverse
// to rule out the other side of town. Use the full Three path for tilted
// rays, rotated/scaled meshes or anything close to an edge.
function verticalTranslation(ray, e) {
    return ray.direction.x === 0 && ray.direction.z === 0 && e[0] === 1 && e[10] === 1
        && e[2] === 0 && e[4] === 0 && e[6] === 0 && e[8] === 0;
}

function outside(box, x, z) {
    return box && (x < box.min.x - 0.001 || x > box.max.x + 0.001
        || z < box.min.z - 0.001 || z > box.max.z + 0.001);
}

// Material batching joins disjoint buildings into one large bounding box.
// Keep their assembly-time bounds for picking/support queries too. The actual
// triangle, material-side, near/far, UV and face-index rules remain Three's.
export function createOwnerRangeRaycast(ranges) {
    if (!Array.isArray(ranges) || ranges.some(range =>
        !Number.isSafeInteger(range.start) || range.start < 0 || range.start % 3
        || !Number.isSafeInteger(range.count) || range.count <= 0 || range.count % 3)) {
        throw new TypeError('Raycast ranges require complete owner triangles');
    }
    const inverse = new Matrix4(), localRay = new Ray(), box = new Box3();
    return function raycastOwners(raycaster, hits) {
        const geometry = this.geometry;
        if (this.material === undefined) return;
        const e = this.matrixWorld.elements, ray = raycaster.ray;
        if (verticalTranslation(ray, e) && outside(geometry.boundingBox, ray.origin.x - e[12], ray.origin.z - e[14])) return;
        inverse.copy(this.matrixWorld).invert();
        localRay.copy(raycaster.ray).applyMatrix4(inverse);
        if (geometry.boundingBox && !localRay.intersectsBox(geometry.boundingBox)) return;
        const { start, count } = geometry.drawRange;
        try {
            for (const range of ranges) {
                const from = Math.max(start, range.start);
                const to = Math.min(start + count, range.start + range.count);
                if (from >= to) continue;
                const bounds = range.bounds;
                if (bounds) {
                    box.min.set(bounds.minX, bounds.minY, bounds.minZ);
                    box.max.set(bounds.maxX, bounds.maxY, bounds.maxZ);
                    // A transformed ray may round just past an owner's edge
                    // while Three's triangle test still accepts that edge.
                    // Expand only this rejection box; support geometry is exact.
                    box.expandByScalar(1e-7 * Math.max(1,
                        Math.abs(bounds.minX), Math.abs(bounds.minY), Math.abs(bounds.minZ),
                        Math.abs(bounds.maxX), Math.abs(bounds.maxY), Math.abs(bounds.maxZ)));
                    if (!localRay.intersectsBox(box)) continue;
                }
                // Raycasting is synchronous. Narrow the native triangle loop,
                // then restore the render range even if an intersection throws.
                geometry.drawRange.start = from;
                geometry.drawRange.count = to - from;
                Mesh.prototype.raycast.call(this, raycaster, hits);
            }
        } finally {
            geometry.drawRange.start = start;
            geometry.drawRange.count = count;
        }
    };
}

// Contact strips and gutters are non-indexed tile meshes. Their triangles
// follow the wall runs, so a small contiguous block has a much tighter plan
// extent than the full tile. Build this only after a vertical query reaches
// the tile. A plot hide/restore bumps the attribute version and a mask
// rebuild replaces the attribute outright.
const DETAIL_VERTICES = 36;
const detailBounds = new WeakMap();

function boundsFor(position) {
    const cached = detailBounds.get(position);
    if (cached?.version === position.version && cached.array === position.array) return cached.bounds;
    const a = position.array;
    const bounds = new Float32Array(Math.ceil(position.count / DETAIL_VERTICES) * 4);
    for (let i = 0, k = 0; i < a.length; k += 4) {
        const end = Math.min(a.length, i + DETAIL_VERTICES * 3);
        let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity;
        for (; i < end; i += 3) {
            minX = Math.min(minX, a[i]); maxX = Math.max(maxX, a[i]);
            minZ = Math.min(minZ, a[i + 2]); maxZ = Math.max(maxZ, a[i + 2]);
        }
        bounds[k] = minX; bounds[k + 1] = minZ;
        bounds[k + 2] = maxX; bounds[k + 3] = maxZ;
    }
    detailBounds.set(position, { version: position.version, array: a, bounds });
    return bounds;
}

export function raycastWallDetails(raycaster, hits) {
    const geometry = this.geometry, position = geometry.attributes.position;
    const e = this.matrixWorld.elements, ray = raycaster.ray;
    const range = geometry.drawRange;
    if (!verticalTranslation(ray, e) || geometry.index || range.start % 3
        || position.itemSize !== 3 || !(position.array instanceof Float32Array)
        || position.isInterleavedBufferAttribute || Array.isArray(this.material)) {
        return Mesh.prototype.raycast.call(this, raycaster, hits);
    }
    const x = ray.origin.x - e[12], z = ray.origin.z - e[14];
    if (outside(geometry.boundingBox, x, z)) return;
    const bounds = boundsFor(position);
    const { start, count } = range;
    const end = Math.min(position.count, start + count);
    try {
        for (let i = Math.floor(start / DETAIL_VERTICES); i * DETAIL_VERTICES < end; i++) {
            const k = i * 4;
            if (x < bounds[k] - 0.001 || x > bounds[k + 2] + 0.001
                || z < bounds[k + 1] - 0.001 || z > bounds[k + 3] + 0.001) continue;
            range.start = Math.max(start, i * DETAIL_VERTICES);
            range.count = Math.min(end, (i + 1) * DETAIL_VERTICES) - range.start;
            Mesh.prototype.raycast.call(this, raycaster, hits);
        }
    } finally {
        range.start = start;
        range.count = count;
    }
}
