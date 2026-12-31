import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { initialVehicleClaimStep } from '../core/initial-vehicle-claim.js';

test('a late ground load opens the curtain but keeps the seat reserved', () => {
    const step = (nowMs, walkedM = 0) => initialVehicleClaimStep({ nowMs, deadlineMs: 6500, walkedM });
    assert.equal(step(1000), 'seat');
    assert.equal(step(6500), 'reveal');
    assert.equal(step(60000, 1), 'reveal');
    assert.equal(step(60000, 3), 'abandon');
    assert.equal(initialVehicleClaimStep({ nowMs: 5 }), 'seat');
});

// A flight from a point in a city street: the session moved the player 9 m to clear ground,
// took that for walking away, and left them on foot under their plane.
test('only the player\'s own steps give the seat up, not being moved to clear ground', () => {
    const cab = readFileSync(new URL('../modes/cab.js', import.meta.url), 'utf8');
    assert.match(cab, /initialVehicleWalkedM = \(cabState\.initialVehicleWalkedM \|\| 0\) \+ \(extras\.horizontalDistM \|\| 0\)/);
    assert.match(cab, /walkedM: cabState\.initialVehicleWalkedM/);
});

test('the starting plane or boat is boarded from wherever that left the player', () => {
    const gta = readFileSync(new URL('../modes/gta.js', import.meta.url), 'utf8');
    const special = readFileSync(new URL('../world/gta-special-vehicles.js', import.meta.url), 'utf8');
    assert.match(gta, /anywhereId: allowUnreachable \? expectedId : null/);
    assert.match(special, /if \(anywhereId != null && String\(vehicle\.id\) !== String\(anywhereId\)\) continue;/);
    assert.match(special, /\(anywhereId == null && distanceM > vehicle\.enterDistanceM\)/);
});
