import test from 'node:test';
import assert from 'node:assert/strict';
import { createSharedTileSession } from '../core/shared-tile-session.js';
import { createGroundSourceAdmission } from '../core/ground-source-admission.js';

async function until(predicate) {
    for (let i = 0; i < 200; i++) {
        if (predicate()) return;
        await new Promise(resolve => setTimeout(resolve, 5));
    }
    assert.fail('requested source admission did not progress');
}

test('managed admission hands buffered callbacks directly to the next bounded corridor', async () => {
    const controller = new AbortController();
    const session = createSharedTileSession({ anchorLat: 45.81, anchorLon: 15.97,
        fetchController: controller, maxConcurrentRequests: 2 });
    let releaseFirst;
    const firstPayload = new Promise(resolve => { releaseFirst = resolve; });
    const curbsSeen = new Set(), masks = new Set();
    let peakPending = 0, firstStarted = false, captures = 0, admission, lease;
    const curbs = session.getSource({ key: 'curbs', ring: 0, keepRing: 0, maxConcurrentRequests: 2,
        loadPayload: async ({ tileKey }) => {
            peakPending = Math.max(peakPending, curbs.pendingTileCount);
            if (tileKey === '0_0') { firstStarted = true; await firstPayload; }
            return { features: [{ id: tileKey }] };
        } });
    const roads = session.getSource({ key: 'roads', maxConcurrentRequests: 2,
        loadPayload: async ({ tileKey }) => ({ features: [{ id: tileKey }] }) });
    curbs.subscribe({ onFetch: (_features, key) => curbsSeen.add(key) });
    roads.subscribe({ onFetch: (_features, key) => masks.add(key) });
    const expected = Array.from({ length: 6 }, (_, i) => `${i}_0`);
    try {
        for (let i = 0; i < 6; i++) curbs.fetchTile(i, 0);
        curbs.pumpFetchQueue();
        admission = createGroundSourceAdmission({ session,
            sourceKeys: ['curbs', 'roads'], firstSources: ['curbs'], drainRequested: true,
            maxDependencyTiles: 8, layersReady: () => true,
            captureDependencies() {
                captures++;
                assert.deepEqual([...curbsSeen].sort(), expected, 'all requested inputs precede dependency capture');
                return [{ sourceKey: 'roads', tileKeys: [...curbsSeen],
                    isReady: () => expected.every(key => masks.has(key)) }];
            } });
        assert.equal(admission.poll(), null, 'an empty callback queue is not a completed requested batch');
        await until(() => firstStarted);
        curbs.ensureAround(8000, 0);
        releaseFirst();
        await until(() => { lease = admission.poll(); return !!lease; });
        assert.deepEqual([...curbsSeen].sort(), expected);
        assert.deepEqual([...masks].sort(), expected);
        assert.equal(captures, 1, 'capture dependencies after the complete finite curb input set');
        assert.ok(peakPending <= 2, 'the ordinary decoded-input limit remains in force');
        assert.ok(expected.every(key => curbs.tiles.has(key)), 'movement retains admitted input membership');
        assert.equal(lease.isCurrent(), true);
        lease.release();
        await new Promise(resolve => setTimeout(resolve, 30));
        assert.equal(curbsSeen.has('40_0'), false,
            'publication release cannot expose buffered callbacks before successor admission');
        const successor = createGroundSourceAdmission({ session,
            sourceKeys: ['curbs', 'roads'], firstSources: ['curbs'], drainRequested: true,
            requestedTileKeys: ['40_0'], maxDependencyTiles: 8, layersReady: () => true,
            captureDependencies: () => [{ sourceKey: 'roads', tileKeys: ['40_0'],
                isReady: () => masks.has('40_0') }],
        });
        let successorLease;
        await until(() => { successorLease = successor.poll(); return !!successorLease; });
        assert.equal(curbsSeen.has('40_0'), true);
        successorLease.release();
        assert.equal(roads.dependencyTileKeys.size, 0);
    } finally { releaseFirst(); admission?.release(); controller.abort(); session.abort(); }
});

