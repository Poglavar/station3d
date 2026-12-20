// Locks bounded, evenly phased placement of box-girder stiffeners and bolts.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import * as THREE from 'three';
import { instanceCell } from '../core/static-instance-cells.js';
import { planSteelBridgeDetailStations } from '../core/rail-steel-bridge-detail.js';

test('steel bridge details are interpolated at stable world stations', () => {
    const placements = planSteelBridgeDetailStations([
        { station: 1, x: 0, z: 0, railY: 5 },
        { station: 6, x: 0, z: 5, railY: 5.5 },
        { station: 11, x: 0, z: 10, railY: 6 },
    ], { spacingM: 2, endMarginM: 0.5 });
    assert.deepEqual(placements.map(item => item.station), [2, 4, 6, 8, 10]);
    assert.deepEqual(placements.map(item => item.z), [1, 3, 5, 7, 9]);
    assert.ok(Math.abs(placements[2].railY - 5.5) < 1e-9);
});

test('viaduct hardware keeps every full transform, with independent bounds and one shared box', () => {
    const source = readFileSync(new URL('../world/rails.js', import.meta.url), 'utf8');
    const functions = source.slice(source.indexOf('function recordBridgeFitting('),
        source.indexOf('function pushBridgeBoxMatrix('));
    const f = { THREE, instanceCell };
    runInNewContext(functions, f);
    const cells = new Map(), dummy = new THREE.Object3D();
    const transforms = [];
    for (const x of [-10, 0, 239.9, 240, 680]) {
        dummy.position.set(x, 15, 5);
        dummy.rotation.set(0, .35, 0);
        dummy.scale.set(2, 3, 1);
        dummy.updateMatrix();
        transforms.push(...new Float32Array(dummy.matrix.elements));
        f.recordBridgeFitting(cells, dummy);
    }
    const group = new THREE.Group(), box = new THREE.BoxGeometry(), material = new THREE.MeshStandardMaterial();
    f.addBridgeFittings(group, cells, 'parts', box, material, true);
    assert.deepEqual(group.children.map(m => m.count), [1, 2, 1, 1]);
    assert.deepEqual(group.children.flatMap(m => [...m.instanceMatrix.array]), transforms);
    for (const mesh of group.children) {
        assert.ok(mesh.castShadow && mesh.receiveShadow && mesh.frustumCulled);
        assert.equal(mesh.geometry, box);
        assert.equal(mesh.material, material);
    }
    group.children[1].computeBoundingBox();
    assert.ok(group.children[1].boundingBox.max.x > 240, 'geometry extends across the cell edge');
});

test('a short steel bridge still gets one central detail frame', () => {
    const [placement] = planSteelBridgeDetailStations([
        { station: 0.1, x: 0, z: 0, railY: 3 },
        { station: 0.4, x: 0.3, z: 0, railY: 3 },
    ]);
    assert.ok(placement);
    assert.ok(Math.abs(placement.x - 0.15) < 1e-9);
});
