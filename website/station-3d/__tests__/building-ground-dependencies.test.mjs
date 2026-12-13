import test from 'node:test';
import assert from 'node:assert/strict';
import { createBuildingGroundDependencyCache } from '../core/building-ground-dependencies.js';
import {
    buildFoundationSkirtPositionsCooperative,
    composeFoundationGroundSampler,
} from '../core/foundation-skirt.js';

const collect = (iterator) => {
    const yields = [];
    let step = iterator.next();
    while (!step.done) {
        yields.push(step.value);
        step = iterator.next();
    }
    return { yields, result: step.value };
};

const recordCapture = (cache, key, samples) => {
    const capture = cache.begin(key);
    for (const sample of samples) capture.record(...sample);
    capture.seal();
    return capture;
};

const samples = [
    [0, 10, 0, 0, 2],
    [0, 10, 1, 0, 2],
    [1, 10, 0, 1, 8],
];

test('rigid footprint bases precede selective survey updates and distinguish absent evidence from zero', () => {
    const cache = createBuildingGroundDependencyCache({ checksPerStep: 1 });
    const tile = cache.begin('mixed');
    const survey = tile.foundation(0);
    survey.record(0, 10, 5, 0, 1);
    survey.binding = null;
    tile.recordFootprint(4, 0, 1.25);
    tile.recordFootprint(4, 1, 0);
    tile.record(0, 0, 9, 8, -2);
    tile.record(1, 0, 9, 8, NaN);
    tile.seal();
    const options = {
        sampleFootprint: (i, p) => { assert.equal(i, 4); return p === 0 ? 1.25 : 0; },
        sampleGround: x => x === 9 ? -2 : 1,
        sampleRoof: () => NaN,
    };
    assert.equal(collect(cache.checkSteps('mixed', options)).result, true);
    for (const change of [
        { sampleFootprint: (_, p) => p === 0 ? 1.25 : null },
        { sampleFootprint: (_, p) => p === 0 ? 1.250000001 : 0 },
        { sampleGround: () => -3 },
        { sampleRoof: () => -1 },
    ]) {
        assert.equal(collect(cache.checkSteps('mixed', { ...options, ...change,
            prepareFoundation: () => assert.fail('survey editing started before checking all rigid parts'),
            commitFoundations: () => assert.fail('partial commit'),
        })).result, false);
    }
    const pending = cache.checkSteps('mixed', options);
    assert.equal(pending.next().done, false);
    cache.delete('mixed');
    assert.equal(pending.next().value, null);
    assert.equal(cache.snapshot().bytes, 0);
});

test('a changing survey strip can publish beside a stable extrusion within the shared cap', () => {
    const cache = createBuildingGroundDependencyCache({ chunkSamples: 1, maxSamples: 3 });
    const tile = cache.begin('mixed');
    const survey = tile.foundation(0);
    survey.record(0, 10, 4, 5, 6);
    survey.binding = 'observed';
    tile.recordFootprint(1, 0, 7);
    tile.seal();
    const committed = [];
    const options = {
        sampleFootprint: () => 7, sampleGround: () => 5,
        *prepareFoundation(index, binding, next) {
            assert.equal(binding, 'observed');
            next.record(0, 10, 4, 5, 5);
            next.binding = 'updated';
            return index;
        },
        commitFoundations: updates => { committed.push(...updates); return true; },
    };
    assert.equal(collect(cache.checkSteps('mixed', options)).result, true);
    assert.equal(collect(cache.checkSteps('mixed', options)).result, true);
    assert.deepEqual(committed, [0]);
    assert.equal(cache.snapshot().retainedMixedTiles, 2);
    assert.equal(cache.snapshot().peakBytes, cache.snapshot().maxBytes);
    const other = cache.begin('overflow');
    other.recordFootprint(0, 0, 4);
    other.recordFootprint(0, 1, 4);
    other.seal();
    assert.equal(cache.has('overflow'), false);
    assert.equal(cache.has('mixed'), true);
    cache.clear();
    assert.equal(cache.snapshot().bytes, 0);
});

function trackedFoundations(cache) {
    const tile = cache.begin('tile');
    const a = tile.foundation(0), b = tile.foundation(1);
    // Feature jobs can interleave while they are being constructed.
    a.record(0, 10, 0, 0, 5);
    b.record(0, 10, 1, 0, 5);
    a.record(1, 10, 0, 0, NaN);
    a.binding = 'first';
    b.binding = null; // previously flat
    tile.seal();
}

