// A plan's own 3D model is stood on level by level, with the same floor index as the city's modelled landmarks:
// the highest floor within a step of the feet carries the walker, so a slab overhead is a ceiling from below
// and a floor from above.

import { landmarkSupportY, landmarkWalkIndexSteps } from './landmark-walk-surfaces.js';

const SLICE_MS = 4;

/** The model's triangles as a flat [x, y, z, ...] list in scene metres; its world matrices must be current. */
export function modelTriangles(model) {
    const meshes = [];
    let count = 0;
    model.traverse((object) => {
        const position = object.isMesh && object.geometry?.attributes?.position;
        if (!position) return;
        const { index } = object.geometry;
        meshes.push({ position, index, e: object.matrixWorld.elements });
        count += index ? index.count : position.count;
    });
    const out = new Float32Array(count * 3);
    let o = 0;
    for (const { position, index, e } of meshes) {
        for (let i = 0, n = index ? index.count : position.count; i < n; i += 1) {
            const v = index ? index.getX(i) : i;
            const x = position.getX(v), y = position.getY(v), z = position.getZ(v);
            out[o++] = e[0] * x + e[4] * y + e[8] * z + e[12];
            out[o++] = e[1] * x + e[5] * y + e[9] * z + e[13];
            out[o++] = e[2] * x + e[6] * y + e[10] * z + e[14];
        }
    }
    return out;
}

/** Builds the floors a few milliseconds at a time, so a large model does not stop the picture. */
export async function buildModelFloors(model) {
    const steps = landmarkWalkIndexSteps(modelTriangles(model));
    let sliceEnd = performance.now() + SLICE_MS;
    for (;;) {
        const { done, value } = steps.next();
        if (done) return value;
        if (performance.now() < sliceEnd) continue;
        await new Promise(resolve => setTimeout(resolve));
        sliceEnd = performance.now() + SLICE_MS;
    }
}

/** Height of the highest floor of the shown models under (x, z) that is no higher than maxY, or null. */
export function modelFloorY(models, x, z, maxY) {
    let best = null;
    for (const { root, floors } of models) {
        if (!root.visible) continue;
        const y = landmarkSupportY(floors, x, z, maxY);
        if (y !== null && (best === null || y > best)) best = y;
    }
    return best;
}
