// Exercise the real queues and loading gate with deterministic clocks. These
// are admission/liveness contracts, not fake-clock performance measurements.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
    createFrameChunkQueue, FRAME_CHUNK_DEFER_ITEM, FRAME_CHUNK_REPEAT_ITEM, FRAME_CHUNK_WAIT_ITEM,
    frameChunkCanBatchGround, getFrameChunkSchedulerSnapshot, noteFrameChunkObserver, noteFrameChunkSceneWork,
    resetFrameChunkObserver, setFrameChunkSchedulerMode,
} from '../core/frame-chunk-queue.js';
import { beginWorldBuild, forceWorldReady, _resetWorldReady } from '../core/world-ready.js';

function frames(run) {
    const original = {
        performance: globalThis.performance,
        requestAnimationFrame: globalThis.requestAnimationFrame,
        cancelAnimationFrame: globalThis.cancelAnimationFrame,
    };
    let clock = 0;
    let id = 0;
    const callbacks = new Map();
    const queues = [];
    globalThis.performance = { now: () => clock };
    globalThis.requestAnimationFrame = cb => { callbacks.set(++id, cb); return id; };
    globalThis.cancelAnimationFrame = handle => callbacks.delete(handle);
    _resetWorldReady();
    resetFrameChunkObserver();
    setFrameChunkSchedulerMode('adaptive');
    noteFrameChunkObserver(0, 0);
    function flushCallbacks(reverse = false) {
        const batch = [...callbacks.values()];
        callbacks.clear();
        if (reverse) batch.reverse();
        batch.forEach(cb => cb());
        return getFrameChunkSchedulerSnapshot();
    }
    const env = {
        spend(ms) { clock += ms; },
        queue(label, workClass = 'near', costMs = 1, count = 30, frameBudgetMs = 4,
            workTier = 'default', workWeight = 1, criticalPath = false, buildDuringFlight = false,
            slowFlightBudgetMs, hasAgedVisibleWork = null, settledBudgetMs = null, buildDuringRailRide = false) {
            const queue = createFrameChunkQueue({
                label, workClass, workTier, workWeight, criticalPath, buildDuringFlight, buildDuringRailRide,
                preferAnimationFrame: true, frameBudgetMs, slowFlightBudgetMs, hasAgedVisibleWork, settledBudgetMs,
            });
            queues.push(queue);
            queue.enqueue(Array.from({ length: count }, (_, i) => i), () => { clock += costMs; });
            return queue;
        },
        repeat: flushCallbacks,
        next(ms = 40, reverse = false, options = {}) {
            clock += ms;
            noteFrameChunkObserver(0, 0, options);
            return flushCallbacks(reverse);
        },
    };
    try { run(env); } finally {
        queues.forEach(queue => queue.dispose());
        _resetWorldReady();
        resetFrameChunkObserver();
        setFrameChunkSchedulerMode(null);
        Object.assign(globalThis, original);
    }
}

test('an interactive stop charges the whole indivisible overrun and runs no sibling afterwards', () => frames(env => {
    env.queue('long-road', 'near', 20);
    env.queue('building', 'near', 1);
    env.queue('curb', 'near', 1);
    const first = env.next();
    assert.equal(first.phase, 'interactive');
    assert.equal(first.totalBudgetMs, 0.5);
    assert.equal(first.spentTotalMs, 20);
    assert.equal(first.chargedTotalMs, first.spentTotalMs);
    assert.deepEqual(first.queues.map(q => q.processedItems), [1, 0, 0]);
    // A long first queue must not consume every following frame's small slice.
    env.next();
    const third = env.next();
    assert.ok(third.queues.every(q => q.processedItems > 0));
}));

test('small interactive slices make progress across classes without stacking reservations', () => frames(env => {
    env.queue('delivery', 'delivery', 1);
    env.queue('road', 'near', 1);
    env.queue('building', 'near', 1);
    env.queue('actors', 'simulation', 1);
    env.queue('orientation', 'orientation', 1);
    for (let frame = 0; frame < 10; frame++) {
        const snapshot = env.next();
        assert.equal(snapshot.spentTotalMs, 1, 'one indivisible item uses up this frame');
        assert.equal(snapshot.chargedTotalMs, 1);
    }
    assert.ok(getFrameChunkSchedulerSnapshot().queues.every(q => q.processedItems >= 2));
}));

