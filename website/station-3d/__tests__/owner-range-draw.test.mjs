import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { installOwnerRangeDraw } from '../core/owner-range-draw.js';
import { createOwnerRangeRaycast } from '../core/owner-range-raycast.js';

function batch(xs, indexed = false) {
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(xs.flatMap(x =>
        [x - 1, -1, -10, x + 1, -1, -10, x, 1, -10]), 3));
    if (indexed) geometry.setIndex(Array.from({ length: xs.length * 3 }, (_, i) => i));
    const mesh = new THREE.Mesh(geometry, new THREE.MeshBasicMaterial());
    mesh.userData.ownerRanges = xs.map((x, i) => ({
        start: 3 * i, count: 3,
        bounds: { minX: x - 1, maxX: x + 1, minY: -1, maxY: 1, minZ: -10, maxZ: -10 },
    }));
    mesh.raycast = createOwnerRangeRaycast(mesh.userData.ownerRanges);
    installOwnerRangeDraw(mesh);
    return mesh;
}

const eye = new THREE.PerspectiveCamera(60, 1, 0.1, 100);

for (const indexed of [true, false]) test('colour and shadow draw different owners and leave complete pick geometry, indexed=' + indexed, () => {
    const mesh = batch([-100, 0, 100], indexed);
    const shadow = new THREE.OrthographicCamera(-4, 4, 4, -4, 1, 50);
    shadow.position.x = 100;
    shadow.updateMatrixWorld();
    mesh.onBeforeShadow(null, mesh, eye, shadow);
    assert.deepEqual(mesh.geometry.drawRange, { start: 6, count: 3 });
    mesh.onAfterShadow();
    assert.deepEqual(mesh.geometry.drawRange, { start: 0, count: Infinity });
    mesh.onBeforeRender(null, null, eye);
    assert.deepEqual(mesh.geometry.drawRange, { start: 3, count: 3 });
    mesh.onAfterRender();
    const ray = new THREE.Raycaster(new THREE.Vector3(-100, 0, 0), new THREE.Vector3(0, 0, -1));
    assert.deepEqual(ray.intersectObject(mesh).map(h => h.faceIndex), [0]);
    mesh.position.x = 100;
    mesh.updateMatrixWorld();
    mesh.onBeforeRender(null, null, eye);
    assert.deepEqual(mesh.geometry.drawRange, { start: 0, count: 3 });
    mesh.onAfterRender();
    assert.deepEqual(mesh.geometry.drawRange, { start: 0, count: Infinity });
});

test('padded corner rejection matches Three for rotated cameras, rebased models and both depth directions', () => {
    const mesh = batch([0]);
    const box = new THREE.Box3();
    const clip = new THREE.Matrix4(), frustum = new THREE.Frustum();
    const bounds = mesh.userData.ownerRanges[0].bounds;
    for (const camera of [new THREE.OrthographicCamera(-12, 12, 8, -8, 0.1, 150),
        new THREE.PerspectiveCamera(57, 1.4, 0.1, 150)]) {
        for (const reversed of [false, true]) {
            camera._reversedDepth = reversed;
            camera.updateProjectionMatrix();
            let visible = 0;
            for (let i = 0; i < 256; i++) {
                camera.position.set(4120, 0.2 * (i % 7), -5450);
                camera.rotation.set(Math.sin(i) * 0.3, i * 0.04, i * 0.02);
                camera.updateMatrixWorld();
                mesh.position.set(4120 - 8 * Math.cos(i), 0, -5450);
                mesh.rotation.y = Math.sin(i * 0.3);
                mesh.updateMatrixWorld();
                clip.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse).multiply(mesh.matrixWorld);
                frustum.setFromProjectionMatrix(clip, camera.coordinateSystem, reversed);
                box.min.set(bounds.minX, bounds.minY, bounds.minZ);
                box.max.set(bounds.maxX, bounds.maxY, bounds.maxZ);
                const expected = frustum.intersectsBox(box.expandByScalar(0.25));
                if (expected) visible++;
                mesh.onBeforeRender(null, null, camera);
                assert.equal(mesh.geometry.drawRange.count !== 0, expected);
                mesh.onAfterRender();
            }
            assert.ok(visible > 0 && visible < 256);
        }
    }
});

test('draw keeps missing bounds, marginal boxes, interior gaps and the existing subrange', () => {
    const mesh = batch([500, 300, 100, 6.9, 400]);
    delete mesh.userData.ownerRanges[1].bounds;
    mesh.geometry.setDrawRange(3, 12);
    mesh.onBeforeRender(null, null, eye);
    assert.deepEqual(mesh.geometry.drawRange, { start: 3, count: 9 });
    mesh.onAfterRender();
    assert.deepEqual(mesh.geometry.drawRange, { start: 3, count: 12 });
    mesh.geometry.setDrawRange(12, 3);
    mesh.onBeforeRender(null, null, eye);
    assert.equal(mesh.geometry.drawRange.count, 0);
    mesh.onAfterRender();
    assert.deepEqual(mesh.geometry.drawRange, { start: 12, count: 3 });
});

test('empty view can skip all complete owners, but a large batch stops after bounded work', () => {
    const mesh = batch([90, -100]);
    mesh.onBeforeRender(null, null, eye);
    assert.equal(mesh.geometry.drawRange.count, 0);
    mesh.onAfterRender();
    const large = batch([...Array(100).fill(100), 0]);
    large.onBeforeRender(null, null, eye);
    assert.equal(large.geometry.drawRange.start, 64 * 3);
    assert.equal(large.geometry.drawRange.count, 37 * 3);
    large.onAfterRender();
});

test('sibling draws share one frustum until any projection, view or model value changes', t => {
    const spy = t.mock.method(THREE.Frustum.prototype, 'setFromProjectionMatrix');
    const camera = new THREE.PerspectiveCamera(57, 1, 0.1, 123);
    const a = batch([-100, 0, 100]), b = batch([-100, 0, 100]);
    function draw(mesh, start, count) {
        mesh.onBeforeRender(null, null, camera);
        assert.deepEqual(mesh.geometry.drawRange, { start, count });
        mesh.onAfterRender();
    }
    draw(a, 3, 3);
    draw(b, 3, 3);
    assert.equal(spy.mock.callCount(), 1);
    camera.position.x = 100;
    camera.updateMatrixWorld();
    draw(b, 6, 3);
    b.position.x = 100;
    b.updateMatrixWorld();
    draw(b, 3, 3);
    camera.far = 5;
    camera.updateProjectionMatrix();
    draw(b, 0, 0);
    assert.equal(spy.mock.callCount(), 4);
});
