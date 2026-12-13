// Separate active decor work from frame waits, including cancellation at the yield.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { groundPaintOwnerReplacementsSteps } from '../core/ground-paint-owner-set.js';
import { createVegetationRefresh } from '../core/decor-vegetation.js';

function fixture({ workMs = .75, cancelOnFrame = false } = {}) {
    const source = readFileSync(new URL('../world/decor.js', import.meta.url), 'utf8');
    const names = ['nowMs', 'nextAnimationFrame', 'resetBuildYieldState', 'createBuildYieldState',
        'resetBuildStepClockBeforeContinuation', 'decorFrameWait', 'waitForDecorFrame',
        'maybeYieldBuild', 'prepareGreeneryPaint', 'buildTreesGroup', 'buildHedgesGroup'];
    const functions = names.map(name => {
        const pattern = new RegExp(`^(?:async )?function ${name}\\(`, 'm');
        const start = source.search(pattern);
        assert.ok(start >= 0, `production ${name} exists`);
        return source.slice(start, source.indexOf('\n}', start) + 2);
    }).join('\n');
    let now = 0, frames = 0, current = true, finalized = false;
    const reports = [], max = new Map(), paint = {};
    const context = {
        performance: { now: () => now }, queueMicrotask,
        requestAnimationFrame(callback) {
            frames++;
            now += 100; // wait wall time; no construction CPU work
            if (cancelOnFrame) current = false;
            queueMicrotask(callback);
        },
        DECOR_BUILD_BUDGET_MS: 2,
        frameChunkWorkShouldPauseForMovement: () => false,
        reportOutOfLoopWork: (label, ms) => reports.push({ label, ms }),
        decorStepMax: max, groundPaintOwnerReplacementsSteps,
        createVegetationRefresh, treesGroup: null, hedgesGroup: null, terrainReference: null,
        EMPTY_GROUND_PAINT_OWNERS: Object.freeze([]),
    };
    runInNewContext(functions + '\nglobalThis.prepare = prepareGreeneryPaint;', context);
    const group = { userData: { groundPaintOwners: Object.freeze([{ bucketKey: 'fixture', owner: 'one' }]) } };
    const owner = {
        *prepareReplacementsSteps() {
            try {
                now += workMs;
                yield { phase: 'gpu-start', deferFrame: true };
                now += .5;
                yield { phase: 'cpu-resume' };
                return paint;
            } finally { finalized = true; }
        },
    };
    return { reports, max, paint, context, step: ms => { now += ms; },
        prepare: () => context.prepare(group, owner, null, () => current),
        frames: () => frames, finalized: () => finalized };
}

test('cheap instance steps stay synchronous and a budget crossing waits and rechecks the generation', async () => {
    const f = fixture({ cancelOnFrame: true });
    const state = f.context.createBuildYieldState();
    const visit = () => f.context.decorFrameWait(state, () => f.frames() > 0, 'trees');
    for (let i = 0; i < 15; i++) {
        f.step(.125);
        assert.equal(visit(), null);
    }
    assert.equal(f.frames(), 0);
    f.step(.125);
    assert.equal(await visit(), false);
    assert.equal(f.frames(), 1);
    assert.deepEqual(f.reports, [{ label: 'decor:trees', ms: 2 }]);
    assert.equal(state.cpuSliceMs, 0);
});

test('a movement pause preempts even an inexpensive placement and excludes suspended time', async () => {
    const f = fixture();
    const state = f.context.createBuildYieldState();
    f.context.frameChunkWorkShouldPauseForMovement = () => f.frames() < 3;
    const visit = () => f.context.decorFrameWait(state, () => false, 'trees');
    f.step(.25);
    assert.equal(await visit(), true);
    assert.equal(f.frames(), 3);
    f.step(.5);
    assert.equal(visit(), null);
    assert.equal(state.cpuSliceMs, .5);
    assert.equal(f.max.get('trees'), .5);
    assert.deepEqual(f.reports, []);
});

test('a different builder running between frame wakeup and tree continuation is not tree CPU', async () => {
    const f = fixture();
    let frames = 0, probes = 0;
    Object.assign(f.context, {
        requestAnimationFrame(wake) {
            frames++;
            queueMicrotask(() => {
                wake();
                // The inner wait resolves, then another queued job runs
                // before the vegetation loop can actually resume.
                queueMicrotask(() => f.step(236));
            });
        },
        radiusBounds: () => ({}), querySpatialIndex: entries => entries,
        geoToLocal: x => ({ x, z: 0 }), standsOnOrOverCorridor: () => false,
        treeShapeDimensions: () => ({ trunkHeightM: 1, crownRadiusM: 1 }),
        terrainBaseY() { f.step(++probes === 1 ? 2 : .25); return null; },
    });
    const rows = Array.from({ length: 4 }, () => ({ lng: 1, lat: 1, osmH: 5 }));
    await f.context.buildTreesGroup(rows, 0, 0, 0, 0, () => false);
    assert.equal(probes, 4);
    assert.equal(f.max.get('trees'), 2);
    assert.equal(frames, 1);
});

test('rejected trees and long hedge segments both yield inside the candidate scan', async () => {
    for (const kind of ['trees', 'hedges']) {
        const f = fixture({ cancelOnFrame: true });
        let probes = 0;
        const probe = () => { probes++; f.step(1); return null; };
        Object.assign(f.context, {
            radiusBounds: () => ({}), querySpatialIndex: entries => entries,
            geoToLocal: x => ({ x, z: 0 }), standsOnOrOverCorridor: () => false,
            treeShapeDimensions: () => ({ trunkHeightM: 1, crownRadiusM: 1 }),
            terrainBaseY: probe, HEDGE_MODULE_GAP_M: .1, HEDGE_MODULE_TARGET_LENGTH_M: 1,
        });
        const trees = Array.from({ length: 10 }, () => ({ lng: 1, lat: 1, osmH: 5 }));
        const hedge = [{ coords: [[0, 0], [1000, 0]] }];
        const build = kind === 'trees' ? f.context.buildTreesGroup : f.context.buildHedgesGroup;
        assert.equal(await build(kind === 'trees' ? trees : hedge, 0, 0, 0, 0, () => f.frames() > 0), null);
        assert.equal(probes, 2, kind);
        assert.equal(f.frames(), 1);
    }
});

test('a required paint frame wait is excluded from CPU cost and does not force a second wait', async () => {
    const f = fixture();
    assert.equal((await f.prepare()).paint, f.paint);
    assert.equal(f.frames(), 1, 'one GPU frame deferral must not consume two frames');
    assert.equal(f.max.get('greenery:paint-publication'), .75);
    assert.equal(f.reports.reduce((total, row) => total + row.ms, 0), .75);
    assert.equal(f.finalized(), true);
});

test('an expensive paint step is still reported before its forced frame yield', async () => {
    const f = fixture({ workMs: 8 });
    await f.prepare();
    assert.equal(f.frames(), 1);
    assert.equal(f.max.get('greenery:paint-publication'), 8);
    assert.equal(f.reports.reduce((total, row) => total + row.ms, 0), 8);
});

test('cancellation during a paint frame wait closes its detached generator', async () => {
    const f = fixture({ cancelOnFrame: true });
    assert.equal(await f.prepare(), null);
    assert.equal(f.frames(), 1);
    assert.equal(f.finalized(), true);
});