test('moving surface construction keeps three quarters of near work in either callback order', () => {
    for (const reverse of [false, true]) frames(env => {
        env.queue('ground', 'near', 0.5, 20, 6, 'surface');
        env.queue('buildings', 'near', 0.5, 20, 6);
        const snapshot = env.next(0, reverse);
        assert.equal(snapshot.classBudgets.near, 6);
        assert.equal(snapshot.spentByClass.near, 6);
        const ground = snapshot.queues.find(queue => queue.label === 'ground');
        const buildings = snapshot.queues.find(queue => queue.label === 'buildings');
        assert.equal(ground.workTier, 'surface');
        assert.equal(ground.processedItems, 9);
        assert.equal(buildings.processedItems, 3);
    });
});

test('aged visible work borrows at most 0.75 ms every 160 ms from continuously runnable ground', () => {
    for (const reverse of [false, true]) frames(env => {
        let eligible = false;
        env.queue('ground', 'near', 0.25, 1000, 6, 'surface', 12, true);
        env.queue('buildings', 'near', 0.25, 100, 6, 'default', 1, false, true, undefined,
            () => eligible);
        const turn = (ms, ground, buildings) => {
            noteFrameChunkSceneWork(0);
            const snapshot = env.next(ms, reverse);
            assert.deepEqual(snapshot.queues.map(q => q.processedItems), [ground, buildings]);
            assert.equal(snapshot.spentByClass.near, 6);
        };
        turn(0, 24, 0);
        eligible = true;
        turn(0, 45, 3);
        turn(153, 69, 3); // prior 6 ms of work plus 153 ms = 159 ms
        turn(0, 90, 6);
        eligible = false;
        turn(160, 114, 6);
    });
});

test('rail rides finish building tiles even when the remaining features have left the view', () => {
    for (const reverse of [false, true]) frames(env => {
        env.queue('ground', 'near', 0.25, 1000, 6, 'surface', 12, true);
        env.queue('buildings', 'near', 0.25, 100, 6, 'default', 1, false, true, undefined,
            () => false, null, true);
        env.queue('ordinary', 'near', 0.25, 100);
        const step = (ride = { routeRide: true }) => {
            noteFrameChunkSceneWork(5);
            const snapshot = env.next(10, reverse, ride);
            assert.equal(snapshot.spentByClass.near, 6);
            return snapshot.queues.map(q => q.processedItems);
        };
        assert.deepEqual(step(), [18, 6, 0]);
        assert.deepEqual(step(), [36, 12, 0]);
        assert.deepEqual(step({ walkMode: true }), [60, 12, 0], 'no extra turn after alighting');
        assert.deepEqual(step(), [78, 18, 0]);
        assert.deepEqual(step({}), [102, 18, 0], 'ordinary driving keeps the usual cadence');
    });
});

test('moving rail rides yield the extra building turn on a busy frame', () => frames(env => {
    env.queue('ground', 'near', 0.25, 1000, 6, 'surface', 12, true);
    env.queue('buildings', 'near', 0.25, 200, 6, 'default', 1, false, true, undefined, () => true, null, true);
    let stamp = 0;
    const step = sceneMs => {
        env.spend(16 - getFrameChunkSchedulerSnapshot().spentTotalMs);
        stamp += 16;
        noteFrameChunkObserver(stamp * 0.012, 0, { routeRide: true });
        noteFrameChunkSceneWork(sceneMs, stamp);
        const before = getFrameChunkSchedulerSnapshot().queues;
        const snapshot = env.repeat();
        return snapshot.queues.map((q, i) => q.processedItems - before[i].processedItems);
    };
    // Let the speed filter reach the transit band at 12 m/s.
    for (let frame = 0; frame < 20; frame++) step(5);
    assert.equal(getFrameChunkSchedulerSnapshot().motionState, 'transit');
    assert.deepEqual(step(5), [24, 8], '6 ms of ground and 2 ms of buildings');
    assert.deepEqual(step(23), [8, 0], 'all 2 ms of available time go to ground');
    assert.deepEqual(step(5), [24, 8]);
}));

