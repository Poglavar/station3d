// A train ride gets a larger near slice and some far work at transit and fast speed, so
// its surroundings keep up; car driving, stops, loading and bakes keep their own budgets.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { adaptiveFrameWorkBudget } from '../core/frame-work-policy.js';

const budget = (options) => adaptiveFrameWorkBudget({ sceneWorkMs: 5, ...options }).classBudgets;

test('the cab selects the ride budget on tram tracks and trains, and releases it on foot', () => {
    const source = readFileSync(new URL('../modes/cab.js', import.meta.url), 'utf8');
    const start = source.indexOf('noteFrameChunkObserver(local.x, local.z, {');
    const closing = '\n    });';
    const end = source.indexOf(closing, start);
    assert.ok(start >= 0 && end > start);
    const observe = runInNewContext(`cabState => ${source.slice(start, end + closing.length)}`, {
        local: { x: 0, z: 0 }, status: {}, pose: {},
        sessionCapabilityEnabled: () => false, SESSION_CAPABILITY: {},
        noteFrameChunkObserver: (_x, _z, options) => options.routeRide,
    });
    assert.equal(observe({ driverGraph: {}, isTrainSession: false }), true, 'tram');
    assert.equal(observe({ isTrainSession: true }), true, 'train');
    assert.equal(observe({ driverGraph: {}, walkMode: {} }), false, 'walking near tracks');
    assert.equal(observe({ isTrainSession: true, walkMode: {} }), false, 'left a train');
    assert.equal(observe({}), false, 'ordinary road travel');
});

test('a moving train ride builds near and far more than a car at the same speed', () => {
    for (const motionState of ['transit', 'fast']) {
        const ride = budget({ motionState, routeRide: true });
        const car = budget({ motionState });
        assert.equal(ride.near, 8);
        assert.equal(ride.far, 1);
        assert.equal(car.near, 4);
        assert.equal(car.far, 0);
        assert.equal(ride.delivery, car.delivery);
    }
});

test('a train at a stop, loading, or a bake is unaffected by the ride flag', () => {
    for (const motionState of ['stationary', 'slow']) {
        assert.deepEqual(budget({ motionState, routeRide: true }), budget({ motionState }));
    }
    assert.deepEqual(budget({ motionState: 'transit', routeRide: true, loading: true }), budget({ motionState: 'transit', loading: true }));
    assert.deepEqual(budget({ motionState: 'transit', routeRide: true, offlineCompile: true }),
        budget({ motionState: 'transit', offlineCompile: true }));
});

test('the frame ceiling still bounds the ride budget', () => {
    const tight = adaptiveFrameWorkBudget({ motionState: 'transit', routeRide: true, sceneWorkMs: 22 });
    assert.ok(tight.totalBudgetMs <= 25 - 22 + 1e-9);
});
