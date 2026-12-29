import test from 'node:test';
import assert from 'node:assert/strict';

import {
    MAX_QUEUE_HOPS,
    JunctionReservations,
    crossingMeetsApproach,
    exitHasRoom,
    junctionQueueHops,
    laneHoldsVehicle,
    mayPullThroughDeadlock,
    shouldRequestJunction,
    standsAcross,
    stopLineDistanceM,
    stopLineSpeedLimitMps,
} from '../core/junction-flow.js';

// A 20 m crossroads: 1>2 runs east, 3>4 runs south across it, 5>6 runs east 10 m away.
const CONNECTORS = {
    '1>2': [[-10, 0], [10, 0]],
    '3>4': [[0, -10], [0, 10]],
    '5>6': [[-10, 14], [10, 14]],
    '1>7': [[-10, 0], [0, 2], [2, 10]],
    '8>2': [[0, 12], [4, 2], [10, 0]],
};
const junction = () => new JunctionReservations((from, to) => CONNECTORS[`${from}>${to}`]);

test('crossing cars take turns and the crossing frees once the rear bumper has left', () => {
    const j = junction();
    assert.equal(j.request('east', [[1, 2]], 0), true);
    assert.equal(j.request('south', [[3, 4]], 0), false);
    assert.equal(j.request('parallel', [[5, 6]], 0), true, 'paths that do not meet need no turn');
    j.leave('east', 1, 2, 30);
    j.advance('east', 29);
    assert.equal(j.request('south', [[3, 4]], 1), false, 'the rear is still on the crossing');
    j.advance('east', 30);
    assert.equal(j.request('south', [[3, 4]], 2), true);
});

test('cars leaving one lane queue instead of claiming, cars merging into one lane take turns', () => {
    const j = junction();
    assert.equal(j.request('a', [[1, 2]], 0), true);
    assert.equal(j.request('b', [[1, 7]], 0), true);
    assert.equal(j.request('c', [[8, 2]], 0), false);
});

test('a route over several connectors is claimed whole or not at all', () => {
    const j = junction();
    j.request('south', [[3, 4]], 0);
    assert.equal(j.request('long', [[5, 6], [1, 2]], 0), false);
    assert.equal(j.holds('long', 5, 6), false);
    j.release('south');
    assert.equal(j.request('long', [[5, 6], [1, 2]], 1), true);
    assert.equal(j.holds('long', 5, 6) && j.holds('long', 1, 2), true);
});

test('a car that has waited long is not overtaken forever', () => {
    const j = junction();
    j.request('first', [[1, 2]], 0);
    j.request('patient', [[3, 4]], 0);
    j.release('first');
    assert.equal(j.request('newcomer', [[1, 2]], 10), false);
    assert.equal(j.request('patient', [[3, 4]], 10), true);
    j.release('patient');
    j.request('newcomer', [[1, 2]], 11);
    assert.equal(j.holds('newcomer', 1, 2), true);
});

test('ambient cars wait for a player who will be on the crossing within seconds', () => {
    const player = { x: 0, z: -30, fwdX: 0, fwdZ: 1, speedMps: 12, lengthM: 4.5 };
    assert.equal(crossingMeetsApproach(CONNECTORS['1>2'], player), true);
    assert.equal(crossingMeetsApproach(CONNECTORS['1>2'], { ...player, speedMps: 0 }), false);
    assert.equal(crossingMeetsApproach(CONNECTORS['1>2'], { ...player, fwdZ: -1 }), false);
    assert.equal(crossingMeetsApproach(CONNECTORS['1>2'], { ...player, z: -80 }), false);
});

test('ambient cars stay out of a junction the player is standing in, but not forever', () => {
    const player = { x: 0, z: -3, fwdX: 0, fwdZ: 1, speedMps: 0, lengthM: 4.5, stuckForS: 3 };
    assert.equal(crossingMeetsApproach(CONNECTORS['1>2'], player), true);
    assert.equal(crossingMeetsApproach(CONNECTORS['1>2'], { ...player, z: -9 }), false);
    assert.equal(crossingMeetsApproach(CONNECTORS['1>2'], { ...player, stuckForS: 60 }), false);
});

test('the stop line is measured from the nose and can always be braked for', () => {
    const gapM = stopLineDistanceM({ laneLengthM: 50, distanceM: 40, vehicleLengthM: 4 });
    assert.ok(Math.abs(gapM - 7.6) < 1e-9);
    assert.equal(stopLineSpeedLimitMps(0), 0);
    assert.ok(stopLineSpeedLimitMps(5) < stopLineSpeedLimitMps(20));
    assert.equal(shouldRequestJunction(60, 10), false);
    assert.equal(shouldRequestJunction(15, 10), true);
});

test('a car enters a junction only when it fits on the far side', () => {
    assert.equal(exitHasRoom(null, { vehicleLengthM: 5 }), true);
    assert.equal(exitHasRoom({ rearM: 3, speedMps: 0 }, { vehicleLengthM: 5 }), false);
    assert.equal(exitHasRoom({ rearM: 6, speedMps: 0 }, { vehicleLengthM: 5 }), true);
    assert.equal(exitHasRoom({ rearM: 3, speedMps: 6 }, { vehicleLengthM: 5 }), true);
    assert.equal(laneHoldsVehicle(4, 4.5), false);
    assert.equal(laneHoldsVehicle(6, 4.5), true);
});

test('queue places count up from the stop line and never close into a ring', () => {
    assert.equal(junctionQueueHops({ first: true }), 1);
    assert.equal(junctionQueueHops({ leader: { queueHops: 2, headDot: 1 } }), 3);
    assert.equal(junctionQueueHops({ leader: { queueHops: 0, headDot: 1 } }), 0);
    assert.equal(junctionQueueHops({ leader: { queueHops: 2, headDot: 0 } }), 0);
    assert.equal(junctionQueueHops({ leader: { queueHops: MAX_QUEUE_HOPS, headDot: 1 } }), 0);
});

test('only the longest-stuck wedged car of a knot pulls through', () => {
    const car = (id, x, stuckForS, wedged = true) => ({ id, x, z: 0, stuckForS, wedged });
    const a = car('a', 0, 12), b = car('b', 5, 10), far = car('far', 60, 90);
    assert.equal(mayPullThroughDeadlock(a, [a, b, far]), true);
    assert.equal(mayPullThroughDeadlock(b, [a, b, far]), false);
    assert.equal(mayPullThroughDeadlock(car('c', 0, 4), []), false);
    assert.equal(mayPullThroughDeadlock(car('d', 0, 30, false), []), false);
    const tie = car('b', 5, 12);
    assert.equal(mayPullThroughDeadlock(a, [a, tie]) && mayPullThroughDeadlock(tie, [a, tie]), false);
});

test('a leader in the same lane does not stand across the way', () => {
    const ego = { x: 0, z: 0, fwdX: 1, fwdZ: 0, lengthM: 4.5 };
    assert.equal(standsAcross(ego, { ...ego, x: 6 }), false);
    assert.equal(standsAcross(ego, { ...ego, x: 1, z: 2 }), true);
    assert.equal(standsAcross(ego, { ...ego, x: 6, fwdX: 0, fwdZ: 1 }), true);
});
