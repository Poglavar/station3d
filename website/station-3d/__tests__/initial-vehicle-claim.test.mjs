import test from 'node:test';
import assert from 'node:assert/strict';

import { initialVehicleClaimStep } from '../core/initial-vehicle-claim.js';

test('a late ground load opens the curtain but keeps the seat reserved', () => {
    const start = { x: 0, z: 0 };
    const step = (nowMs, position = start) => initialVehicleClaimStep({
        nowMs, deadlineMs: 6500, start, position,
    });
    assert.equal(step(1000), 'seat');
    assert.equal(step(6500), 'reveal');
    assert.equal(step(60000, { x: 1, z: 0 }), 'reveal');
    assert.equal(step(60000, { x: 3, z: 0 }), 'abandon');
    assert.equal(initialVehicleClaimStep({ nowMs: 5 }), 'seat');
});
