import test from 'node:test';
import assert from 'node:assert/strict';
import { kerbParkingSpot } from '../core/kerb-parking.js';

// Lanes run along x at the given z, each with its driving direction to +x.
const spotBeside = (...laneZ) => kerbParkingSpot({
    lane: { x: 0, z: 0, tx: 1, tz: 0 },
    laneWidthM: 3,
    carWidthM: 1.84,
    carLengthM: 4.65,
    centreDistanceM: (x, z, withinM) => {
        const distanceM = Math.min(...laneZ.map(at => Math.abs(z - at)));
        return distanceM <= withinM ? distanceM : Infinity;
    },
});

test('a parked car stands on the right of its lane and leaves the whole lane free', () => {
    const spot = spotBeside(0, -3);
    assert.equal(spot.x, 0);
    assert.ok(spot.z - 1.84 / 2 > 1.5);
});

test('no car is parked where another lane runs', () => {
    assert.equal(spotBeside(0, 3), null);
    assert.equal(spotBeside(0, 1.2), null);
});