test('limited headroom still rotates a denied visible turn without overspending', () => {
    for (const reverse of [false, true]) frames(env => {
        env.queue('ground', 'near', 0.25, 1000, 6, 'surface', 12, true);
        env.queue('buildings', 'near', 0.25, 100, 6, 'default', 1, false, true, undefined,
            () => true);
        let last = 0, turns = 0;
        for (let frame = 0; frame < 24; frame++) {
            const snapshot = env.next(40, reverse);
            assert.equal(snapshot.spentTotalMs, 0.5);
            const count = snapshot.queues[1].processedItems;
            if (count > last) turns++;
            last = count;
        }
        assert.ok(turns >= 4 && turns <= 6, 'progress without continuous sharing');
    });
});

test('a dependency-waiting consumer cannot take a turn alongside runnable ground', () => frames(env => {
    const buildings = env.queue('buildings', 'near', 0, 0, 6, 'default', 1, false, true, undefined,
        () => true);
    buildings.enqueue([1], () => FRAME_CHUNK_WAIT_ITEM);
    assert.equal(env.next(0).queues[0].processedItems, 1);
    env.queue('ground', 'near', 0.25, 1000, 6, 'surface', 12, true);
    for (let frame = 0; frame < 5; frame++) {
        noteFrameChunkSceneWork(0);
        const snapshot = env.next(200);
        assert.equal(snapshot.queues[0].processedItems, 1);
        assert.equal(snapshot.spentByClass.near, 6);
    }
}));

test('interactive queues divide one tier by declared work weight in either callback order', () => {
    for (const reverse of [false, true]) frames(env => {
        env.queue('ground-generation', 'near', 0.25, 100, 6, 'surface', 12);
        env.queue('road-sources', 'near', 0.25, 100, 6, 'surface', 1);
        const snapshot = env.next(0, reverse);
        const ground = snapshot.queues.find(queue => queue.label === 'ground-generation');
        const roads = snapshot.queues.find(queue => queue.label === 'road-sources');
        assert.equal(ground.workWeight, 12);
        assert.equal(roads.workWeight, 1);
        assert.ok(ground.processedItems >= 21, 'critical ground publication receives most of the 6 ms tier');
        assert.ok(roads.processedItems >= 1, 'the source queue retains a bounded live share');
        assert.ok(snapshot.spentByClass.near <= 6.25, 'weighted shares preserve the class ceiling');
    });
});

test('runnable critical ground owns near work, then releases it while dependency-waiting', () => {
    for (const reverse of [false, true]) frames(env => {
        let waiting = false;
        const ground = env.queue('ground-generation', 'near', 0, 0, 6, 'surface', 12, true);
        const roads = env.queue('road-sources', 'near', 0.25, 100, 6, 'surface');
        const buildings = env.queue('buildings', 'near', 0.25, 100, 6);
        ground.enqueue([1], () => {
            env.spend(0.25);
            return waiting ? FRAME_CHUNK_WAIT_ITEM : FRAME_CHUNK_REPEAT_ITEM;
        });
        let snapshot = env.next(0, reverse);
        const critical = snapshot.queues.find(queue => queue.label === 'ground-generation');
        assert.equal(critical.criticalPath, true);
        assert.ok(critical.processedItems >= 24, 'critical publication receives the complete near allowance');
        assert.equal(snapshot.queues.find(queue => queue.label === 'road-sources').processedItems, 0);
        assert.equal(snapshot.queues.find(queue => queue.label === 'buildings').processedItems, 0);

        waiting = true;
        snapshot = env.next(0, reverse);
        const waitingProcessed = snapshot.queues.find(queue => queue.label === 'ground-generation').processedItems;
        snapshot = env.next(0, reverse);
        assert.ok(snapshot.queues.find(queue => queue.label === 'ground-generation').processedItems
            <= waitingProcessed + 1, 'an explicit dependency wait retains only its bounded readiness probe');
        assert.ok(snapshot.queues.find(queue => queue.label === 'road-sources').processedItems > 0);
    });
});

