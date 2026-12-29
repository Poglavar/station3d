import test from 'node:test';
import assert from 'node:assert/strict';

import { tramMustStopFor, tramSpotTaken } from '../core/tram-yield.js';

const tram = (id, headX, headZ, fwdX, fwdZ, extra = {}) => ({
    id, headX, headZ, fwdX, fwdZ,
    tailX: headX - fwdX * 32, tailZ: headZ - fwdZ * 32,
    ...extra,
});

test('a tram stops for one ahead but not for one behind or on the opposite track', () => {
    const ego = tram(1, 0, 0, 1, 0);
    const probe = { x: 11, z: 0, tx: 1, tz: 0 };
    assert.equal(tramMustStopFor(ego, tram(2, 40, 0, 1, 0), probe), true);
    assert.equal(tramMustStopFor(ego, tram(2, -34, 0, 1, 0), { x: -36, z: 0, tx: 1, tz: 0 }), false);
    assert.equal(tramMustStopFor(ego, tram(2, 5, 3, -1, 0), probe), false);
});

test('beside a crossing only a tram that takes no turns is waited for', () => {
    const ego = tram(1, 0, 0, 1, 0);
    const probe = { x: 11, z: 0, tx: 1, tz: 0 };
    assert.equal(tramMustStopFor(ego, tram(2, 11, -2, 0, 1), probe), false);
    assert.equal(tramMustStopFor(ego, tram(2, 11, -2, 0, 1, { takesNoTurns: true }), probe), true);
});

test('direction is compared where the tracks meet, not where the tram is now', () => {
    const ego = tram(1, 0, 0, 0, 1);
    const oncoming = tram(2, 11, 10, -1, 0);
    assert.equal(tramMustStopFor(ego, oncoming, { x: 14, z: 10, tx: 1, tz: 0 }), false);
});

test('a tram never spawns on top of another one', () => {
    const placed = [tram(1, 0, 0, 1, 0)];
    const spot = { x: 0, z: 0, fwdX: 1, fwdZ: 0, lengthM: 32 };
    assert.equal(tramSpotTaken({ ...spot, x: 20 }, placed), true);
    assert.equal(tramSpotTaken({ ...spot, x: 80 }, placed), false);
    assert.equal(tramSpotTaken({ ...spot, x: 0, z: 3.5, fwdX: -1 }, placed), false);
});
