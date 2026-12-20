import test from 'node:test';
import assert from 'node:assert/strict';
import { createBuildingTravel, travelBudget } from '../core/building-travel.js';
import { createNavigationMapContext } from '../core/navigation-map-context.js';
import { classifyViewPriority } from '../core/view-priority.js';
import { createSharedTileSession, __resetEvictionBudgetForTests } from '../core/shared-tile-session.js';

const local = (x, z) => ({ x, z });
const sensor = (roads, memory = () => ({})) =>
    createBuildingTravel({ tileM: 100, roads, memory });

test('measured delivery changes the horizon, with speed, device and memory bounds', () => {
    assert.equal(travelBudget({ speed: 10, deliveryMs: 200 }).distance, 30);
    assert.equal(travelBudget({ speed: 10, deliveryMs: 9000 }).distance, 80);
    assert.equal(travelBudget({ speed: 150, deliveryMs: 9000 }).distance, 450);
    assert.equal(travelBudget({ speed: 20, deliveryMs: 9000, deviceGB: 2 }).distance, 80);
    for (const pressure of [{ heapRatio: 0.9 }, { bytes: 420 * 1024 ** 2 }]) {
        const plan = travelBudget({ speed: 60, ...pressure });
        assert.equal(plan.trailMs, 0);
        assert.equal(plan.maxPoints, 0);
    }
});

test('sample motion across a junction, ignore parallel streets and reject teleports and pauses', () => {
    const map = createNavigationMapContext();
    map.setRoadTile('0_-1', [
        { x0: 0, z0: 0, x1: 0, z1: -180 },
        { x0: -80, z0: -35, x1: 80, z1: -35 },
    ]);
    let reads = 0;
    const sample = sensor(key => { reads++; return map.roadSegments(key); });
    sample(local(0, 0), 0);
    const plan = sample(local(0, -10), 500, 3000);
    assert.deepEqual(plan.points[0], local(0, -90));
    assert.equal(plan.points.length, 3);
    assert.ok(plan.points[1].x < -100 && plan.points[2].x > 100);
    assert.ok(Math.abs(plan.points[2].z + 35) < 1e-5);
    assert.equal(sample(local(0, -11), 550), plan);
    assert.equal(reads, 1);
    assert.deepEqual(sample(local(0, -10), 1000).points, []);
    assert.deepEqual(sample(local(700, -10), 1500).points, []);
    assert.deepEqual(sample(local(740, -10), 5000).points, []);
});

test('the travel ray samples upcoming road tiles and drops retired crossings', () => {
    const map = createNavigationMapContext();
    const sample = sensor(map.roadSegments);
    const segment = { x0: 160, z0: -250, x1: -160, z1: -250 };
    map.setRoadTile('0_-2', [segment]);
    sample(local(0, 0), 0);
    const first = sample(local(0, -20), 500, 7000);
    assert.deepEqual(first.points.slice(2).map(p => p.z), [-250, -250]);
    map.removeRoadTile('0_-2');
    assert.equal(sample(local(0, -40), 1000, 7000).points.length, 2);
});

test('rail bends follow the selected branch, airborne paths follow measured motion without a road query', () => {
    const sample = sensor(() => assert.fail('unexpected junction query'));
    sample(local(0, 0), 0);
    const route = [{ x: 0, z: -110, metres: 90 }, { x: 50, z: -115, metres: 150 }, { x: 140, z: -115, metres: 240 }];
    const bend = sample(local(0, -15), 500, 7100, { speedMps: 30 }, route);
    assert.deepEqual(bend.points, [route[2], route[1]]);
    const reverse = sample(local(-30, -15), 1000, 3500, { airborne: true });
    assert.deepEqual(reverse.points, [local(-300, -15), local(-165, -15)]);
});

test('an approaching block ranks ahead of distant visible work, after actual support and the close street', () => {
    const view = { headingDeg: 0, travelFocus: { approach: [local(140, 0)] } };
    const rank = (x,z) => classifyViewPriority({ minX: x, maxX: x + 1, minZ: z, maxZ: z + 1 }, view);
    assert.ok(rank(0, 0).score > rank(0, -75).score);
    assert.ok(rank(0, -75).score > rank(140, 0).score);
    assert.ok(rank(140, 0).score > rank(0, -600).score);
    assert.notEqual(rank(140, 0).tier, 'visible');
    assert.ok(rank(0, -600).score > rank(-140, 0).score);
});

test('a predicted bend joins the normal source and a bounded return trail reuses loaded tiles only', async () => {
    __resetEvictionBudgetForTests();
    const fetchController = new AbortController();
    const session = createSharedTileSession({ anchorLat: 0, anchorLon: 0, fetchController });
    const requested = [];
    const source = session.getSource({
        key: 'turn', tileM: 100, ring: 0, keepRing: 0, prioritizeByView: true,
        loadPayload: async ({ tileKey }) => {
            requested.push(tileKey);
            return { features: [] };
        },
    });
    const move = x => source.ensureAround(x, 10, {
        headingDeg: 0, trailMs: 45000, travelFocus: { approach: [local(370, 230)] },
    });
    const drain = async () => {
        for (let i = 0; i < 60 && [...source.tiles.values()].some(t => t.status !== 'loaded'); i++) {
            await new Promise(resolve => setTimeout(resolve, 5));
        }
        assert.ok([...source.tiles.values()].every(t => t.status === 'loaded'));
    };
    try {
        move(10);
        source.ensureAhead(10, 10, 0, { distanceM: 0, anticipateTurns: true, halfWidthM: 0 });
        await drain();
        assert.ok(requested.includes('3_2'));
        assert.ok(Number.isFinite(source.deliveryMs) && source.deliveryMs >= 0);
        const first = source.tiles.get('0_0');
        move(120);
        await drain();
        const second = source.tiles.get('1_0');
        move(220);
        await drain();
        move(120);
        assert.equal(source.tiles.get('1_0'), second);
        assert.equal(source.tiles.get('0_0'), first);
        assert.equal(requested.filter(k => k === '1_0').length, 1);
        for (let i = 3; i < 15; i++) move(i * 100 + 10);
        assert.ok(source.recentSupport.size <= 8);
        __resetEvictionBudgetForTests();
        source.ensureAround(1410, 10, { trailMs: 0 });
        assert.equal(source.recentSupport.size, 0);
        assert.equal(source.tiles.has('1_0'), false);
    } finally { fetchController.abort(); session.abort(); }
});