test('flight construction shares ground frames without taking the surface reservation', () => {
    for (const reverse of [false, true]) frames(env => {
        env.queue('ground', 'near', 0.25, 100, 6, 'surface', 12, true);
        env.queue('buildings', 'near', 0.25, 100, 6, 'default', 1, false, true);
        env.queue('ordinary', 'near', 0.25, 100);
        const totals = airborneWalk => env.next(0, reverse, { airborneWalk }).queues.map(q => q.processedItems);
        assert.deepEqual(totals(true), [24, 8, 0]);
        assert.deepEqual(totals(false), [48, 8, 0]);
    });
});

test('buffering a larger ground group requires a settled view outside route and landing work', () => {
    frames(env => {
        noteFrameChunkObserver(0, 0, { viewHeadingDeg: 0 });
        assert.equal(frameChunkCanBatchGround(), true);
        noteFrameChunkObserver(0, 0, { viewHeadingDeg: 20 });
        assert.equal(frameChunkCanBatchGround(), false);
        env.spend(1000);
        noteFrameChunkObserver(0, 0, { routeRide: true });
        assert.equal(frameChunkCanBatchGround(), false);
        noteFrameChunkObserver(0, 0, { walkMode: true, airborneWalk: true, flightApproach: true });
        assert.equal(frameChunkCanBatchGround(), false);
        noteFrameChunkObserver(0, 0, { walkMode: true });
        assert.equal(frameChunkCanBatchGround(), false, 'landing support still takes priority');
        env.spend(13000);
        noteFrameChunkObserver(0, 0, { walkMode: true });
        assert.equal(frameChunkCanBatchGround(), true);
        setFrameChunkSchedulerMode('legacy');
        assert.equal(frameChunkCanBatchGround(), false);
    });
});

test('settled slow frames use spare CPU without taking the moving ground reservation', () => {
    for (const reverse of [false, true]) frames(env => {
        env.queue('ground', 'near', 0.25, 3000, 6, 'surface', 12, true, false, 9, null, 12);
        env.queue('buildings', 'near', 0.25, 3000, 5, 'default', 1, false, true, null, null, 10);
        env.queue('unrelated', 'near', 0.25, 200);
        let stamp = 0;
        const step = (ms, cpu = 7, options = {}, x = 0) => {
            env.spend(ms - getFrameChunkSchedulerSnapshot().spentTotalMs);
            noteFrameChunkObserver(x, 0, { viewHeadingDeg: 0, ...options });
            noteFrameChunkSceneWork(cpu, stamp += ms);
            const before = getFrameChunkSchedulerSnapshot().queues;
            const result = env.repeat(reverse);
            assert.ok(result.spentTotalMs + cpu <= (ms >= 48 ? 32 : 25));
            return result.queues.map((q, i) => q.processedItems - before[i].processedItems);
        };
        const normal = [24, 0, 0], spare = [36, 12, 0];
        for (let i = 0; i < 10; i++) assert.deepEqual(step(16), normal);
        for (let i = 0; i < 5; i++) assert.deepEqual(step(40), normal);
        assert.deepEqual(step(40), spare);
        assert.deepEqual(step(40, 16), [24, 8, 0], 'only two spare milliseconds');
        assert.equal(step(40, 22).reduce((a, b) => a + b), 12, 'tight frame');
        for (let i = 0; i < 5; i++) assert.deepEqual(step(50), spare);
        assert.deepEqual(step(50, 15), [48, 16, 0], 'use up to 16 ms only after sustained long frames');
        assert.deepEqual(step(50, 23), [24, 8, 0], 'shrink with measured CPU cost');
        assert.equal(step(50, 24).reduce((a, b) => a + b), 4, 'CPU spike restores original ceiling');
        assert.deepEqual(step(40), spare, 'faster cadence immediately lowers the ceiling');
        assert.deepEqual(step(1000), normal, 'tab suspension');
        for (let i = 0; i < 6; i++) step(40);
        assert.deepEqual(step(40), spare);
        assert.deepEqual(step(40, 7, { viewHeadingDeg: 20 }), normal, 'pan');
        for (let i = 0; i < 18; i++) step(40);
        assert.deepEqual(step(40), spare);
        assert.deepEqual(step(40, 7, { routeRide: true }), normal, 'scheduled ride');
        for (let i = 0; i < 7; i++) step(40);
        assert.deepEqual(step(40), spare);
        assert.equal(step(40, 7, {}, 2)[1], 0, 'motion restores the moving policy immediately');
    });
});

