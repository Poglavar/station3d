import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';

import { combineRailCellDraws } from '../core/rail-cell-draws.js';
import { planHeavyRailSleepers } from '../core/heavy-rail-dressing.js';
import {
    railRenderSegmentBatches,
    splitRailRenderSegment,
} from '../core/rail-render-cells.js';

function segment(overrides = {}) {
    return {
        x1: 0, z1: 0, x2: 240, z2: 0,
        cx: 120, cz: 0, len: 240,
        px: 0, pz: -1, angle: Math.PI / 2,
        uStart: 20,
        yStart: 3, yEnd: 9,
        relativeYStart: 1, relativeYEnd: 7,
        startJoinX: 0.2, startJoinZ: -0.98,
        endJoinX: -0.1, endJoinZ: -0.99,
        startTrackCenterOffsetsM: [-2, 2],
        endTrackCenterOffsetsM: [-3, 3],
        startTrackbedHalfWidthM: 4,
        endTrackbedHalfWidthM: 5,
        startTrackbedInnerEdgeM: 0.2,
        endTrackbedInnerEdgeM: 0.4,
        startKey: 'a', endKey: 'b', sortKey: 'a>b#0',
        heavyRail: true,
        properties: { railway_type: 'rail' },
        ...overrides,
    };
}

test('long rail render chords split continuously without changing sleeper placement', () => {
    const original = segment();
    const pieces = splitRailRenderSegment(original, 80);
    assert.equal(pieces.length, 3);
    assert.ok(pieces.every(piece => piece.len <= 80 + 1e-9));
    assert.equal(pieces[0].startJoinX, original.startJoinX);
    assert.equal(pieces.at(-1).endJoinX, original.endJoinX);
    for (let index = 1; index < pieces.length; index++) {
        assert.equal(pieces[index - 1].x2, pieces[index].x1);
        assert.equal(pieces[index - 1].yEnd, pieces[index].yStart);
        assert.equal(pieces[index - 1].endJoinX, pieces[index].startJoinX);
    }
    assert.deepEqual(
        planHeavyRailSleepers(pieces).map(item => [item.chainageM, item.trackIndex]),
        planHeavyRailSleepers([original]).map(item => [item.chainageM, item.trackIndex]),
    );
});

test('rail cell render batches have a hard segment-count bound', () => {
    const batches = railRenderSegmentBatches(
        Array.from({ length: 11 }, (_, index) => segment({
            x1: index * 20,
            x2: index * 20 + 20,
            cx: index * 20 + 10,
            len: 20,
            sortKey: `s${index}`,
        })),
        { maxSegments: 3, maxSegmentM: 80 },
    );
    assert.deepEqual(batches.map(batch => batch.length), [3, 3, 3, 2]);
    assert.ok(batches.every(batch => batch.length <= 3));
});

function strip(root, material, batch) {
    const geometry = new THREE.PlaneGeometry(1, 3).rotateX(-Math.PI / 2).translate(batch * 2, 0, 0);
    const mesh = new THREE.Mesh(geometry, material);
    mesh.name = 'TramTrackbedBatch' + batch;
    mesh.userData.halfWidthM = 0.5;
    root.add(mesh);
    return mesh;
}

test('joined rail draws retain positions, solved normals, UVs and index order across CPU slices', () => {
    const root = new THREE.Group(), material = new THREE.MeshStandardMaterial();
    const first = strip(root, material, 0), second = strip(root, material, 1);
    const attributes = Object.keys(first.geometry.attributes);
    const expected = attributes.map(key =>
        [first, second].flatMap(mesh => [...mesh.geometry.attributes[key].array]));
    const disposed = [];
    for (const mesh of [first, second]) mesh.geometry.addEventListener('dispose', () => disposed.push(mesh));
    assert.equal([...combineRailCellDraws(root)].length, 1);
    assert.deepEqual(root.children, [first]);
    assert.deepEqual(disposed, [first, second]);
    assert.deepEqual(attributes.map(key => [...first.geometry.attributes[key].array]), expected);
    assert.deepEqual([...first.geometry.index.array], [0,2,1,2,3,1,4,6,5,6,7,5]);
    assert.ok(first.geometry.boundingSphere.containsPoint(new THREE.Vector3(2, 0, 0)));
    assert.equal(new THREE.Raycaster(new THREE.Vector3(2.1, 5, 0), new THREE.Vector3(0, -1, 0))
        .intersectObject(first)[0].point.y, 0);
});

test('rail passes, claims, transforms, widths, levels and different cells cannot coalesce', () => {
    const root = new THREE.Group(), neighbor = new THREE.Group(), material = new THREE.MeshStandardMaterial();
    strip(root, material, 0);
    strip(root, material, 1).name = 'TramTrackbedGradeSeparatedBatch1';
    strip(root, material, 2).name = 'RailSameLevelPriorityBatch2';
    strip(root, material, 3).renderOrder = -11;
    strip(root, material, 4).position.x = 1;
    strip(root, material, 5).userData.halfWidthM = 1;
    strip(root, material.clone(), 6);
    strip(root, material, 7).visible = false;
    strip(root, material, 8).receiveShadow = true;
    strip(neighbor, material, 0);
    assert.deepEqual([...combineRailCellDraws(root)], []);
    assert.equal(root.children.length, 9);
    assert.equal(neighbor.children.length, 1);
});

test('sleeper matrices share bounded draws without retiring the shared box or moving ties', () => {
    const geometry = new THREE.BoxGeometry(), material = new THREE.MeshStandardMaterial();
    const root = new THREE.Group();
    geometry.addEventListener('dispose', () => assert.fail('retired a shared sleeper geometry'));
    for (let i = 0; i < 13; i++) {
        const mesh = new THREE.InstancedMesh(geometry, material, 100);
        for (let j = 0; j < mesh.count; j++) mesh.setMatrixAt(j, new THREE.Matrix4().makeTranslation(i * 100 + j, 2, 3));
        mesh.name = 'HeavyRailSleepersBatch' + i;
        root.add(mesh);
    }
    const joins = combineRailCellDraws(root);
    assert.equal(joins.next().done, false);
    assert.equal(root.children.length, 4, 'one merge per cooperative step');
    assert.equal(joins.next().done, false);
    assert.equal(joins.next().done, true);
    assert.deepEqual(root.children.map(mesh => mesh.count), [1000, 300]);
    let index = 0;
    const matrix = new THREE.Matrix4();
    for (const mesh of root.children) {
        assert.equal(mesh.geometry, geometry);
        for (let i = 0; i < mesh.count; i++) {
            mesh.getMatrixAt(i, matrix);
            assert.equal(matrix.elements[12], index++);
            assert.ok(mesh.boundingSphere.containsPoint(new THREE.Vector3().setFromMatrixPosition(matrix)));
        }
    }
});
