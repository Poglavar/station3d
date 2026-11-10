// Verifies independent Station3D layers survive sibling failures and recover in place.
// A session layer is shared by every session; these tests pin how its starts hand over between sessions.
import test from 'node:test';
import assert from 'node:assert/strict';

import { createLayerStartupCoordinator } from '../core/layer-startup.js';

test('one failed layer does not block later layers and retries to recovery', async () => {
    const fragile = { name: 'fragile' };
    const healthy = { name: 'healthy' };
    let now = 0;
    let fragileAttempts = 0;
    const active = [];
    const failures = [];
    const recoveries = [];
    const cleanups = [];
    const coordinator = createLayerStartupCoordinator({
        now: () => now,
        retryBaseMs: 100,
        retryMaxMs: 100,
        begin: async (entry) => {
            if (entry === fragile && ++fragileAttempts === 1) {
                throw new Error('terrain unavailable');
            }
        },
        cleanup: async (entry, error) => {
            cleanups.push({ entry, error });
        },
        onActive: entry => active.push(entry),
        onFailure: (entry, error) => failures.push({ entry, error }),
        onRecovery: entry => recoveries.push(entry),
    });

    const [fragileStarted, healthyStarted] = await Promise.all([
        coordinator.start(fragile),
        coordinator.start(healthy),
    ]);
    assert.equal(fragileStarted, false);
    assert.equal(healthyStarted, true);
    assert.deepEqual(active, [healthy]);
    assert.equal(failures.length, 1);
    assert.equal(cleanups.length, 1);
    assert.deepEqual(coordinator.getSnapshot(), {
        loaded: 1,
        pending: 0,
        retrying: 1,
        failed: 1,
    });

    now = 99;
    coordinator.tick();
    await Promise.resolve();
    assert.equal(fragileAttempts, 1);

    now = 100;
    coordinator.tick();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(fragileAttempts, 2);
    assert.deepEqual(recoveries, [fragile]);
    assert.deepEqual(active, [healthy, fragile]);
    assert.deepEqual(coordinator.getSnapshot(), {
        loaded: 2,
        pending: 0,
        retrying: 0,
        failed: 0,
    });

    coordinator.dispose();
});

test('a layer that finishes after disposal is cleaned up instead of activated', async () => {
    const entry = { name: 'late' };
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const active = [];
    const cleanups = [];
    const coordinator = createLayerStartupCoordinator({
        begin: async () => gate,
        cleanup: async layer => cleanups.push(layer),
        onActive: layer => active.push(layer),
    });

    const start = coordinator.start(entry);
    coordinator.dispose();
    release();
    assert.equal(await start, false);
    assert.deepEqual(active, []);
    assert.deepEqual(cleanups, [entry]);
});

// A singleton layer in the style of the world layers: one live session at a
// time, a generation that endSession bumps, and a begin that can be held open.
function createSharedLayer() {
    let generation = 0;
    const gates = new Map();
    const layer = {
        live: null,
        begins: [],
        hold(id) {
            let release;
            gates.set(id, new Promise((resolve) => { release = resolve; }));
            return release;
        },
        async beginSession(id) {
            layer.begins.push(id);
            const mine = ++generation;
            if (gates.has(id)) await gates.get(id);
            if (mine !== generation) return;
            layer.live = id;
        },
        endSession() {
            generation += 1;
            layer.live = null;
        },
    };
    return layer;
}

function createSession(id, sessions) {
    return createLayerStartupCoordinator({
        begin: entry => entry.layer.beginSession(id),
        cleanup: entry => entry.layer.endSession(),
        isCurrent: () => sessions.current === id,
    });
}

test('a start begins at once when no other session is starting the layer', async () => {
    const layer = createSharedLayer();
    const entry = { name: 'traffic', layer };
    const sessions = { current: 'A' };
    const a = createSession('A', sessions);

    assert.equal(await a.start(entry), true);
    assert.equal(layer.live, 'A');
    assert.equal(a.getState(entry).status, 'active');
});

test('a closed session finishing its start late does not end the next session\'s layer', async () => {
    const layer = createSharedLayer();
    const entry = { name: 'traffic', layer };
    const sessions = { current: 'A' };

    const releaseA = layer.hold('A');
    const a = createSession('A', sessions);
    const startedA = a.start(entry);

    // Session A closes while its layer is still starting; session B opens.
    a.dispose();
    sessions.current = 'B';
    const b = createSession('B', sessions);
    const startedB = b.start(entry);

    // A's preload finally resolves: its late cleanup ends the layer.
    releaseA();
    assert.equal(await startedA, false);
    assert.equal(await startedB, true);

    assert.deepEqual(layer.begins, ['A', 'B'], 'B begins only after A has settled');
    assert.equal(layer.live, 'B', 'the layer the new session began is still running');
    assert.equal(b.getState(entry).status, 'active');
});

test('a session closed while waiting behind an older start never begins the layer', async () => {
    const layer = createSharedLayer();
    const entry = { name: 'traffic', layer };
    const sessions = { current: 'A' };

    const releaseA = layer.hold('A');
    const a = createSession('A', sessions);
    const startedA = a.start(entry);
    a.dispose();

    sessions.current = 'B';
    const b = createSession('B', sessions);
    const startedB = b.start(entry);
    b.dispose();

    sessions.current = 'C';
    const c = createSession('C', sessions);
    const startedC = c.start(entry);

    releaseA();
    assert.equal(await startedA, false);
    assert.equal(await startedB, false);
    assert.equal(await startedC, true);
    assert.deepEqual(layer.begins, ['A', 'C']);
    assert.equal(layer.live, 'C');
});

test('a failed start is retried by the same session without waiting on itself', async () => {
    let clock = 0;
    let attempts = 0;
    const entry = { name: 'flaky' };
    const coordinator = createLayerStartupCoordinator({
        begin: async () => {
            attempts += 1;
            if (attempts === 1) throw new Error('first attempt fails');
        },
        onFailure: () => {},
        now: () => clock,
        retryBaseMs: 1000,
    });

    assert.equal(await coordinator.start(entry), false);
    assert.equal(coordinator.getState(entry).status, 'failed');
    clock = 1000;
    assert.equal(await coordinator.start(entry), true);
    assert.equal(attempts, 2);
});
