import test from 'node:test';
import assert from 'node:assert/strict';

import {
    MAX_QUEUE_HOPS,
    JunctionReservations,
    crossingMeetsApproach,
    exitHasRoom,
    isHeldUpBy,
    leadsOutOfJunction,
    junctionQueueHops,
    laneHoldsVehicle,
    aheadOnRoute,
    mayPullThroughDeadlock,
    queuedLengthM,
    shouldRequestJunction,
    standsAcross,
    standsInQueue,
    stopLineDistanceM,
    stopLineSpeedLimitMps,
} from '../core/junction-flow.js';
import { VehicleSpatialIndex } from '../core/vehicle-obb-collision.js';

// A 20 m crossroads: 1>2 runs east, 3>4 runs south across it, 5>6 runs east 10 m away.
const CONNECTORS = {
    '1>2': [[-10, 0], [10, 0]],
    '3>4': [[0, -10], [0, 10]],
    '5>6': [[-10, 14], [10, 14]],
    '1>7': [[-10, 0], [0, 2], [2, 10]],
    '8>2': [[0, 12], [4, 2], [10, 0]],
    '9>10': [[4, 10], [4, 20]],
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
    // Rolling now, but it will stop at the end of a lane that holds only one car.
    const rolling = { rearM: 3, speedMps: 6, queueM: queuedLengthM(4.5) };
    assert.equal(exitHasRoom(rolling, { vehicleLengthM: 4.5, laneLengthM: 7.5 }), false);
    assert.equal(exitHasRoom(rolling, { vehicleLengthM: 4.5, laneLengthM: 40 }), true);
    assert.equal(exitHasRoom({ ...rolling, queueM: 0 }, { vehicleLengthM: 4.5, laneLengthM: 7.5 }), true, 'it drives on');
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

test('a car does not give way to one that stands behind it', () => {
    // 'late' waited longer and 'claimed' even holds a crossing, but both stand in a
    // queue behind 'front', which alone can move.
    const blockers = { late: 'claimed', claimed: 'front', front: null };
    const behindFront = id => isHeldUpBy(id, 'front', at => blockers[at]);
    const j = junction();
    j.request('claimed', [[3, 4]], 0);
    j.request('late', [[8, 2]], 0);
    assert.equal(j.request('front', [[1, 2]], 20), false);
    assert.equal(j.request('front', [[1, 2]], 20, behindFront), true);

    assert.equal(isHeldUpBy('front', 'late', at => blockers[at]), false);
    const ring = { a: 'b', b: 'a' };
    assert.equal(isHeldUpBy('a', 'c', at => ring[at]), false, 'a ring ends the search');
});

test('a player standing behind standing traffic counts as part of the queue', () => {
    const player = { id: 'player', x: 0, y: 0, z: 0, fwdX: 0, fwdZ: 1, heading: 0, lengthM: 4.5, widthM: 1.8, heightM: 1.5, speedMps: 0 };
    const queued = (id, z, speedMps = 0, vehicle = player) => {
        const index = new VehicleSpatialIndex();
        index.set(id, { ...player, id, z, speedMps });
        return standsInQueue(vehicle, index);
    };
    assert.equal(queued('car:1', 7), true);
    assert.equal(queued('car:1', 7, 6), false, 'the traffic ahead is moving off');
    assert.equal(queued('car:1', 30), false);
    assert.equal(queued('parked:1', 7), false);
    assert.equal(queued('car:1', 7, 0, { ...player, speedMps: 5 }), false);
});

test('two cars that each wait for a car queued behind the other do not wait for ever', () => {
    // 'a' and 'b' wait at two crossings; 'behindB' still stands on the crossing of
    // 'a', and 'behindA' on the crossing of 'b'.
    const j = junction();
    j.request('behindB', [[3, 4]], 0);
    j.request('behindA', [[5, 6]], 0);
    const blockedBy = { behindA: 'a', behindB: 'b' };
    const blockerOf = id => blockedBy[id] ?? j.refusedBy(id);
    const ask = (id, legs) => j.request(id, legs, 1, other => isHeldUpBy(other, id, blockerOf));
    assert.equal(ask('a', [[1, 2]]), false);
    assert.equal(j.refusedBy('a'), 'behindB');
    assert.equal(ask('b', [[9, 10]]), true);
});

test('a car further along the same lanes is a queue to join, also round a bend', () => {
    const lanes = [1, 2, 3];
    const car = { edgeIdx: 1, dist: 10 };
    assert.equal(aheadOnRoute(car, lanes, { edgeIdx: 1, dist: 16 }), true);
    assert.equal(aheadOnRoute(car, lanes, { edgeIdx: 1, dist: 4 }), false);
    assert.equal(aheadOnRoute(car, lanes, { edgeIdx: 3, dist: 1 }), true);
    assert.equal(aheadOnRoute(car, lanes, { edgeIdx: 1, inTurn: true, turnNextEdge: 2, turnDist: 3 }), true);
    assert.equal(aheadOnRoute(car, lanes, { edgeIdx: 1, inTurn: true, turnNextEdge: 9, turnDist: 3 }), false);
    assert.equal(aheadOnRoute(car, lanes, { edgeIdx: 7, inTurn: true, turnNextEdge: 2, turnDist: 3 }), false);
    const turning = { edgeIdx: 1, inTurn: true, turnNextEdge: 2, turnDist: 5 };
    assert.equal(aheadOnRoute(turning, lanes, { ...turning, turnDist: 9 }), true);
    assert.equal(aheadOnRoute(turning, lanes, { ...turning, turnDist: 2 }), false);
    assert.equal(aheadOnRoute(turning, lanes, { edgeIdx: 1, dist: 30 }), false);
});

test('a route through short lanes leaves the junction instead of going round in it', () => {
    // 1 → 2 → 3 → 1 is a ring of short lanes, 3 → 9 leaves it, 5 only leads back in.
    const next = { 1: [2], 2: [3], 3: [1, 9], 5: [1], 9: [] };
    const out = (lane, used, maxLanes) => leadsOutOfJunction(lane, {
        nextOf: id => next[id], holdsCar: id => id === 9, used: new Set(used), maxLanes,
    });
    assert.equal(out(2, [1]), true);
    assert.equal(out(1, [2, 3]), false, 'the ring has been driven already');
    assert.equal(out(9, [1, 2, 3]), true);
    assert.equal(out(5, [], 2), false, 'too many lanes');
});

test('a knot that runs through trams is recognised too', () => {
    // Car 31 stands behind tram 3, which waits for car 102, and so on back to car 99.
    const blockers = { 31: 'tram:3', 'tram:3': 102, 102: 'tram:14', 'tram:14': 99 };
    assert.equal(isHeldUpBy(31, 99, id => blockers[id]), true);
    assert.equal(isHeldUpBy('tram:3', 7, id => blockers[id]), false);
});