test('bootstrap admission drains named support tiles without waiting for the wider requested corridor', async () => {
    const controller = new AbortController();
    const session = createSharedTileSession({ anchorLat: 45.81, anchorLon: 15.97,
        fetchController: controller, maxConcurrentRequests: 2 });
    let releaseSupport, releaseAhead;
    const supportPayload = new Promise(resolve => { releaseSupport = resolve; });
    const aheadPayload = new Promise(resolve => { releaseAhead = resolve; });
    const delivered = [];
    const source = session.getSource({ key: 'roads', ring: 0, keepRing: 0,
        loadPayload: async ({ tileKey }) => {
            if (tileKey === '0_0') await supportPayload;
            if (tileKey === '5_0') await aheadPayload;
            return { features: [{ id: tileKey }] };
        } });
    source.subscribe({ onFetch: (_features, key) => delivered.push(key) });
    let hold;
    try {
        source.fetchTile(0, 0); source.fetchTile(5, 0); source.pumpFetchQueue();
        await until(() => source.tiles.get('0_0')?.status === 'fetching'
            && source.tiles.get('5_0')?.status === 'fetching');
        hold = session.holdSources(['roads'], { drainRequested: true,
            requestedTileKeys: ['0_0'], maxTiles: 4 });
        assert.equal(hold.isReady(), false);
        releaseSupport();
        await until(() => hold.isReady());
        assert.deepEqual(delivered, ['0_0']);
        assert.equal(source.tiles.get('5_0')?.status, 'fetching');
        hold.release();
        releaseAhead();
        await until(() => delivered.includes('5_0'));
    } finally { releaseSupport(); releaseAhead(); hold?.release(); controller.abort(); session.abort(); }
});

test('an explicit requested batch does not absorb older callbacks for other tiles', async () => {
    const controller = new AbortController();
    const session = createSharedTileSession({ anchorLat: 45.81, anchorLon: 15.97,
        fetchController: controller, maxConcurrentRequests: 2 });
    const delivered = [];
    const source = session.getSource({ key: 'roads', ring: 0, keepRing: 0,
        loadPayload: async ({ tileKey }) => ({ features: [{ id: tileKey }] }) });
    source.subscribe({ onFetch: (_features, key) => delivered.push(key) });
    const blocker = session.holdSources(['roads'], { drainQueued: true, maxTiles: 2 });
    let bounded;
    try {
        source.fetchTile(0, 0); source.fetchTile(1, 0); source.pumpFetchQueue();
        await until(() => source.tiles.get('0_0')?.status === 'building'
            && source.tiles.get('1_0')?.status === 'building');
        bounded = session.holdSources(['roads'], { drainQueued: true, drainRequested: true,
            requestedTileKeys: ['0_0'], maxTiles: 1 });
        blocker.release(); bounded.request();
        await until(() => bounded.isReady());
        assert.deepEqual(delivered, ['0_0']);
        bounded.release();
        await until(() => delivered.includes('1_0'));
    } finally { blocker.release(); bounded?.release(); controller.abort(); session.abort(); }
});

test('priority capture keeps required support and bounds the nearest pending source tiles', () => {
    const controller = new AbortController();
    const session = createSharedTileSession({ anchorLat: 45.81, anchorLon: 15.97, fetchController: controller });
    const source = session.getSource({ key: 'roads', ring: 0, keepRing: 0, prioritizeByView: true });
    try {
        source.notePriorityView(1000, 0, { headingDeg: 90, fovDeg: 90 });
        for (const tx of [0, 3, 4, 5, 6]) source.fetchTile(tx, 0);
        const keys = session.capturePrioritySourceTileKeys('roads', {
            maxTiles: 3, includeTileKeys: ['0_0'],
        });
        assert.equal(keys[0], '0_0');
        assert.equal(keys.length, 3);
        assert.ok(keys.includes('5_0'), 'the tile containing the route-ahead focus is selected');
    } finally { controller.abort(); session.abort(); }
});

