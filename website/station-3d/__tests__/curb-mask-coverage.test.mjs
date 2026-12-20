import test from 'node:test';
import assert from 'node:assert/strict';
import { createCurbMaskCoverage } from '../core/curb-mask-coverage.js';

function setup(t) {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const ctrl = new AbortController();
    const reads = [], notices = [], warnings = [];
    const masks = createCurbMaskCoverage({
        signal: ctrl.signal, tileM: 200,
        read(radius) {
            const request = Promise.withResolvers();
            reads.push({ ...request, radius });
            return request.promise;
        },
        notify: covered => notices.push(['-1_0', '1_-2', '2_0'].filter(covered)),
        warn: error => warnings.push(error.message),
    });
    return { masks, reads, notices, warnings, ctrl };
}
const flush = () => new Promise(resolve => setImmediate(resolve));

test('a fast shared greenery read makes no second request', async t => {
    const { reads, masks, notices } = setup(t);
    reads[0].resolve('full');
    await flush();
    t.mock.timers.tick(1500);
    assert.equal(reads.length, 1);
    assert.equal(masks.index('0_0'), 'full');
    assert.deepEqual(notices, [['-1_0', '1_-2', '2_0']]);
});

test('the small response supplies only complete padded curb tiles and cannot change under a lease', async t => {
    const { masks, reads, notices } = setup(t);
    t.mock.timers.tick(1200);
    assert.equal(reads[1].radius, 480);
    assert.equal(masks.ready('-1_0'), false);
    reads[1].resolve('near');
    await flush();
    assert.equal(masks.ready('-1_0'), true);
    assert.equal(masks.ready('2_0'), false);
    reads[0].resolve('full');
    await flush();
    assert.equal(masks.index('-1_0'), 'near');
    assert.equal(masks.index('2_0'), 'full');
    assert.deepEqual(notices, [['-1_0', '1_-2'], ['2_0']]);
});

test('ending a session suppresses outstanding reads', async t => {
    const { ctrl, reads, notices } = setup(t);
    t.mock.timers.tick(1200);
    ctrl.abort();
    for (const read of reads) read.resolve({});
    await flush();
    assert.deepEqual(notices, []);
});

test('unavailable optional polygons retain the road-only fallback', async t => {
    const { masks, reads, warnings } = setup(t);
    t.mock.timers.tick(1200);
    reads[1].reject(new Error('small'));
    reads[0].reject(new Error('full'));
    await flush();
    assert.equal(masks.ready('0_0'), true);
    assert.equal(masks.index('0_0'), null);
    assert.deepEqual(warnings, ['full']);
});
