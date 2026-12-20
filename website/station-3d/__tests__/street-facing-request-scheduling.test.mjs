import test from 'node:test';
import assert from 'node:assert/strict';

import { createTileFacadeReads, fetchStreetFacingFacades } from '../world/street-facing.js';
import { createSharedTileSession } from '../core/shared-tile-session.js';

test('facade read overlaps the admitted mesh and is reused until eviction or a retry', async () => {
    const controller = new AbortController(), layer = new AbortController();
    const session = createSharedTileSession({
        anchorLat: 0, anchorLon: 0, fetchController: controller, maxConcurrentRequests: 1,
    });
    const meshes = [], starts = [], delivered = [];
    const read = createTileFacadeReads((key, signal) => {
        starts.push({ key, signal });
        return Promise.resolve([key]);
    }, layer.signal);
    const next = () => new Promise(resolve => setImmediate(resolve));
    try {
        const source = session.getSource({
            key: 'detail', ring: 0, keepRing: 0, tileM: 100,
            loadPayload: () => new Promise(resolve => meshes.push(resolve)),
        });
        const complete = Promise.withResolvers();
        source.subscribe({
            onRequest: (key, signal) => { read(key, signal); },
            onFetch: async (features, key, signal) => {
                delivered.push(...await read(key, signal));
                complete.resolve();
            },
        });
        source.ensureAround(0, 0);
        await next();
        assert.equal(meshes.length, 1);
        assert.equal(starts.length, 1, 'did not wait for mesh response');
        source.ensureAround(500, 0);
        assert.ok(starts[0].signal.aborted);
        meshes[0]({ features: [] });
        await next();
        assert.equal(starts.length, 2);
        meshes[1]({ features: [] });
        await complete.promise;
        assert.deepEqual(delivered, ['5_0']);
        assert.equal(starts.length, 2, 'delivery joins the existing read');
        const retry = new AbortController();
        await read('5_0', retry.signal);
        assert.equal(starts.length, 3, 'a new generation can retry the same bbox');
        layer.abort();
        assert.ok(starts[2].signal.aborted);
        assert.deepEqual(await read('late'), ['late']);
    } finally {
        controller.abort();
        session.abort();
    }
});

test('street-facing data uses the bounded support lane needed by its parent building tile', async () => {
    const originalFetch = globalThis.fetch;
    const originalWindow = globalThis.window;
    globalThis.window = { __ZAGREB_RUNTIME_CONFIG__: {} };
    let scheduled = null;
    globalThis.fetch = async () => ({
        ok: true,
        json: async () => ({
            type: 'FeatureCollection',
            features: [{ type: 'Feature', properties: { object_id: 1 }, geometry: null }],
        }),
    });
    const requestScheduler = {
        scheduleNetworkRequest(options) {
            scheduled = options;
            return options.run();
        },
    };
    try {
        const features = await fetchStreetFacingFacades({
            west: 15.97,
            south: 45.80,
            east: 15.98,
            north: 45.81,
        }, null, {
            requestScheduler,
            priority: { tier: 'visible', score: 12 },
        });
        assert.equal(features.length, 1);
        assert.equal(scheduled.label, 'street-facing:facades');
        assert.equal(scheduled.groupLimit, 2);
        assert.equal(scheduled.supportLane, true);
    } finally {
        globalThis.fetch = originalFetch;
        if (originalWindow === undefined) delete globalThis.window;
        else globalThis.window = originalWindow;
    }
});

test('a timed-out frontage read retries once in its slot and an eviction cancels without retry', async () => {
    const originalFetch = globalThis.fetch;
    const originalWindow = globalThis.window;
    const bbox = { west: 1, east: 2, south: 3, north: 4 };
    const controller = new AbortController();
    globalThis.window = {};
    let attempts = 0;
    const keepAlive = setTimeout(() => {}, 2000);
    try {
        globalThis.fetch = (_, { signal }) => {
            attempts++;
            if (attempts === 2) return Promise.resolve({ ok: true, json: () => ({ features: ['complete'] }) });
            return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
        };
        const result = await fetchStreetFacingFacades(bbox, controller.signal, { timeoutMs: 5 });
        assert.deepEqual(result, ['complete']);
        const cancelled = fetchStreetFacingFacades(bbox, controller.signal, { timeoutMs: 5 });
        controller.abort();
        assert.deepEqual(await cancelled, []);
        assert.equal(attempts, 3);
    } finally {
        clearTimeout(keepAlive);
        globalThis.fetch = originalFetch;
        if (originalWindow === undefined) delete globalThis.window;
        else globalThis.window = originalWindow;
    }
});
