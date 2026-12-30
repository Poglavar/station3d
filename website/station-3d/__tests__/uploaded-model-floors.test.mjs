import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { buildModelFloors, modelFloorY } from '../core/uploaded-model-floors.js';

const STEP_M = 0.6;

// Slabs 0.3 m thick with their tops at 0.3, 4.3 and 8.3 m, turned and moved as a plan places a model.
async function building() {
    const root = new THREE.Group();
    for (const y of [0.15, 4.15, 8.15]) {
        const slab = new THREE.Mesh(new THREE.BoxGeometry(20, 0.3, 10));
        slab.position.y = y;
        root.add(slab);
    }
    root.position.set(100, 5, -50);
    root.rotation.y = Math.PI / 2;
    root.updateMatrixWorld(true);
    return { root, floors: await buildModelFloors(root) };
}
const standingAt = (model, feetY, x = 100, z = -50) => {
    const y = modelFloorY([model], x, z, 5 + feetY + STEP_M);
    return y === null ? null : +(y - 5).toFixed(2);
};

test('every storey and the roof carry the walker who is on it; the slab overhead does not', async () => {
    const model = await building();
    assert.equal(standingAt(model, 0.3), 0.3);
    assert.equal(standingAt(model, 3), 0.3);
    assert.equal(standingAt(model, 4.3), 4.3);
    assert.equal(standingAt(model, 8.3), 8.3);
    assert.equal(standingAt(model, 100), 8.3);
});

test('floors follow the model\'s place and turn, end at its edge, and go when it is hidden', async () => {
    const model = await building();
    assert.equal(standingAt(model, 4.3, 104, -59), 4.3);
    assert.equal(standingAt(model, 4.3, 109, -50), null);
    model.root.visible = false;
    assert.equal(standingAt(model, 4.3), null);
});
