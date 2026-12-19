import test from 'node:test';
import assert from 'node:assert/strict';
import { createProposalTerrainBacklog } from '../core/proposal-terrain.js';

test('distant outlines sleep until matching terrain changes, without polling or publishing twice', () => {
    const queue = createProposalTerrainBacklog();
    const tile = 'proposal|live|1|2';
    const bounds = { minX: 1000, minZ: 2000, maxX: 1100, maxZ: 2100 };
    const f = {};
    queue.hold(tile, f, bounds);
    queue.publish({ bounds: [{ minX: 0, minZ: 0, maxX: 50, maxZ: 50 }] });
    assert.equal(queue.nextBatch(() => assert.fail()), null);
    queue.publish({ bounds: [bounds] });
    assert.equal(queue.nextBatch(() => 'pending'), null);
    assert.equal(queue.nextBatch(() => assert.fail()), null);
    queue.publish({ bounds: [bounds] });
    queue.publish({ bounds: [bounds] });
    const [[key, batch]] = queue.nextBatch(() => 'ready');
    assert.ok(key.startsWith(tile + '|'));
    assert.deepEqual(batch, [f]);
    queue.publish();
    assert.equal(queue.nextBatch(() => assert.fail()), null);
});

test('a fresh terrain publication cannot release an entire plan in a single frame', () => {
    const queue = createProposalTerrainBacklog();
    for (let i = 0; i < 19; i++) queue.hold('proposal|0|0', { i });
    queue.hold('proposal|1|0', {});
    queue.publish();
    const first = queue.nextBatch(() => 'ready');
    const second = queue.nextBatch(() => 'ready');
    assert.notEqual([...first.keys()][0], [...second.keys()][0]);
    assert.equal([...first.values()][0].length, 8);
    assert.equal([...second.values()][0].length, 8);
    assert.equal([...queue.nextBatch(() => 'ready').values()][0].length, 3);
    queue.clear();
    assert.equal(queue.nextBatch(() => assert.fail()), null);
});
