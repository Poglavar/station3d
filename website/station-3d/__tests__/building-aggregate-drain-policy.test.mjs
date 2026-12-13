// Verifies that merged-building uploads favor smooth motion and fast stationary catch-up.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildingAggregateDrainPolicy, promoteReadyBuildingBucket } from '../core/building-aggregate-drain-policy.js';

const SOURCE = readFileSync(new URL('../world/buildings.js', import.meta.url), 'utf8');

test('a paint wait yields to the highest ready priority and ties retain order', () => {
    const queue = ['done', 'paint', 'far', 'near', 'other'];
    const rank = key => ({ paint: null, far: 1, near: 8, other: 8 })[key];
    promoteReadyBuildingBucket(queue, 1, rank);
    assert.deepEqual(queue, ['done', 'near', 'paint', 'far', 'other']);
    promoteReadyBuildingBucket(queue, 2, rank);
    assert.deepEqual(queue, ['done', 'near', 'other', 'paint', 'far']);
});

test('publication lookahead is bounded and reserves turns for old ready work', () => {
    const queue = Array.from({ length: 100 }, (_, i) => i);
    let visits = 0;
    promoteReadyBuildingBucket(queue, 0, () => { visits++; return null; });
    assert.equal(visits, 12);
    assert.equal(queue[0], 0);
    for (let head = 0; head < 4; head++) promoteReadyBuildingBucket(queue, head, key => key);
    assert.deepEqual(queue.slice(0, 4), [11, 12, 13, 0]);
    assert.equal(new Set(queue).size, queue.length);
});

test('moving frames keep aggregate work below the motion budget', () => {
    for (const state of ['slow', 'transit', 'fast']) {
        assert.deepEqual(buildingAggregateDrainPolicy(state), {
            frameBudgetMs: 2,
            maxUploads: 2,
            maxUploadBytes: 128 * 1024,
        });
    }
});

test('stationary frames admit up to three small meshes within the byte budget', () => {
    assert.deepEqual(buildingAggregateDrainPolicy('stationary'), {
        frameBudgetMs: 3,
        maxUploads: 3,
        maxUploadBytes: 256 * 1024,
    });
});

test('building drain uses a deduplicated queue without per-frame backlog copies', () => {
    const assemble = SOURCE.slice(
        SOURCE.indexOf('function assembleOvertureBuckets'),
        SOURCE.indexOf('// One assemble per completed tile'),
    );
    assert.match(SOURCE, /buildingAggregateDrainPolicy\(getFrameChunkWorkMotionState\(\)\)/);
    assert.match(assemble, /pendingOvertureBucketHead \+= 1/);
    assert.doesNotMatch(assemble, /new Set\(pendingOvertureBuckets\)/);
    assert.doesNotMatch(assemble, /queued\.slice/);
    assert.match(assemble, /overtureBatcher\.beginAssembly\(bucketKey/);
    assert.match(assemble, /const taskComplete = task\.step\(remainingMs\)/);
    assert.match(assemble, /if \(!taskComplete\) break/);
    assert.match(assemble, /if \(!task\.isCurrent\(\)\)/);
    assert.doesNotMatch(assemble, /overtureBatcher\.assemble\(bucketKey\)/);
    assert.match(assemble, /buildOvertureAggregateMesh\(/);
    assert.match(assemble, /prewarmDetachedObject\(mesh/);
    assert.match(assemble, /asyncShaders: frameBudgetMs !== Infinity/);
    assert.match(assemble, /uploadGeometry: false/);
    assert.match(assemble, /stageAttributeBytes: 3_000_000/);
    assert.match(assemble, /prewarmShaders: true/);
    assert.match(SOURCE, /import \{[\s\S]*?camera,[\s\S]*?\} from '\.\.\/scene\/setup\.js'/);
});

test('static radius load finalizes contact AO cooperatively before completion', () => {
    const staticLoad = SOURCE.slice(
        SOURCE.indexOf('export function loadBuildingsRadius'),
        SOURCE.indexOf('export function loadCatchmentStats'),
    );
    assert.match(staticLoad, /createStaticContactAoFinalizationWorkItem\(buildContext\)/);
    assert.doesNotMatch(staticLoad, /addContactAoBatch\(/);
    assert.match(
        SOURCE,
        /function createStaticContactAoFinalizationWorkItem[\s\S]*?const outcome = task\.step\(\)[\s\S]*?return done \? 'done' : 'repeat'/,
    );
});

test('synchronous aggregate drain never waits on asynchronous shader completion', () => {
    const assemble = SOURCE.slice(
        SOURCE.indexOf('function assembleOvertureBuckets'),
        SOURCE.indexOf('// One assemble per completed tile'),
    );
    assert.match(assemble, /asyncShaders: frameBudgetMs !== Infinity/);
    assert.match(SOURCE, /assembleOvertureBuckets\(\)/);
});
