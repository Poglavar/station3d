import test from 'node:test';
import assert from 'node:assert/strict';

import { initialGroundSupportReady } from '../core/initial-world-support.js';

test('initial ground readiness accepts worlds without a ground coordinator', () => {
    assert.equal(initialGroundSupportReady(null), true);
});

test('initial ground readiness rejects an obsolete published predecessor', () => {
    const groundGenerations = {
        isSettled: () => false,
        snapshot: () => ({ published: 1, pending: 3 }),
    };

    assert.equal(initialGroundSupportReady(groundGenerations), false);
});

test('initial ground readiness accepts the current settled generation', () => {
    const groundGenerations = {
        isSettled: () => true,
        snapshot: () => ({ published: 2, pending: 0 }),
    };

    assert.equal(initialGroundSupportReady(groundGenerations), true);
});

test('incomplete bounds, full invalidations, structural changes and the support halo all block', async () => {
    const { outsideStartupSupport } = await import('../core/initial-world-support.js');
    const distant = { keys: ['-3_4'], bounds: [] };
    for (const family of ['roads', 'rails', 'terrain', 'ground-window', 'planner', 'unknown']) {
        assert.equal(outsideStartupSupport(family, distant), false);
    }
    assert.equal(outsideStartupSupport('terrain-window', { ...distant, reason: 'terrain-evicted' }), true);
    for (const override of [{ full: true }, { bounds: [{}] }, { keys: ['-2_1'] }, { keys: [] }, { keys: ['?'] }]) {
        assert.equal(outsideStartupSupport('curbs', { ...distant, ...override }), false);
    }
});
