import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import * as THREE from 'three';
import { createPalmTreeParts } from '../models/objects/palm-tree.js';
import { treeShapeDimensions, TREE_TYPE_PALM } from '../core/tree-shape.js';
import { instanceCell } from '../core/static-instance-cells.js';
import { createVegetationRefresh, copyVegetationMatrix, vegetationStats } from '../core/decor-vegetation.js';

const source = readFileSync(new URL('../world/decor.js', import.meta.url), 'utf8');
function fixture() {
    const calls = [], identities = new Map(), heights = new Map(), masked = new Set(), overhead = new Set();
    const initial = {};
    const context = {
        THREE, instanceCell, treeShapeDimensions, TREE_TYPE_PALM, createPalmTreeParts, createVegetationRefresh, copyVegetationMatrix,
        treesGroup: null, hedgesGroup: null, getGrassTexture: () => null, getHedgeTexture: () => null,
        createBuildYieldState: () => ({}), decorFrameWait: () => null,
        radiusBounds: () => ({}), querySpatialIndex: entries => entries, geoToLocal: (x, z) => ({ x, z }),
        terrainReference: { receiverIdentityAtLocal: x => identities.get(x) ?? initial },
        terrainBaseY(x) { calls.push(x); return heights.has(x) ? heights.get(x) : 0; },
        standsOnOrOverCorridor: x => masked.has(x), treeIntersectsElevatedTrack: x => overhead.has(x),
    };
    const helpers = ['buildTreesGroup', 'buildHedgesGroup', 'seededNoise', 'createInstancedMesh'].map(name => {
        const start = source.search(new RegExp('^(?:async )?function ' + name + '\\(', 'm'));
        assert.ok(start >= 0);
        return source.slice(start, source.indexOf('\n}', start) + 2);
    });
    runInNewContext([...source.match(/^const HEDGE_.*$/gm), ...helpers].join('\n'), context);
    const trees = [1, 2, 3, 4].map(lng => ({ id: 'duplicate', lng, lat: 1, osmH: lng + 5,
        treeType: lng === 2 ? TREE_TYPE_PALM : null }));
    const hedges = [{ coords: [[0, 0], [3, 0], [10, 0]] }];
    return { context, calls, identities, heights, masked, overhead, trees,
        buildTrees: (data = trees, center = 0) => context.buildTreesGroup(data, 0, 0, 0, center, () => false),
        buildHedges: () => context.buildHedgesGroup(hedges, 0, 0, 0, 0, () => false) };
}

function transforms(group) {
    return group.children.map(mesh => [mesh.name, mesh.count, ...mesh.instanceMatrix.array]);
}

test('unchanged receivers avoid height queries, changed evidence commits only after validation', async () => {
    const f = fixture();
    const group = f.context.treesGroup = await f.buildTrees();
    f.calls.length = 0;
    f.identities.set(2, {});
    await f.buildTrees(); // cancelled before commit
    const next = await f.buildTrees();
    assert.deepEqual(f.calls, [2, 2]);
    next.retainVegetation();
    assert.equal(vegetationStats(group).cached, 3);
    f.calls.length = 0;
    (await f.buildTrees()).retainVegetation();
    assert.deepEqual(f.calls, []);
    assert.equal(vegetationStats(group).retained, true);
    assert.equal(vegetationStats(await f.buildTrees([...f.trees])).reused, 0);
    assert.equal(vegetationStats(await f.buildTrees(f.trees, 1)).reused, 0);
});

test('changed height, cut, mask and overhead preserve exact cold tree transforms and collision records', async () => {
    const f = fixture();
    const initial = f.context.treesGroup = await f.buildTrees();
    const old = transforms(initial);
    f.heights.set(1, null); f.identities.set(1, {});
    f.heights.set(2, 3.75); f.identities.set(2, {});
    f.masked.add(3);
    const next = await f.buildTrees();
    assert.equal(vegetationStats(next).reused, 1);
    assert.deepEqual(transforms(initial), old);
    f.context.treesGroup = null;
    const cold = await f.buildTrees();
    assert.deepEqual(transforms(next), transforms(cold));
    assert.deepEqual(next.userData.immutableProps, cold.userData.immutableProps);
    assert.equal(next.userData.immutableProps[0].y, 3.75);
    f.context.treesGroup = next;
    f.overhead.add(2); f.masked.clear(); f.heights.clear(); f.identities.clear();
    const back = await f.buildTrees();
    assert.deepEqual(Array.from(back.userData.immutableProps, p => p.x), [1, 3, 4]);
    f.overhead.clear(); f.context.treesGroup = back;
    assert.deepEqual(transforms(await f.buildTrees()), old);
});

test('spatial tree batches retain collision order and reuse transforms in the correct cell', async () => {
    const f = fixture();
    const trees = [20, -900, 12, 680, -750, 11].map(lng => ({ id: 'same', lng, lat: -20, osmH: 10 }));
    const first = f.context.treesGroup = await f.buildTrees(trees);
    const original = transforms(first);
    assert.deepEqual(Array.from(first.userData.immutableProps, p => p.x), trees.map(t => t.lng));
    assert.deepEqual(Array.from(first.children, mesh => mesh.count), [3, 3, 2, 2, 1, 1]);
    const [trunk, crown, distant] = first.children;
    assert.equal(trunk.geometry, distant.geometry);
    assert.equal(trunk.material, distant.material);
    assert.notEqual(trunk.instanceMatrix, distant.instanceMatrix);
    assert.equal(crown.castShadow, true);
    const camera = new THREE.PerspectiveCamera(60, 1, .1, 1500);
    camera.position.set(12, 5, 0);
    camera.updateMatrixWorld();
    const frustum = new THREE.Frustum().setFromProjectionMatrix(
        new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse));
    assert.equal(frustum.intersectsObject(trunk), true);
    assert.equal(frustum.intersectsObject(distant), false);
    f.masked.add(20);
    const next = await f.buildTrees(trees);
    assert.equal(vegetationStats(next).reused, 5);
    f.context.treesGroup = null;
    assert.deepEqual(transforms(next), transforms(await f.buildTrees(trees)));
    assert.deepEqual(transforms(first), original);
});

test('removing a hedge segment compacts both meshes and restoring it recovers identical slots', async () => {
    const f = fixture();
    const initial = f.context.hedgesGroup = await f.buildHedges();
    const old = transforms(initial);
    f.masked.add(1.5);
    const next = await f.buildHedges();
    assert.equal(vegetationStats(next).reused, next.children[0].count);
    f.context.hedgesGroup = null;
    assert.deepEqual(transforms(next), transforms(await f.buildHedges()));
    f.masked.clear(); f.context.hedgesGroup = next;
    assert.deepEqual(transforms(await f.buildHedges()), old);
    assert.deepEqual(transforms(initial), old);
});

test('an unversioned terrain rechecks support and preserves an empty result', async () => {
    const f = fixture();
    f.context.terrainReference = {};
    f.context.treesGroup = await f.buildTrees();
    f.calls.length = 0;
    for (const x of [1, 2, 3, 4]) f.heights.set(x, null);
    assert.equal(await f.buildTrees(), null);
    assert.deepEqual(f.calls, [1, 2, 3, 4]);
});