test('a final buffered local tile can join a full corridor without displacing its visible requests', async () => {
    const controller = new AbortController();
    const session = createSharedTileSession({ anchorLat: 45.81, anchorLon: 15.97, fetchController: controller });
    const source = session.getSource({ key: 'curbs', ring: 0, keepRing: 2, prioritizeByView: true, maxConcurrentRequests: 8,
        loadPayload: async () => ({ features: [] }) });
    const delivered = [];
    source.subscribe({ onFetch: (_, key) => delivered.push(key) });
    const barrier = session.holdSources(['curbs'], { handoffDelivery: true });
    let lease;
    try {
        source.ensureAround(100, 100);
        await until(() => source.pendingCallbacks.size === 1);
        barrier.armHandoff();
        barrier.release();
        source.notePriorityView(100, 100, { headingDeg: 90, fovDeg: 75 });
        source.fetchTile(-2, 0);
        const capture = (maxTiles, batchSize) =>
            session.capturePrioritySourceTileKeys('curbs', { maxTiles, batchSize });
        assert.deepEqual(capture(2, 1), ['0_0'], 'do not expand for an unstarted request');
        source.pumpFetchQueue();
        await until(() => source.pendingCallbacks.size === 2);
        assert.deepEqual(capture(1), ['0_0'], 'ordinary admission still applies the hard cap');
        assert.deepEqual(capture(2, 1), ['0_0', '-2_0']);
        for (const [x, z] of [[2, 0], [2, -1], [2, 1], [-2, -1], [-2, 1]]) source.fetchTile(x, z);
        source.pumpFetchQueue();
        await until(() => source.pendingCallbacks.size === 7);
        const east = capture(6);
        source.notePriorityView(100, 100, { headingDeg: 270, fovDeg: 75 });
        const west = capture(6);
        assert.deepEqual(east.slice(1, 4).sort(), ['2_-1', '2_0', '2_1']);
        assert.deepEqual(west.slice(1, 4).sort(), ['-2_-1', '-2_0', '-2_1']);
        source.notePriorityView(100, 100, { headingDeg: 90, fovDeg: 75 });
        const keys = capture(7, 6);
        assert.deepEqual(keys.slice(0, 6), east, 'the second turn restores the original priority order');
        assert.equal(keys.length, 7);
        source.fetchTile(-4, 0);
        assert.deepEqual(capture(7, 6), east, 'a long backlog still takes the ordinary batch');
        source.pumpFetchQueue();
        await until(() => source.pendingCallbacks.size === 8);
        assert.deepEqual(capture(8, 7), keys, 'an obsolete buffered tile must not widen a batch');
        assert.deepEqual(delivered, []);
        lease = session.holdSources(['curbs'], { drainRequested: true, requestedTileKeys: keys, maxTiles: 7 });
        await until(() => lease.isReady());
        assert.deepEqual(delivered.sort(), [...keys].sort());
    } finally { controller.abort(); lease?.release(); barrier.release(); session.abort(); }
});

test('a sealed ground handoff can buffer the new support ring without delivering or opening the horizon', async () => {
    const controller = new AbortController();
    const session = createSharedTileSession({ anchorLat: 45, anchorLon: 15, fetchController: controller });
    const fetched = [], delivered = [];
    const source = session.getSource({ key: 'held', ring: 1, keepRing: 2,
        maxConcurrentRequests: 1, startupPendingTileLimit: 3,
        loadPayload: async ({ tileKey }) => {
            fetched.push(tileKey);
            return { features: [] };
        } });
    source.subscribe({ onFetch: (_, key) => delivered.push(key) });
    const hold = session.holdSources(['held'], { drainRequested: true, requestedTileKeys: [],
        maxTiles: 3, handoffDelivery: true });
    try {
        assert.ok(hold.isReady());
        source.fetchTile(2, 0);
        source.pumpFetchQueue();
        await until(() => source.pendingCallbacks.size === 1);
        source.fetchTile(2, 1);
        source.ensureAround(10, 10);
        assert.deepEqual(fetched, ['2_0']);
        hold.armHandoff();
        await until(() => source.pendingCallbacks.size === 3);
        assert.equal(source.pendingTileCount, 3);
        assert.equal(fetched.includes('2_1'), false, 'the extra capacity is local only');
        assert.deepEqual(delivered, []);
        assert.ok(hold.isReady(), 'the sealed candidate has no new dependency');
    } finally { controller.abort(); hold.release(); session.abort(); }
});

