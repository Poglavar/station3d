import { Frustum, Matrix4 } from 'three';

// A material batch can cross several blocks. Trim only the invisible
// prefix and suffix of whole owners, keeping one continuous draw. Never
// reorder triangles or change the index used by picking and support.
const clip = new Matrix4();
const localClip = new Matrix4();
const frustum = new Frustum();
const projection = new Matrix4();
const view = new Matrix4();
const model = new Matrix4();
let clipSystem, reversed, valid = false;

// Many batches are siblings with identical world transforms. Compare values,
// not object identities or frame numbers. The same camera can move in place,
// the shadow pass can switch cameras, and rebasing can change the model.
function prepareFrustum(mesh, camera) {
    if (valid && clipSystem === camera.coordinateSystem && reversed === camera.reversedDepth
        && projection.equals(camera.projectionMatrix) && view.equals(camera.matrixWorldInverse)
        && model.equals(mesh.matrixWorld)) return;
    projection.copy(camera.projectionMatrix);
    view.copy(camera.matrixWorldInverse);
    model.copy(mesh.matrixWorld);
    clipSystem = camera.coordinateSystem;
    reversed = camera.reversedDepth;
    clip.multiplyMatrices(projection, view);
    localClip.multiplyMatrices(clip, model);
    frustum.setFromProjectionMatrix(localClip, clipSystem, reversed);
    valid = true;
}

const MAX_END_CHECKS = 64;

function outside(bounds) {
    if (!bounds) return false;
    // Same farthest corner and operation order as Frustum.intersectsBox.
    // Apply the facade/error allowance once per axis and avoid writing a
    // temporary box and a vector per plane in both passes of every batch.
    const minX = bounds.minX - 0.25, minY = bounds.minY - 0.25, minZ = bounds.minZ - 0.25;
    const maxX = bounds.maxX + 0.25, maxY = bounds.maxY + 0.25, maxZ = bounds.maxZ + 0.25;
    const planes = frustum.planes;
    for (let i = 0; i < 6; i++) {
        const { normal, constant } = planes[i];
        const d = normal.x * (normal.x > 0 ? maxX : minX)
            + normal.y * (normal.y > 0 ? maxY : minY)
            + normal.z * (normal.z > 0 ? maxZ : minZ);
        if (d + constant < 0) return true;
    }
    return false;
}

function narrow(mesh, camera) {
    const { geometry, userData: { ownerRanges: ranges } } = mesh;
    prepareFrustum(mesh, camera);

    let first = 0, last = ranges.length - 1;
    let checks = MAX_END_CHECKS;
    while (first <= last && checks-- > 0 && outside(ranges[first].bounds)) first++;
    while (last > first && checks-- > 0 && outside(ranges[last].bounds)) last--;
    const range = geometry.drawRange;
    mesh.savedOwnerStart = range.start;
    mesh.savedOwnerCount = range.count;
    if (first > last) {
        range.count = 0;
    } else if (first !== 0 || last !== ranges.length - 1) {
        const end = Math.min(range.start + range.count, ranges[last].start + ranges[last].count);
        range.start = Math.max(range.start, ranges[first].start);
        range.count = Math.max(0, end - range.start);
    }
}

function beforeView(renderer, scene, camera) {
    narrow(this, camera);
}

function beforeShadow(renderer, object, camera, shadowCamera) {
    narrow(this, shadowCamera);
}

function restore() {
    this.geometry.setDrawRange(this.savedOwnerStart, this.savedOwnerCount);
}

// These callbacks are a pure function of the shadow camera and model matrix
// for the lifetime of a static owner batch. Other hooks may animate depth.
export function hasOwnerRangeShadow(mesh) {
    return mesh.onBeforeShadow === beforeShadow && mesh.onAfterShadow === restore;
}

// Only newly assembled, static, single-material building meshes with private
// geometry use these callbacks. Each pass gets its own current frustum.
export function installOwnerRangeDraw(mesh) {
    if (!mesh.userData.ownerRanges?.length) return;
    mesh.onBeforeRender = beforeView;
    mesh.onAfterRender = restore;
    mesh.onBeforeShadow = beforeShadow;
    mesh.onAfterShadow = restore;
}
