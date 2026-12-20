import test from 'node:test';
import assert from 'node:assert/strict';
import { RoadFormationModel } from '../core/road-formation.js';
import { DEG_TO_RAD, EARTH_RADIUS_M } from '../core/math.js';
import { createGroundChangeSet, createGroundReadEvidence, freezeGroundReadEvidence,
    groundReadEvidenceDependsOn, withGroundReadEvidence } from '../core/ground-read-evidence.js';

const metre = DEG_TO_RAD * EARTH_RADIUS_M;
const baseSceneYAtLocal = (x, z) => 10 + x * .02 + z * .03;
const line = (id, points) => ({ type: 'Feature', properties: { osm_id: id, highway: 'residential' },
    geometry: { type: 'LineString', coordinates: points.map(([x, z]) => [x / metre, -z / metre]) } });
const drain = steps => { for (;;) { const next = steps.next(); if (next.done) return next.value; } };
function model(lines, options = {}) {
    const value = new RoadFormationModel({ anchorLat: 0, anchorLon: 0, baseSceneYAtLocal, ...options });
    value.setCenterlineTile('roads', lines);
    value.getSurfaceProfiles();
    return value;
}
const snapshot = value => drain(value.captureReadSnapshotSteps({ baseSceneYAtLocal }));
function exhaustive(value, x, z, ids) {
    let best = null;
    for (const id of [...new Set(ids.map(String))]) {
        const candidate = value.formationAtLocal(x, z, { osmId: id, allowStale: true });
        if (candidate && (!best || candidate.distanceSquared < best.distanceSquared)) best = candidate;
    }
    return best;
}
function union(count = 128) {
    return Array.from({ length: count }, (_, i) => line(i + 1,
        Array.from({ length: 25 }, (_, k) => [10 + i % 16 * 240 + k * 4, 40 + Math.floor(i / 16) * 240])));
}

test('large curb owner unions inspect local road segments, with the exact exhaustive answer', t => {
    const value = model(union()), ids = Array.from({ length: 128 }, (_, i) => i + 1);
    value.resetSegmentProjectionCount();
    const expected = exhaustive(value, 40, 41, ids);
    const before = value.getSegmentProjectionCount();
    value.resetSegmentProjectionCount();
    const actual = value.formationAtLocal(40, 41, { osmIds: ids });
    const after = value.getSegmentProjectionCount();
    assert.deepEqual(actual, expected);
    t.diagnostic(JSON.stringify({ owners: ids.length, before, after }));
    assert.ok(after < before / 8, `${before} → ${after} segment projections`);
});

test('one captured cell scan serves different curb unions without caching the winning road', () => {
    const value = model([...union(16), line(99, [[30, 50], [60, 50]])]);
    const read = snapshot(value);
    const ids = Object.freeze(Array.from({ length: 16 }, (_, i) => i + 1));
    const more = Object.freeze([...ids, 99]);
    const index = value._segmentIndex;
    const lookup = index.get;
    let lookups = 0;
    index.get = function (key) { lookups++; return lookup.call(this, key); };
    try {
        assert.deepEqual(read.formationAtLocal(40, 41, { osmIds: ids }), exhaustive(value, 40, 41, ids));
        const evidence = createGroundReadEvidence();
        const second = withGroundReadEvidence(evidence, () => read.formationAtLocal(41, 49, { osmIds: more }));
        assert.equal(second.osmId, '99');
        assert.deepEqual(new Set(evidence.ids), new Set(more.map(String)));
        assert.equal(read.formationAtLocal(41, 41, { osmIds: more }).osmId, '1');
        assert.equal(lookups, 9);
        assert.deepEqual(read.formationAtLocal(260, 41, { osmIds: ids }), exhaustive(value, 260, 41, ids));
        assert.equal(lookups, 18);
    } finally { index.get = lookup; read.release(); }
});

test('one projection set resolves only the winning height inside a crowded owner cell', () => {
    const lines = Array.from({ length: 16 }, (_, i) => line(i + 1, [[5, 10 + i * 3], [40, 10 + i * 3], [75, 10 + i * 3]]));
    const elevations = [];
    const override = (x, z, id) => { elevations.push(id); return Number(id) * 2; };
    const value = model(lines, { roadYOverrideAtLocal: override });
    const read = drain(value.captureReadSnapshotSteps({ baseSceneYAtLocal, roadYOverrideAtLocal: override }));
    const ids = Object.freeze(lines.map(l => l.properties.osm_id));
    const reversed = Object.freeze([...ids].reverse());
    // Tie across owners and a vertex shared by two equal segments of each.
    for (const order of [ids, reversed]) {
        for (const x of [40, 39.9]) {
            const expected = exhaustive(value, x, 32.5, order);
            elevations.length = 0;
            const evidence = createGroundReadEvidence();
            const actual = withGroundReadEvidence(evidence, () => read.formationAtLocal(x, 32.5, { osmIds: order }));
            assert.deepEqual(actual, expected);
            assert.deepEqual(elevations, [expected.osmId]);
            assert.deepEqual(new Set(evidence.ids), new Set(order.map(String)));
        }
    }
    // Outside the cell a closer segment can own the point.
    const extra = line(17, [[-10, 61], [-0.5, 61]]);
    const combined = model([...lines, extra]);
    const edge = snapshot(combined), all = [...ids, 17];
    assert.deepEqual(edge.formationAtLocal(0.1, 61, { osmIds: all }), exhaustive(combined, 0.1, 61, all));
    edge.release();
    read.release();
});

