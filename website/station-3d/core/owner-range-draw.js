import { Box3, Frustum, Matrix4 } from 'three';

// A material batch can cross several blocks. Trim only the invisible
// prefix and suffix of whole owners, keeping one continuous draw. Never
// reorder triangles or change the index used by picking and support.
const clip = new Matrix4();
const localClip = new Matrix4();
const frustum = new Frustum();
const box = new Box3();
const MAX_END_CHECKS = 64;

function outside(bounds) {
    if (!bounds) return false;
    box.min.set(bounds.minX, bounds.minY, bounds.minZ);
    box.max.set(bounds.maxX, bounds.maxY, bounds.maxZ);
    // Keep marginal cases including floating-point error and facade offsets.
    return !frustum.intersectsBox(box.expandByScalar(0.25));
}

function narrow(mesh, camera) {
    const { geometry, userData: { ownerRanges: ranges } } = mesh;
    clip.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    localClip.multiplyMatrices(clip, mesh.matrixWorld);
    frustum.setFromProjectionMatrix(localClip, camera.coordinateSystem, camera.reversedDepth);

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

// Only newly assembled, static, single-material building meshes with private
// geometry use these callbacks. Each pass gets its own current frustum.
export function installOwnerRangeDraw(mesh) {
    if (!mesh.userData.ownerRanges?.length) return;
    mesh.onBeforeRender = beforeView;
    mesh.onAfterRender = restore;
    mesh.onBeforeShadow = beforeShadow;
    mesh.onAfterShadow = restore;
}