test('sustained 30 Hz flight spends spare time on ground and buildings in either callback order', () => {
    for (const reverse of [false, true]) frames(env => {
        env.queue('ground', 'near', 0.25, 2000, 6, 'surface', 12, true, false, 9);
        env.queue('buildings', 'near', 0.25, 2000, 5, 'default', 1, false, true);
        env.queue('ordinary', 'near', 1, 100);
        let stamp = 0;
        const air = { walkMode: true, airborneWalk: true, flightApproach: true };
        const step = (ms, sceneMs = 5, options = air) => {
            env.spend(ms - getFrameChunkSchedulerSnapshot().spentTotalMs);
            noteFrameChunkObserver(0, 0, options);
            noteFrameChunkSceneWork(sceneMs, stamp += ms);
            const before = getFrameChunkSchedulerSnapshot().queues;
            return env.repeat(reverse).queues.map((q, i) => q.processedItems - before[i].processedItems);
        };
        const normal = [24, 8, 0], slow = [36, 12, 0];
        for (let i = 0; i < 10; i++) assert.deepEqual(step(16), normal);
        assert.deepEqual(step(33), normal, 'one missed refresh');
        assert.deepEqual(step(16), normal);
        for (let i = 0; i < 10; i++) step(33);
        assert.deepEqual(step(33), slow);
        assert.deepEqual(step(33, 5, { walkMode: true }), slow);
        assert.deepEqual(step(16), normal, 'fast display resumes');
        for (let i = 0; i < 10; i++) step(33);
        assert.deepEqual(step(33), slow);
        assert.deepEqual(step(1000), normal, 'suspended tab');
        for (let i = 0; i < 10; i++) step(33);
        assert.deepEqual(step(33, 22).reduce((a, b) => a + b), 12, '3 ms left in a busy frame');
        assert.deepEqual(step(33, 5, { routeRide: true }), [24, 0, 0]);
        assert.deepEqual(step(33), normal);
    });
});

test('moving flight limits borrowing on short frames and restores it on landing', () => frames(env => {
    env.queue('buildings', 'near', 0.25, 1000, 5, 'default', 1, false, true);
    let stamp = 0;
    const step = (ms, airborneWalk = true) => {
        env.spend(ms - getFrameChunkSchedulerSnapshot().spentTotalMs);
        stamp += ms;
        noteFrameChunkObserver(stamp * 0.025, 0, { walkMode: true, airborneWalk });
        noteFrameChunkSceneWork(5, stamp);
        return env.repeat().spentByClass.near;
    };
    for (let i = 0; i < 12; i++) step(16);
    assert.equal(step(16), 2, 'leave time for rendering when the surface queue is idle');
    assert.equal(step(33), 5, 'fewer callbacks must still deliver enough work');
    assert.equal(step(16), 2);
    assert.equal(step(16, false), 4, 'ordinary transit budget after landing');
    resetFrameChunkObserver();
    assert.equal(step(16, false), 5);
}));