test('only changed foundations are prepared, and follow-up checks use the new samples', () => {
    const cache = createBuildingGroundDependencyCache({ chunkSamples: 2, checksPerStep: 1 });
    trackedFoundations(cache);
    const prepared = [], commits = [];
    const options = {
        sampleGround: x => x ? 3 : 5,
        sampleRoof: () => NaN,
        *prepareFoundation(index, binding, next) {
            prepared.push([index, binding]);
            next.record(0, 10, index, 0, 3);
            next.record(1, 10, index, 0, NaN);
            next.binding = 'second';
            yield 'prepared';
            return index;
        },
        commitFoundations: updates => { commits.push(updates); return true; },
    };
    const bytes = cache.snapshot().bytes;
    assert.equal(collect(cache.checkSteps('tile', options)).result, true);
    assert.equal(collect(cache.checkSteps('tile', options)).result, true);
    assert.deepEqual(prepared, [[1, null]]);
    assert.deepEqual(commits, [[1]]);
    assert.equal(cache.snapshot().bytes, bytes);
    assert.equal(cache.snapshot().refreshedFoundations, 1);
    cache.clear();
    assert.equal(cache.snapshot().bytes, 0);
});

test('a large terrain change falls back without committing a partial batch or dropping old evidence', () => {
    const cache = createBuildingGroundDependencyCache();
    const tile = cache.begin('many');
    for (let i = 0; i < 65; i++) {
        const owner = tile.foundation(i);
        owner.record(0, 10, i, 0, 5);
        owner.binding = null;
    }
    tile.seal();
    const before = cache.snapshot().bytes;
    let prepared = 0;
    const check = cache.checkSteps('many', {
        sampleGround: () => 3,
        *prepareFoundation(index, binding, next) {
            prepared++;
            next.record(0, 10, index, 0, 3);
            next.binding = index;
            yield index;
            return index;
        },
        commitFoundations: () => assert.fail('an oversized batch cannot commit'),
    });
    assert.equal(collect(check).result, false);
    assert.equal(prepared, 64);
    assert.equal(cache.snapshot().bytes, before);
    assert.equal(collect(cache.checkSteps('many', { sampleGround: () => 5 })).result, true);
});

test('stale, cancelled, over-budget and rejected foundation updates leave the old samples intact', () => {
    for (const reason of ['stale', 'cancel', 'budget', 'reject', 'evict']) {
        const cache = createBuildingGroundDependencyCache({ chunkSamples: 2, maxSamples: reason === 'budget' ? 5 : 12 });
        trackedFoundations(cache);
        const bytes = cache.snapshot().bytes;
        let current = true, commits = 0;
        const check = cache.checkSteps('tile', {
            isCurrent: () => current, sampleGround: () => 4, sampleRoof: () => NaN,
            *prepareFoundation(index, binding, next) {
                next.record(0, 10, index, 0, 4);
                next.binding = binding;
                yield 'pending';
                return index;
            },
            commitFoundations: () => { commits++; return false; },
        });
        const step = check.next();
        if (reason === 'cancel') check.return();
        else {
            if (reason === 'stale') current = false;
            if (reason === 'evict') cache.delete('tile');
            assert.equal(step.done ? step.value : collect(check).result,
                ['stale', 'evict'].includes(reason) ? null : false, reason);
        }
        assert.equal(commits, Number(reason === 'reject'), reason);
        assert.equal(cache.snapshot().bytes, reason === 'evict' ? 0 : bytes, reason);
        if (reason !== 'evict') assert.equal(collect(cache.checkSteps('tile', {
            sampleGround: () => 5, sampleRoof: () => NaN,
        })).result, true, reason);
    }
});

test('equal inputs retain, while exact and null changes reject', () => {
    const cache = createBuildingGroundDependencyCache({ chunkSamples: 2, checksPerStep: 1 });
    recordCapture(cache, 'tile', samples);
    assert.equal(collect(cache.checkSteps('tile', {
        sampleGround: () => 2,
        sampleRoof: () => 8,
    })).result, true);
    assert.equal(collect(cache.checkSteps('tile', {
        sampleGround: (x) => (x === 1 ? 2.001 : 2),
        sampleRoof: () => 8,
    })).result, false);
    assert.equal(collect(cache.checkSteps('tile', {
        sampleGround: (x) => (x === 1 ? null : 2),
        sampleRoof: () => 8,
    })).result, false);
    recordCapture(cache, 'nan', [[0, 10, 0, 0, null]]);
    assert.equal(collect(cache.checkSteps('nan', {
        sampleGround: () => Number.NaN,
    })).result, false, 'null and NaN are distinct canonical samples');
});

test('checks yield and become stale when current flips after a yield', () => {
    const cache = createBuildingGroundDependencyCache({ chunkSamples: 2, checksPerStep: 1 });
    recordCapture(cache, 'tile', samples);
    let current = true;
    const iterator = cache.checkSteps('tile', {
        sampleGround: () => 2,
        sampleRoof: () => 8,
        isCurrent: () => current,
    });
    assert.deepEqual(iterator.next().value, {
        phase: 'building-ground-dependencies',
        checked: 1,
    });
    current = false;
    assert.equal(iterator.next().value, null);
});

