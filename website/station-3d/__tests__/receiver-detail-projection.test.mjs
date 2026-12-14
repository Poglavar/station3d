import test from 'node:test';
import assert from 'node:assert/strict';
import { projectReceiverDetailSteps, RECEIVER_DETAIL_LIMITS } from '../core/receiver-detail-projection.js';

function finish(iterator) {
    let next = iterator.next();
    while (!next.done) next = iterator.next();
    return next.value;
}

test('paired queries reuse ordered planes but clip, select heights and interpolate attributes independently', () => {
    const vertices = [0,0,0, 3,0,1, 1,0,2, 3,0,1, 4,0,3, 1,0,2];
    const attributes = { uv: [0,0, 1,0, 0,1, 1,0, 1,1, 0,1] };
    const slope = { positions: [0,0,0, 8,4,0, 0,0,8], a: 0, b: 3, c: 6, originX: -1 };
    // The last face misses the first footprint entirely.
    const cap = { positions: [3.1,3,1, 5,3,1, 3.1,3,4], a: 0, b: 3, c: 6 };
    let queries = 0;
    function* receiverTriangles(bounds, probe) {
        queries++;
        yield null; yield slope; yield slope; yield cap; yield null;
        if (probe) {
            assert.deepEqual(probe.bounds, { minX: 1, maxX: 4, minZ: 1, maxZ: 3 });
            probe.confirmed = true;
        }
    }
    const run = options => finish(projectReceiverDetailSteps({ vertices, attributes, receiverTriangles,
        originX: 1, originZ: 2, ...options }));
    const reference = run({});
    assert.equal(queries, 2);
    queries = 0;
    const result = run({ shareAdjacentQueries: true });
    assert.equal(queries, 1);
    assert.deepEqual(result.positions, reference.positions);
    assert.deepEqual(result.attributes, reference.attributes);
    assert.ok(result.positions.includes(Math.fround(3.002)));
    assert.deepEqual(result.usage, { ...reference.usage, sharedQueries: 1, reusedQuerySteps: 5 });
    assert.throws(() => run({ shareAdjacentQueries: true, limits: { ...RECEIVER_DETAIL_LIMITS,
        maxQuerySteps: 9 } }), { code: 'ground-detail-capacity' });
    assert.throws(() => run({ shareAdjacentQueries: true, limits: { ...RECEIVER_DETAIL_LIMITS,
        maxCandidateTriangles: 2 } }), { code: 'ground-detail-capacity' });
});

test('sharing needs explicit confirmation, stays bounded and cannot survive a stale yield', () => {
    const vertices = [0,0,0, 1,0,0, 0,0,1, 1,0,0, 1,0,1, 0,0,1];
    const face = { positions: [0,2,0, 2,2,0, 0,2,2], a: 0, b: 3, c: 6 };
    let queries = 0;
    function* unknown() { if (++queries % 2 === 0) yield face; }
    const run = receiverTriangles => finish(projectReceiverDetailSteps({ vertices, receiverTriangles,
        shareAdjacentQueries: true }));
    assert.equal(run(unknown).positions.length, 9);
    assert.equal(queries, 2);
    function* dense(bounds, probe) {
        queries++;
        for (let i = 0; i < 257; i++) yield { ...face, originX: 3 };
        if (probe) probe.confirmed = true;
    }
    assert.equal(run(dense).usage.sharedQueries, 0);
    assert.equal(queries, 4);
    function* empty(bounds, probe) { yield null; probe.confirmed = true; }
    assert.equal(run(empty).usage.sharedQueries, 1);
    let time = 0, valid = true;
    const steps = projectReceiverDetailSteps({ vertices, shareAdjacentQueries: true, receiverTriangles: empty,
        now: () => time++, isCurrent: () => valid });
    steps.next(); steps.next(); steps.next();
    valid = false;
    assert.throws(() => steps.next(), { code: 'ground-generation-stale' });
});

test('a pair cannot lend planes to the next stripe or to a later projection at a different origin', () => {
    const stripe = [10,0,10, 11,0,10, 10,0,11, 11,0,10, 11,0,11, 10,0,11];
    const receiver = [0,0,0, 3,3,0, 0,0,3];
    let queries = 0;
    function* receiverTriangles(bounds, probe) {
        yield { positions: receiver, a: 0, b: 3, c: 6, originX: 10 - queries++ % 2, originZ: 10 };
        probe.confirmed = true;
    }
    for (const originX of [10, -5]) {
        const { positions, usage } = finish(projectReceiverDetailSteps({ originX, originZ: 10,
            vertices: [...stripe, ...stripe], shareAdjacentQueries: true, receiverTriangles }));
        assert.equal(usage.sharedQueries, 2);
        assert.equal(positions.length, 36);
        assert.equal(positions[0], 10 - originX);
        assert.equal(positions[1], Math.fround(.002));
        assert.equal(positions[19], Math.fround(1.002));
    }
    assert.equal(queries, 4);
});

test('receiver detail keeps interpolated UVs when receiver facets split a marking', () => {
    const receiver = new Float64Array([
        0, 0, 0, 1, 0, 0, 0, 0, 1,
        1, 0, 0, 1, 1, 1, 0, 0, 1,
    ]);
    const result = finish(projectReceiverDetailSteps({
        vertices: new Float64Array([
            0, 0, 0, 1, 0, 0, 1, 0, 1,
            0, 0, 0, 1, 0, 1, 0, 0, 1,
        ]),
        attributes: {
            uv: {
                array: new Float64Array([
                    0, 0, 1, 0, 1, 1,
                    0, 0, 1, 1, 0, 1,
                ]),
                itemSize: 2,
            },
        },
        receiverTriangles: function* () {
            yield { positions: receiver, a: 0, b: 3, c: 6 };
            yield { positions: receiver, a: 9, b: 12, c: 15 };
        },
    }));

    assert.ok(result.positions.length >= 18);
    assert.equal(result.attributes.uv.length, result.positions.length / 3 * 2);
    for (let index = 0; index < result.positions.length; index += 3) {
        const x = result.positions[index];
        const y = result.positions[index + 1];
        const z = result.positions[index + 2];
        const uvIndex = index / 3 * 2;
        assert.ok(Math.abs(result.attributes.uv[uvIndex] - x) < 1e-6);
        assert.ok(Math.abs(result.attributes.uv[uvIndex + 1] - z) < 1e-6);
        const expectedReceiverY = Math.max(0, x + z - 1);
        assert.ok(Math.abs(y - (expectedReceiverY + 0.002)) < 1e-6);
    }
});

test('receiver detail rejects attributes that do not match the source vertices', () => {
    assert.throws(() => projectReceiverDetailSteps({
        vertices: [0, 0, 0, 1, 0, 0, 0, 0, 1],
        attributes: { uv: { array: [0, 0], itemSize: 2 } },
        receiverTriangles: function* () {},
    }).next(), /does not match/);
});