test('moving flight can deliver and prepare equal work per second at half the refresh rate', () => {
    for (const interval of [16, 32]) frames(env => {
        env.queue('ground', 'near', 0.25, 3000, 6, 'surface', 12, true, false, 9);
        env.queue('buildings', 'near', 0.25, 3000, 5, 'default', 1, false, true);
        env.queue('delivery', 'delivery', 0.25, 3000, 1);
        let stamp = 0;
        const fly = duration => {
            const end = stamp + duration;
            while (stamp < end) {
                env.spend(interval - getFrameChunkSchedulerSnapshot().spentTotalMs);
                stamp += interval;
                noteFrameChunkObserver(stamp * 0.02, 0, { walkMode: true, airborneWalk: true });
                noteFrameChunkSceneWork(5, stamp);
                env.repeat();
            }
            return getFrameChunkSchedulerSnapshot().queues.map(q => q.processedItems);
        };
        const warm = fly(480);
        const delta = fly(960).map((count, i) => count - warm[i]);
        assert.deepEqual(delta, [1080, 360, 120]);
    });
});

test('slow flight needs fresh spare frames after overruns, loading, missing stamps and resets', () => frames(env => {
    let stamp = 0;
    const step = (scene = 5, stamped = true) => {
        env.spend(33 - getFrameChunkSchedulerSnapshot().spentTotalMs);
        noteFrameChunkObserver(0, 0, { walkMode: true, airborneWalk: true });
        stamp += 33;
        noteFrameChunkSceneWork(scene, stamped ? stamp : undefined);
        return env.repeat().classBudgets.near;
    };
    const qualify = () => {
        for (let i = 0; i < 6; i++) step();
        assert.equal(step(), 12);
    };
    for (let i = 0; i < 10; i++) assert.equal(step(14), 8);
    qualify();
    env.queue('overrun', 'near', 23, 1);
    assert.equal(step(), 12);
    assert.equal(step(), 8);
    qualify();
    assert.equal(step(5, false), 8);
    qualify();
    beginWorldBuild();
    assert.equal(step(), 32);
    forceWorldReady();
    assert.equal(step(), 8);
    qualify();
    resetFrameChunkObserver();
    assert.equal(step(), 8);
}));

test('a flight approach retains the split briefly on foot and never carries into another mode', () => {
    for (const reverse of [false, true]) frames(env => {
        env.queue('ground', 'near', 0.25, 300, 6, 'surface', 12, true);
        env.queue('buildings', 'near', 0.25, 300, 6, 'default', 1, false, true);
        const next = (ms, options = {}) => {
            noteFrameChunkSceneWork(3);
            return env.next(ms, reverse, { walkMode: true, ...options }).queues.map(q => q.processedItems);
        };
        const approach = { airborneWalk: true, flightApproach: true };
        assert.deepEqual(next(0, approach), [24, 8]);
        assert.deepEqual(next(10), [48, 16]);
        env.spend(12001);
        assert.deepEqual(next(0), [72, 24], 'a slow ground pass still shares while both queues need it');
        env.spend(12001);
        assert.deepEqual(next(0), [96, 24]);
        assert.deepEqual(next(0, approach), [120, 32]);
        assert.deepEqual(next(0, { walkMode: false }), [144, 32]);
        assert.deepEqual(next(0), [168, 32]);
    });
});

test('a landing without competing construction immediately uses the ordinary budget', () => frames(env => {
    env.queue('ground', 'near', 0.25, 100, 6, 'surface', 12, true);
    env.next(0, false, { airborneWalk: true, flightApproach: true, walkMode: true });
    const snapshot = env.next(0, false, { walkMode: true });
    assert.equal(snapshot.totalBudgetMs, 10);
    assert.equal(snapshot.spentByClass.near, 6);
}));

test('ordinary near work borrows the whole allowance when surface construction is idle', () => frames(env => {
    env.queue('buildings', 'near', 1, 20, 6);
    const snapshot = env.next(0);
    assert.equal(snapshot.spentByClass.near, 6);
    assert.equal(snapshot.queues[0].processedItems, 6);
}));

test('the real loading gate retains catch-up, then protects the very next interactive flush', () => frames(env => {
    beginWorldBuild();
    env.queue('loading-road', 'near', 1, 100);
    let snapshot = env.next();
    assert.equal(snapshot.phase, 'loading');
    assert.equal(snapshot.totalBudgetMs, 20);
    assert.equal(snapshot.spentByClass.near, 20);
    forceWorldReady();
    snapshot = env.next();
    assert.equal(snapshot.phase, 'interactive');
    assert.equal(snapshot.totalBudgetMs, 0.5);
    assert.equal(snapshot.spentTotalMs, 1);
}));