test('captured drape samples share segment lookups but keep exact projections and read evidence', () => {
    const value = model([line(1, [[-40, 22], [50, 22], [160, 12]]), line(2, [[20, -8], [100, -8]])]);
    const read = snapshot(value);
    const index = value._ownSegmentIndex, lookup = index.get;
    let lookups = 0;
    // Collect the uncached answers before measuring the captured lookups.
    const samples = Array.from({ length: 60 }, (_, i) => [10 + i, .1, i % 3 + 1]);
    const expected = samples.map(([x, z, osmId]) => value.formationAtLocal(x, z, { osmId }));
    index.get = function (key) { lookups++; return lookup.call(this, key); };
    try {
        read.formationAtLocal(40, 21, { osmId: 1 });
        assert.equal(lookups, 1, 'nearby owners need no neighbourhood allocation');
        for (const [i, [x, z, osmId]] of samples.entries()) {
            const evidence = createGroundReadEvidence();
            const answer = withGroundReadEvidence(evidence, () => read.formationAtLocal(x, z, { osmId }));
            assert.deepEqual([...evidence.ids], [String(osmId)]);
            assert.deepEqual(answer, expected[i]);
        }
        assert.equal(lookups, 27, 'three 3×3 searches, including the absent road');
        read.formationAtLocal(80.1, .1, { osmId: 1 });
        assert.equal(lookups, 36, 'crossing a cell replaces the cached lists');
    } finally { index.get = lookup; read.release(); }
});

test('multi-owner queries match exhaustive queries at cell edges, negative coordinates and distant points', () => {
    const value = model([...union(32), line(50, [[-200, -80], [200, 80]]),
        line(51, [[-160, -40], [-80, -40], [-80, 80]])]);
    const ids = [...Array.from({ length: 32 }, (_, i) => String(32 - i)), 50, 51, 999, '1', 1];
    const read = snapshot(value);
    const points = [[40, 41], [0, 0], [-.001, -.001], [80, 80], [79.999, 80.001], [-80, -80],
        [160, 240], [250, 41], [40000, 40000], [-40000, -40000]];
    for (let i = 0; i < 120; i++) points.push([i * 139 % 1500 - 300, i * 97 % 700 - 200]);
    for (const [x, z] of points) {
        const expected = exhaustive(value, x, z, ids);
        for (const query of [value, read]) {
            assert.deepEqual(query.formationAtLocal(x, z, { osmIds: ids, maxDistanceM: .01 }), expected,
                `exact unbounded owner query at ${x},${z}`);
        }
    }
    read.release();
});

test('ties keep requested-owner order and the existing per-owner projection, including raised roads', () => {
    const value = model([line(1, [[-30, -4], [0, -4], [30, -4]]),
        line(2, [[-30, 4], [0, 4], [30, 4]])], {
        roadYOverrideAtLocal: (x, z, id) => id === '2' ? 100 : null,
    });
    for (const ordered of [[1, 2], [2, 1]]) {
        const ids = [...ordered, 3, 4, 5, 6, 7, 8];
        const expected = exhaustive(value, 0, 0, ids);
        assert.equal(expected.osmId, String(ordered[0]));
        assert.deepEqual(value.formationAtLocal(0, 0, { osmIds: ids }), expected);
    }
});

test('far-owner fallback and empty owners keep the unbounded query contract', () => {
    // This diagonal's bounding box touches the query cells although the
    // segment itself is too far away to certify the local search.
    const value = model([line(1, [[-200, 200], [200, -200]]), line(2, [[1000, 1000], [1040, 1000]])]);
    const ids = [1, 2, 3, 4, 5, 6, 7, 8];
    value.resetSegmentProjectionCount();
    const expected = exhaustive(value, 100, 100, ids), before = value.getSegmentProjectionCount();
    assert.ok(expected.distanceSquared > 80 * 80);
    value.resetSegmentProjectionCount();
    assert.deepEqual(value.formationAtLocal(100, 100, { osmIds: ids, maxDistanceM: 1 }), expected);
    assert.equal(value.getSegmentProjectionCount(), before, 'fallback must not repeat already queried owners');
    assert.equal(value.formationAtLocal(0, 0, { osmIds: ids.map(id => id + 100) }), null);
});

test('culled and absent owners remain dependencies, and captured indexes keep their old answer', () => {
    const value = model(union(16)), before = snapshot(value);
    const ids = [999, ...Array.from({ length: 16 }, (_, i) => i + 1)];
    const evidence = createGroundReadEvidence();
    const old = withGroundReadEvidence(evidence, () => before.formationAtLocal(40, 41, { osmIds: ids }));
    assert.deepEqual(new Set(evidence.ids), new Set(ids.map(String)));
    const frozen = freezeGroundReadEvidence(evidence);
    assert.equal(groundReadEvidenceDependsOn(frozen, createGroundChangeSet({ ids: [16] })), true);
    assert.equal(groundReadEvidenceDependsOn(frozen, createGroundChangeSet({ ids: [999] })), true);
    value.setCenterlineTile('arrival', [line(999, [[30, 41], [50, 41]])]);
    assert.equal(value.formationAtLocal(40, 41, { osmIds: ids }).osmId, '999');
    const after = snapshot(value);
    assert.equal(after.formationAtLocal(40, 41, { osmIds: ids }).osmId, '999');
    assert.deepEqual(before.formationAtLocal(40, 41, { osmIds: ids }), old);
    ids.splice(ids.indexOf(999), 1);
    assert.equal(after.formationAtLocal(40, 41, { osmIds: ids }).osmId, old.osmId,
        'editing a caller-owned array must not retain a stale member set');
    before.release(); after.release();
});