test('a settled corridor can finish multiple groups only when the extra road inputs are buffered', async () => {
    const controller = new AbortController();
    const session = createSharedTileSession({ anchorLat: 45, anchorLon: 15, fetchController: controller });
    const create = key => session.getSource({ key, ring: 0, keepRing: 1, maxConcurrentRequests: 12,
        loadPayload: async () => ({ features: [] }) });
    const curbs = create('curbs'), masks = create('masks');
    const names = ['curbs', 'masks'];
    for (const source of [curbs, masks]) source.subscribe({ onFetch() {} });
    const barrier = session.holdSources(names, { handoffDelivery: true });
    const count = 10;
    const capture = (maxTiles = 18) => session.capturePrioritySourceTileKeys('curbs', {
        batchSize: 6, maxTiles, bufferedSourceKeys: names,
    });
    let lease;
    try {
        for (const source of [curbs, masks]) {
            source.ensureAround(1, 1);
            for (let x = 1; x < (source === masks ? count - 1 : count); x++) {
                source.fetchTile(x, 0);
                source.aheadTileKeys.add(x + '_0');
            }
            source.pumpFetchQueue();
        }
        await until(() => curbs.pendingCallbacks.size === count && masks.pendingCallbacks.size === count - 1);
        barrier.armHandoff();
        barrier.release();
        const first = capture();
        assert.equal(first.length, 6, 'a missing companion keeps the ordinary six-tile batch');
        masks.fetchTile(count - 1, 0);
        masks.pumpFetchQueue();
        await until(() => masks.pendingCallbacks.size === count);
        assert.deepEqual(capture(9), first, 'the combined group must fit its hard limit');
        const complete = capture();
        assert.equal(complete.length, count);
        assert.deepEqual(complete.slice(0, 6), first, 'retain the priority prefix');
        curbs.aheadTileKeys.delete('9_0');
        assert.deepEqual(capture(), first, 'a turn excludes obsolete corridor tiles');
        curbs.aheadTileKeys.add('9_0');
        lease = session.holdSources(names, { drainRequested: true, requestedTileKeys: complete, maxTiles: count });
        await until(() => lease.isReady());
        assert.equal(curbs.pendingCallbacks.size + masks.pendingCallbacks.size, 0);
    } finally { controller.abort(); lease?.release(); barrier.release(); session.abort(); }
});

test('requested source capacity rejection releases holds already acquired from siblings', () => {
    const controller = new AbortController();
    const session = createSharedTileSession({ anchorLat: 45.81, anchorLon: 15.97, fetchController: controller });
    const first = session.getSource({ key: 'first' }), second = session.getSource({ key: 'second' });
    try {
        first.fetchTile(0, 0);
        second.fetchTile(0, 0); second.fetchTile(1, 0);
        assert.throws(() => session.holdSources(['first', 'second'], { drainRequested: true, maxTiles: 1 }),
            error => error.code === 'ground-generation-capacity');
        assert.equal(first.sourceHolds, 0);
        assert.equal(second.sourceHolds, 0);
    } finally { controller.abort(); session.abort(); }
});

test('a captured request failure keeps admission pending and retries through the existing source backoff', async () => {
    const controller = new AbortController();
    const session = createSharedTileSession({ anchorLat: 45.81, anchorLon: 15.97, fetchController: controller });
    let attempts = 0, delivered = false;
    const source = session.getSource({ key: 'retry', loadPayload: async () => {
        if (++attempts === 1) throw new Error('transient source failure');
        return { features: [{ id: 'recovered' }] };
    } });
    source.subscribe({ onFetch: () => { delivered = true; } });
    source.fetchTile(0, 0);
    const hold = session.holdSources(['retry'], { drainRequested: true, maxTiles: 1 });
    try {
        hold.request();
        await until(() => source.failed.has('0_0'));
        assert.equal(hold.isReady(), false);
        hold.request();
        assert.equal(attempts, 1, 'admission does not bypass source retry backoff');
        source.failed.get('0_0').nextTryAt = 0;
        hold.request();
        await until(() => delivered && hold.isReady());
        assert.equal(attempts, 2);
        assert.equal(source.failed.size, 0);
    } finally { hold.release(); controller.abort(); session.abort(); }
});