test('loading overruns are real costs too, not a reason to run all other queues', () => frames(env => {
    beginWorldBuild();
    env.queue('loading-road', 'near', 70);
    env.queue('loading-building', 'near', 5);
    const snapshot = env.next();
    assert.equal(snapshot.spentTotalMs, 70);
    assert.equal(snapshot.chargedTotalMs, 70);
    assert.deepEqual(snapshot.queues.map(q => q.processedItems), [1, 0]);
}));

test('far liveness cannot run after a near overrun, but gets a turn in a fresh frame', () => frames(env => {
    env.queue('near', 'near', 20);
    env.queue('far', 'far', 3);
    for (let frame = 0; frame < 20; frame++) {
        const snapshot = env.next();
        assert.ok(snapshot.spentTotalMs === 20 || snapshot.spentTotalMs === 3,
            'far must not append work to an already-overdrawn frame');
        assert.equal(snapshot.chargedTotalMs, snapshot.spentTotalMs);
    }
    assert.ok(getFrameChunkSchedulerSnapshot().queues.find(q => q.label === 'far').processedItems > 0,
        'a shared deadline must not regress skyline liveness');
}));

test('deferred waiter does not deny its runnable ground owner on later frames', () => frames(env => {
    let groundSteps = 0;
    // Registration and browser callback order can differ in a running world.
    const buildings = env.queue('buildings', 'near', 0, 0, 6);
    const ground = env.queue('ground', 'near', 0, 0, 6);
    ground.enqueue([1], () => { env.spend(0.1); groundSteps++; return FRAME_CHUNK_REPEAT_ITEM; });
    buildings.enqueue([1], () => { env.spend(0.01); return FRAME_CHUNK_DEFER_ITEM; });
    for (let frame = 0; frame < 10; frame++) {
        const before = groundSteps;
        env.spend(25);
        noteFrameChunkSceneWork(12);
        const snapshot = env.next(0);
        assert.ok(groundSteps > before, `ground must progress on frame ${frame + 1}`);
        assert.equal(snapshot.totalBudgetMs, 10);
        assert.ok(snapshot.spentByClass.near <= 6.11, 'retain the class cap plus one indivisible item');
        assert.ok(snapshot.spentTotalMs <= 10.11, 'retain the aggregate cap plus one indivisible item');
    }
}));

test('an all-waiting sibling lends its unused budget and resumes when the dependency resolves', () => {
    for (const waiterFirst of [true, false]) frames(env => {
        let released = false;
        let ownerSteps = 0;
        let waiterSteps = 0;
        const waiter = () => {
            env.spend(.01);
            if (!released) return FRAME_CHUNK_WAIT_ITEM;
            waiterSteps++;
            return FRAME_CHUNK_REPEAT_ITEM;
        };
        const owner = () => { env.spend(.1); ownerSteps++; return FRAME_CHUNK_REPEAT_ITEM; };
        const waiterQueue = env.queue('dependency-waiter', 'near', 0, 0, 6);
        const ownerQueue = env.queue('ground-owner', 'near', 0, 0, 6);
        const enqueueWaiter = () => waiterQueue.enqueue([1], waiter);
        const enqueueOwner = () => ownerQueue.enqueue([1], owner);
        if (waiterFirst) { enqueueWaiter(); enqueueOwner(); } else { enqueueOwner(); enqueueWaiter(); }
        const advance = () => {
            env.spend(25); noteFrameChunkSceneWork(12);
            const snapshot = env.next(0);
            assert.equal(snapshot.classBudgets.near, 6);
            assert.ok(snapshot.spentTotalMs <= snapshot.totalBudgetMs + .11,
                'deferred sibling must not breach aggregate budget');
            assert.ok(snapshot.spentByClass.near <= snapshot.classBudgets.near + .11,
                'deferred sibling must not breach near class budget');
        };
        advance(); // First probe discovers the dependency wait.
        for (let frame = 0; frame < 5; frame++) {
            const before = ownerSteps;
            advance();
            assert.ok(ownerSteps - before >= 55,
                `owner uses available near budget, order ${waiterFirst}, frame ${frame + 1}`);
        }
        released = true;
        const before = ownerSteps;
        for (let frame = 0; frame < 4; frame++) advance();
        assert.ok(waiterSteps > 20, 'the resumed sibling receives runnable work budget');
        assert.ok(ownerSteps > before + 20, 'the owner remains live after its sibling resumes');
    });
});

