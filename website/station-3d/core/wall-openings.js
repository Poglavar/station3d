// Only visible, intact triangles can hide another draw. Build this subset
// from actual, non-indexed wall vertices. A model's footprint, an apparent
// outline or a missing building tile never proves that a ray is blocked.
import { passageCutBounds } from './passage-slabs.js';

const MARGIN = 0.25;

export function passageBounds(volumes) {
    const result = [];
    for (const volume of volumes) {
        const box = passageCutBounds(volume, MARGIN);
        if (!box) return null;
        const [minX, minY, minZ, maxX, maxY, maxZ] = box;
        result.push({ minX, minY, minZ, maxX, maxY, maxZ });
    }
    return result;
}

// Use the original paint ring, before any clipping or restoration, expanded
// past the antialiased edge and bilinear sampling footprint of the mask.
export function excavationBounds(ring, metresPerTexel) {
    let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity;
    for (const point of ring) {
        minX = Math.min(minX, point.x); maxX = Math.max(maxX, point.x);
        minZ = Math.min(minZ, point.z); maxZ = Math.max(maxZ, point.z);
    }
    const pad = 2 * metresPerTexel + MARGIN;
    return {
        minX: minX - pad, maxX: maxX + pad, minY: -Infinity, maxY: Infinity,
        minZ: minZ - pad, maxZ: maxZ + pad,
    };
}

export function intersectsOpening(gap, x, y, z, X, Y, Z) {
    return !(gap.minX > X || gap.maxX < x || gap.minZ > Z || gap.maxZ < z
        || gap.minY > Y || gap.maxY < y);
}

// Only a rigid aggregate whose coordinates are already session-local can
// use its box directly against the published mask. The vertex shader adds
// the floating origin back to the world position before sampling it.
export function clearOfExcavations(object, geometry, origin, excavations) {
    if (!excavations || !object?.userData?.overtureAggregate || object.geometry !== geometry
        || object.isInstancedMesh || object.isSkinnedMesh || object.morphTargetInfluences
        || object.material?.displacementMap) return false;
    const m = object.matrixWorld.elements;
    if (m[0] !== 1 || m[1] !== 0 || m[2] !== 0 || m[3] !== 0
        || m[4] !== 0 || m[5] !== 1 || m[6] !== 0 || m[7] !== 0
        || m[8] !== 0 || m[9] !== 0 || m[10] !== 1 || m[11] !== 0
        || m[12] !== -origin.x || m[14] !== -origin.y || m[15] !== 1) return false;
    const box = geometry.boundingBox;
    if (!box || box.isEmpty()) return false;
    const { min, max } = box;
    for (let i = 0; i < excavations.length; i++) {
        const cut = excavations[i];
        if (!(max.x < cut.minX || max.z < cut.minZ || min.x > cut.maxX || min.z > cut.maxZ)) return false;
    }
    return true;
}

function collect(out, gaps, ax, ay, az, bx, by, bz, cx, cy, cz, depth) {
    const y = Math.min(ay, by, cy), Y = Math.max(ay, by, cy);
    if (Y - y < 1) return;
    const nx = (by - ay) * (cz - az) - (bz - az) * (cy - ay);
    const nz = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
    // Narrow trim and roof triangles offer too little coverage for the cost.
    if (nx * nx + nz * nz < (depth ? 4 : 576)) return;
    const x = Math.min(ax, bx, cx), X = Math.max(ax, bx, cx);
    const z = Math.min(az, bz, cz), Z = Math.max(az, bz, cz);
    for (let k = 0; k < gaps.length; k++) {
        const gap = gaps[k];
        if (!intersectsOpening(gap, x, y, z, X, Y, Z)) continue;
        // A single courtyard arch may cross an entire block-wide face.
        // Keep only subtriangles wholly clear of every opening. All remaining
        // boundary fragments are dropped after at most three subdivisions.
        if (depth === 3 || (gap.minX <= x && gap.maxX >= X && gap.minZ <= z && gap.maxZ >= Z
            && gap.minY <= y && gap.maxY >= Y)) return;
        const dx = (ax + bx) / 2, dy = (ay + by) / 2, dz = (az + bz) / 2;
        const ex = (bx + cx) / 2, ey = (by + cy) / 2, ez = (bz + cz) / 2;
        const fx = (cx + ax) / 2, fy = (cy + ay) / 2, fz = (cz + az) / 2;
        collect(out, gaps, ax, ay, az, dx, dy, dz, fx, fy, fz, depth + 1);
        collect(out, gaps, dx, dy, dz, bx, by, bz, ex, ey, ez, depth + 1);
        collect(out, gaps, fx, fy, fz, ex, ey, ez, cx, cy, cz, depth + 1);
        collect(out, gaps, dx, dy, dz, ex, ey, ez, fx, fy, fz, depth + 1);
        return;
    }
    out.push(ax, ay, az, bx, by, bz, cx, cy, cz);
}

export function collectWallTriangles(out, gaps, p, start, end, limit = Infinity) {
    for (let i = start; i < end; i += 9) {
        if (out.length >= limit) return i;
        collect(out, gaps, p[i], p[i + 1], p[i + 2], p[i + 3], p[i + 4], p[i + 5],
            p[i + 6], p[i + 7], p[i + 8], 0);
    }
    return end;
}
