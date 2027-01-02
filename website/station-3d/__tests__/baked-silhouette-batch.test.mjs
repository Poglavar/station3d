import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import { createSilhouetteBatches } from '../core/baked-silhouette-batch.js';

function model(triangles, { glass = false } = {}) {
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(triangles * 9).fill(1), 3));
    geometry.setAttribute('color', new THREE.BufferAttribute(new Uint8Array(triangles * 9).fill(200), 3, true));
    if (glass) geometry.setAttribute('aBakedGlass', new THREE.BufferAttribute(new Float32Array(triangles * 3), 1));
    geometry.setIndex(new THREE.BufferAttribute(Uint32Array.from({ length: triangles * 3 }, (_, i) => i), 1));
    return geometry;
}

function setup(limits) {
    const group = new THREE.Group();
    const materials = { opaque: new THREE.MeshBasicMaterial(), glazed: new THREE.MeshBasicMaterial() };
    return { group, materials, batches: createSilhouetteBatches({ group, materials, ...limits }) };
}

test('many models share one drawn object, each at its own place and shown on its own', () => {
    const { group, batches } = setup();
    const a = batches.add(model(10), { x: 100, z: -50 });
    const b = batches.add(model(20), { x: -30, z: 7 });
    assert.equal(group.children.length, 1);
    const [mesh] = group.children;
    assert.equal(mesh.castShadow, false, 'a changing caster would redraw the shadow map every frame');
    assert.equal(mesh.visible, false, 'nothing shown yet, so nothing is submitted');

    a.visible = true;
    a.visible = true;
    assert.equal(mesh.visible, true);
    assert.deepEqual([mesh.getVisibleAt(0), mesh.getVisibleAt(1)], [true, false]);
    const at = new THREE.Vector3().setFromMatrixPosition(mesh.getMatrixAt(1, new THREE.Matrix4()));
    assert.deepEqual(at.toArray(), [-30, 0, 7]);
    b.visible = true;
    a.visible = false;
    assert.equal(mesh.visible, true);
    b.visible = false;
    assert.equal(mesh.visible, false);
});

test('glazed models, and those a batch has no room for, go to another', () => {
    const { group, materials, batches } = setup({ batchTriangles: 30, batchModels: 2 });
    batches.add(model(20), { x: 0, z: 0 });
    batches.add(model(5, { glass: true }), { x: 0, z: 0 });
    assert.deepEqual(group.children.map(m => m.material), [materials.opaque, materials.glazed]);
    batches.add(model(20), { x: 0, z: 0 });
    assert.equal(batches.size, 3, 'no room for its triangles');
    batches.add(model(500), { x: 0, z: 0 });
    assert.equal(batches.size, 4, 'a model larger than a batch gets one of its size');
    batches.dispose();
    assert.equal(group.children.length, 0);
});

test('a batch goes when its last model is released', () => {
    const { group, batches } = setup();
    const a = batches.add(model(10), { x: 0, z: 0 });
    const b = batches.add(model(10), { x: 0, z: 0 });
    a.visible = true;
    a.dispose();
    a.dispose();
    a.visible = true;
    assert.equal(group.children[0].visible, false, 'a released model is no longer shown, and cannot be again');
    b.visible = true;
    assert.equal(group.children[0].visible, true);
    b.dispose();
    assert.equal(batches.size, 0);
    assert.equal(group.children.length, 0);
});