test('a next-frame yield retains its work share instead of becoming a dependency probe', () => frames(env => {
    let ownerSteps = 0, yieldSteps = 0;
    const yielding = env.queue('next-frame-stage', 'near', 0, 0, 6);
    const owner = env.queue('other-owner', 'near', 0, 0, 6);
    yielding.enqueue([1], () => { env.spend(.01); yieldSteps++; return FRAME_CHUNK_DEFER_ITEM; });
    owner.enqueue([1], () => { env.spend(.1); ownerSteps++; return FRAME_CHUNK_REPEAT_ITEM; });
    for (let frame = 0; frame < 5; frame++) {
        env.spend(25); noteFrameChunkSceneWork(12);
        const before = ownerSteps;
        const snapshot = env.next(0);
        assert.equal(yieldSteps, frame + 1, 'retry the frame stage exactly once per frame');
        assert.ok(ownerSteps - before >= 29 && ownerSteps - before <= 31,
            'the other owner keeps its half share while the paced producer remains runnable');
        assert.ok(snapshot.spentByClass.near <= 6.11);
    }
}));

test('a defer to repeat transition clears defer summaries while remaining pending', () => frames(env => {
    let calls = 0;
    const queue = env.queue('buildings-transition', 'near', 0, 0);
    queue.enqueue([1], () => {
        env.spend(0.1);
        return ++calls === 1 ? FRAME_CHUNK_DEFER_ITEM : FRAME_CHUNK_REPEAT_ITEM;
    });
    const first = env.next().queues.find(item => item.label === 'buildings-transition');
    assert.equal(first.deferring.length, 1);
    assert.equal(first.deferring[0].count, 1);
    const next = env.next().queues.find(item => item.label === 'buildings-transition');
    assert.ok(calls > 1, 'the same semantic item resumed CPU work');
    assert.equal(next.pendingItems, 1);
    assert.deepEqual(next.deferring, []);
}));

test('runnable queues use their whole class allowance in either callback order', () => {
    for (const reverse of [false, true]) frames(env => {
        env.queue('near-a', 'near', 1, 20, 6);
        env.queue('near-b', 'near', 1, 20, 6);
        const snapshot = env.next(0, reverse);
        assert.equal(snapshot.spentByClass.near, 6);
        assert.equal(snapshot.chargedByClass.near, 6);
        assert.deepEqual(snapshot.queues.map(queue => queue.processedItems), [3, 3]);
    });
});

test('a low-cap sibling lends its unused reservation in either callback order', () => {
    for (const reverse of [false, true]) frames(env => {
        env.queue('near-low', 'near', 1, 20, 1);
        env.queue('near-main', 'near', 1, 20, 6);
        const snapshot = env.next(0, reverse);
        assert.equal(snapshot.spentByClass.near, 6);
        assert.deepEqual(snapshot.queues.map(queue => queue.processedItems), [1, 5]);
    });
});

test('a repeated callback cannot reclaim its spent per-frame allowance', () => frames(env => {
    env.queue('near', 'near', 1, 20, 2);
    const first = env.next(0);
    assert.equal(first.spentByClass.near, 2);
    assert.equal(first.queues[0].processedItems, 2);
    const repeated = env.repeat();
    assert.equal(repeated.spentByClass.near, 2);
    assert.equal(repeated.queues[0].processedItems, 2);
    const next = env.next(10);
    assert.equal(next.spentByClass.near, 2);
    assert.equal(next.queues[0].processedItems, 4);
}));
