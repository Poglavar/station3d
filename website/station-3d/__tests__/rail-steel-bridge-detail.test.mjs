// Locks bounded, evenly phased placement of box-girder stiffeners and bolts.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import * as THREE from 'three';
import { instanceCell } from '../core/static-instance-cells.js';
import { planSteelBridgeDetailStations } from '../core/rail-steel-bridge-detail.js';
import * as deck from '../core/rail-viaduct-deck.js';
import * as parapet from '../core/viaduct-parapet.js';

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

test('a moving window rebuilds supports but copies unchanged deck and fitting buffers privately', () => {
    const source = readFileSync(new URL('../world/rails.js', import.meta.url), 'utf8');
    let slabs = 0, terrainY = 0, style = 'steel-girder', ticks = 0;
    const f = {
        THREE, instanceCell, planSteelBridgeDetailStations, ...deck, ...parapet,
        performance: { now: () => (ticks += .04) },
        TRACKBED_Y: 0.1, RAIL_WALL_WINDOW_PADDING_M: 40, SURFACE_RENDER_ORDER: { RAIL_STRUCTURE: 2 },
        lastBridgeStyleLocationId: 0, lastBridgeStyleCityId: 0, railStructuresGroup: null,
        railBridgeStyleForLocation: () => ({ kind: style }),
        viaductSlabMesh: (...args) => { slabs++; return parapet.viaductSlabMesh(...args); },
        pillarClearanceReady: true, isPointWithinRenderWindow: () => true,
        resolveViaductSupportCandidates: ({ nominalStation, sampleAt }) => [sampleAt(nominalStation)],
        finiteOrNull: Number, resolveViaductPierFootingY: p => p.terrainY,
    };
    runInNewContext(source.slice(source.indexOf('const VIADUCT_DECK_THICKNESS_M ='),
        source.indexOf('const TUNNEL_CEIL_HEIGHT_M ='))
        + source.slice(source.indexOf('function segmentWithinRenderWindow('), source.indexOf('const COVERED_STATION_TUNNEL_OVERLAP_M'))
        + source.slice(source.indexOf('const VIADUCT_DECK_TOP_OFFSET_M ='), source.indexOf('function makeTiledCivilTexture(')), f);
    const samples = [0, 35, 205, 265].map(x => ({ station: x, x, z: x * 0.01, railY: 9 }));
    const run = { alignment: { halfWidthM: 4 }, startStation: 0, endStation: 265, lengthM: 265, samples };
    const render = x => {
        const group = new THREE.Group();
        const steps = f.addRailViaducts(group, { getViaductRuns: () => [structuredClone(run)] },
            { evidenceSceneYAtLocal: () => terrainY }, x, 0, 400, null, { contains: () => false });
        const phases = [...steps].map(step => step.phase);
        if (!f.railStructuresGroup) {
            assert.ok(phases.includes('pickets'));
            assert.ok(phases.includes('steel-fittings'));
        }
        const rails = group.children.find(mesh => mesh.name.endsWith('ParapetRails'));
        const originalNormals = rails.geometry.attributes.normal.array.slice();
        rails.geometry.computeVertexNormals();
        assert.deepEqual([...rails.geometry.attributes.normal.array], [...originalNormals]);
        return group;
    };
    const original = f.railStructuresGroup = render(0);
    const builds = slabs;
    assert.equal(builds, 5);
    terrainY = 1;
    const copy = render(30);
    assert.equal(slabs, builds);
    assert.deepEqual(copy.children.map(o => o.name), original.children.map(o => o.name));
    for (const [i, mesh] of copy.children.entries()) {
        const old = original.children[i];
        assert.notEqual(mesh.geometry, old.geometry);
        assert.notEqual(mesh.material, old.material);
        assert.notEqual(mesh.geometry.attributes.position.array.buffer, old.geometry.attributes.position.array.buffer);
        assert.deepEqual(mesh.geometry.attributes.position.array, old.geometry.attributes.position.array);
        assert.deepEqual(mesh.geometry.attributes.normal.array, old.geometry.attributes.normal.array);
        assert.deepEqual(mesh.geometry.index?.array, old.geometry.index?.array);
        if (!mesh.isInstancedMesh) continue;
        assert.notEqual(mesh.instanceMatrix.array.buffer, old.instanceMatrix.array.buffer);
        if (mesh.name.endsWith('Piers')) assert.notDeepEqual(mesh.instanceMatrix.array, old.instanceMatrix.array);
        else assert.deepEqual(mesh.instanceMatrix.array, old.instanceMatrix.array);
    }
    style = 'concrete';
    assert.equal(render(30).children.some(m => m.name.includes('Steel')), false);
    assert.equal(slabs, builds * 2);
    style = 'steel-girder';
    samples[2].railY += 0.01;
    render(20);
    assert.equal(slabs, builds * 3);
});
