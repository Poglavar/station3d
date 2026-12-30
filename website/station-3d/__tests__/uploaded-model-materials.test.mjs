// What an uploaded building model wears in the walk: its parts' materials, not its file's working colours.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { applyUploadedModelMaterials, uploadedPartOf } from '../core/uploaded-model-materials.js';

const mesh = (material) => new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), material);
const under = (name, ...children) => { const group = new THREE.Group(); group.name = name; group.add(...children); return group; };

test('a part is read from its own name first, then its parents', () => {
    assert.equal(uploadedPartOf(['lvl_p3_glaz', 'lvl_p3']), 'glass');
    assert.equal(uploadedPartOf(['mesh_12', 'lvl_pp_col']), 'concrete');
    assert.equal(uploadedPartOf(['IfcStairFlight', 'Wall']), 'concrete');
    assert.equal(uploadedPartOf(['lvl_p5_roof']), 'roof');
    assert.equal(uploadedPartOf(['collection', 'flowers', 'strange']), null);
});

test('parts that share one working colour part ways: glazing is glass, columns are concrete', () => {
    const yellow = new THREE.MeshStandardMaterial({ color: 0xffee22 });
    let disposed = 0;
    yellow.addEventListener('dispose', () => { disposed += 1; });
    const glazing = mesh(yellow), column = mesh(yellow), unnamed = mesh(yellow);
    const model = under('root', under('lvl_1_glaz', glazing), under('lvl_1_col', column), unnamed);
    const materials = applyUploadedModelMaterials(model);
    assert.equal(materials.length, 3);
    assert.ok(glazing.material.transparent && !column.material.transparent);
    assert.equal(glazing.castShadow, false);
    assert.equal(unnamed.material.name, 'UploadedModel:wall');
    assert.equal(disposed, 1);
});

test('a textured part keeps its own material, also where another part gave the same one up', () => {
    const brick = new THREE.MeshStandardMaterial({ map: new THREE.Texture() });
    const wall = mesh(brick);
    assert.deepEqual(applyUploadedModelMaterials(under('root', under('wall', wall))), []);
    assert.equal(wall.material, brick);
});