test('successor survives old capture discard and five cycles release memory', () => {
    const cache = createBuildingGroundDependencyCache({ chunkSamples: 2 });
    for (let cycle = 0; cycle < 5; cycle++) {
        const old = cache.begin('tile');
        old.record(0, 10, 0, 0, 2);
        old.seal();
        const successor = cache.begin('tile');
        old.discard();
        successor.record(0, 10, 0, 0, 3);
        successor.seal();
        assert.equal(cache.has('tile'), true);
        assert.equal(collect(cache.checkSteps('tile', { sampleGround: () => 3 })).result, true);
        successor.discard();
    }
    assert.equal(cache.snapshot().bytes, 0);
});

test('global budget overflow releases only overflowing entry', () => {
    const cache = createBuildingGroundDependencyCache({ maxSamples: 6, chunkSamples: 2 });
    recordCapture(cache, 'kept', [[0, 10, 0, 0, 2], [0, 10, 1, 0, 2]]);
    const overflow = cache.begin('overflow');
    overflow.record(0, 10, 0, 0, 2);
    overflow.record(0, 10, 1, 0, 2);
    overflow.record(0, 10, 2, 0, 2);
    overflow.record(0, 10, 3, 0, 2);
    overflow.record(0, 10, 4, 0, 2);
    overflow.seal();
    assert.equal(cache.has('overflow'), false);
    assert.equal(cache.has('kept'), true);
    assert.equal(collect(cache.checkSteps('kept', { sampleGround: () => 2 })).result, true);
    assert.equal(cache.snapshot().bytes, 80);
});

test('real skirt callbacks can be captured and detect road and roof changes', () => {
    const segments = [
        { ax: 0, az: 0, bx: 4, bz: 0, normalX: 0, normalZ: 1 },
    ];
    const cache = createBuildingGroundDependencyCache({ checksPerStep: 1 });
    let roadHeight = -2;
    const terrain = (x) => (x < 2 ? -1 : 0);
    const sampler = composeFoundationGroundSampler({
        terrainAt: terrain,
        formationAts: [(x) => (x < 2 ? roadHeight : null)],
        topSceneY: 0,
    });
    const callbacks = [];
    const recordingSampler = (x, z) => {
        const value = sampler(x, z);
        callbacks.push({ x, z, value });
        return value;
    };
    const first = collect(buildFoundationSkirtPositionsCooperative(
        segments, 0, recordingSampler, { piecesPerStage: 1 },
    )).result;
    const capture = cache.begin('building');
    for (const { x, z, value } of callbacks) capture.record(0, 0, x, z, value);
    capture.seal();
    const same = collect(cache.checkSteps('building', {
        sampleGround: (x, z) => sampler(x, z),
    })).result;
    assert.equal(same, true);
    const unchanged = collect(buildFoundationSkirtPositionsCooperative(
        segments, 0, sampler, { piecesPerStage: 1 },
    )).result;
    assert.deepEqual(unchanged.positions, first.positions);

    roadHeight = -3;
    assert.equal(collect(cache.checkSteps('building', {
        sampleGround: (x, z) => sampler(x, z),
    })).result, false);
    const roadChanged = collect(buildFoundationSkirtPositionsCooperative(
        segments, 0, sampler, { piecesPerStage: 1 },
    )).result;
    assert.notDeepEqual(roadChanged.positions, first.positions);

    roadHeight = -2;
    let minimum = 0;
    const minimumSampler = composeFoundationGroundSampler({ terrainAt: () => -1, topSceneY: 0 });
    const minimumCapture = cache.begin('minimum');
    const minimumFirst = collect(buildFoundationSkirtPositionsCooperative(
        segments, 0, (x, z) => minimumCapture.record(0, 0, x, z, minimumSampler(x, z)), {
            piecesPerStage: 1,
            minimumBottomYAtLocal: (x, z) => minimumCapture.record(1, 0, x, z, minimum),
        },
    )).result;
    minimumCapture.seal();
    assert.equal(collect(cache.checkSteps('minimum', {
        sampleGround: () => -1, sampleRoof: () => minimum,
    })).result, true);
    minimum = -0.5;
    assert.equal(collect(cache.checkSteps('minimum', {
        sampleGround: () => -1, sampleRoof: () => minimum,
    })).result, false, 'the structural floor is a dependency even when ground height is unchanged');
    const minimumChanged = collect(buildFoundationSkirtPositionsCooperative(
        segments, 0, minimumSampler, {
            piecesPerStage: 1,
            minimumBottomYAtLocal: () => minimum,
        },
    )).result;
    assert.notDeepEqual(minimumChanged.positions, minimumFirst.positions);
});
