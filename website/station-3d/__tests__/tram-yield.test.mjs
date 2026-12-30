import test from 'node:test';
import assert from 'node:assert/strict';

import { crossingMeetsApproach } from '../core/junction-flow.js';
import {
    tramAsVehicles, tramFollowSpeedMps, tramGround, tramInFrontOfCar, tramLookAheadM, tramOnRoute, tramSpotTaken,
} from '../core/tram-yield.js';

const tram = (id, headX, headZ, fwdX, fwdZ, extra = {}) => ({
    id, headX, headZ, fwdX, fwdZ,
    tailX: headX - fwdX * 32, tailZ: headZ - fwdZ * 32,
    ...extra,
});

// The places of a 10 m section whose nose moves along +x from the nose of the tram.
const straightOn = Array.from({ length: 40 }, (_, i) => ({ arcM: i * 1.2, x: i * 1.2 - 5, z: 0, fwdX: 1, fwdZ: 0 }));
const aheadOf = (ego, ...others) => tramOnRoute(ego, straightOn, 10, others);

test('a tram stops for one ahead but not for one behind or on the opposite track', () => {
    const ego = tram(1, 0, 0, 1, 0);
    const ahead = aheadOf(ego, tram(2, 50, 0, 1, 0));
    assert.equal(ahead.id, 2);
    assert.ok(Math.abs(ahead.gapM - 18) < 1.3, `the gap runs to its tail: ${ahead.gapM}`);
    assert.equal(aheadOf(ego, tram(2, -34, 0, 1, 0)), null);
    assert.equal(aheadOf(ego, tram(2, 5, 3, -1, 0)), null);
});

test('a longer tram ahead leaves less room', () => {
    const ego = tram(1, 0, 0, 1, 0);
    const long = aheadOf(ego, tram(2, 60, 0, 1, 0)), short = aheadOf(ego, tram(2, 60, 0, 1, 0, { tailX: 40 }));
    assert.ok(Math.abs(short.gapM - long.gapM - 12) < 1.3);
    assert.ok(short.limitMps > long.limitMps);
});

test('a standing tram counts although a moving one is nearer', () => {
    const ego = tram(1, 0, 0, 1, 0);
    const moving = tram(2, 40, 0, 1, 0, { curSpeed: 9 });
    const standing = tram(3, 45, 1.5, 1, 0, { tailX: 15, curSpeed: 0 });
    assert.equal(aheadOf(ego, moving, standing).id, 3);
});

test('of two trams that touch only the one behind waits', () => {
    const front = tram(1, 0, 0, 1, 0), rear = tram(2, -4, 0, 1, 0);
    assert.equal(aheadOf(front, rear), null);
    assert.equal(tramOnRoute(rear, straightOn.map(at => ({ ...at, x: at.x - 4 })), 10, [front]).limitMps, 0);
});

test('a tram keeps more room the faster it goes', () => {
    assert.equal(tramFollowSpeedMps(1, 0), 0);
    const slow = tramFollowSpeedMps(10, 0), fast = tramFollowSpeedMps(30, 0);
    assert.ok(slow > 2 && fast > slow);
    assert.ok(tramFollowSpeedMps(3, 8) < 8, 'too close behind a moving one it drops back');
    assert.ok(tramLookAheadM(fast) >= 30, 'and it sees that far');
});

test('a tram never spawns on top of another one', () => {
    const placed = [tram(1, 0, 0, 1, 0)];
    const spot = (headX, z = 0, fwdX = 1) => [{ x: headX - fwdX * 16, z, fwdX, fwdZ: 0, lengthM: 32 }];
    assert.equal(tramSpotTaken(spot(20), placed), true);
    assert.equal(tramSpotTaken(spot(80), placed), false);
    assert.equal(tramSpotTaken(spot(0, 3.5, -1), placed), false);
});

test('a car stays at its stop line while a tram is on its route or about to be', () => {
    const route = [[0, -10], [0, 10]];
    const meets = t => tramAsVehicles(t).some(body => crossingMeetsApproach(route, body));
    const at = (headX, curSpeed) => ({ headX, headZ: 0, tailX: headX - 20, tailZ: 0, fwdX: 1, fwdZ: 0, curSpeed });
    assert.equal(meets(at(5, 0)), true, 'it stands across the route');
    assert.equal(meets(at(-15, 6)), true, 'it is about to cross');
    assert.equal(meets(at(-15, 0)), false, 'it waits before the route');
    assert.equal(meets(at(25, 6)), false, 'it has passed');
});

// Sections along a quarter circle of 20 m radius, from (0, 20) round to (20, 0).
const bentTram = {
    curSpeed: 0, headX: 0, headZ: 20, tailX: 20, tailZ: 0, fwdX: -1, fwdZ: 0,
    roofSections: [75, 45, 15].map(deg => {
        const a = deg * Math.PI / 180;
        return { cx: 20 * Math.cos(a), cz: 20 * Math.sin(a), fx: -Math.sin(a), fz: Math.cos(a), halfLen: 5 };
    }),
};

test('a tram in a curve blocks the road where its sections are, not along a straight line', () => {
    const meets = route => tramAsVehicles(bentTram).some(body => crossingMeetsApproach(route, body));
    assert.equal(meets([[12, 12], [18, 18]]), true, 'its middle section stands there');
    assert.equal(meets([[7, 7], [9, 9]]), false, 'the straight line from head to tail passes here');
});

test('a car stops before a tram in a curve and also with its nose already at it', () => {
    const inward = { fwdX: -Math.SQRT1_2, fwdZ: -Math.SQRT1_2, lengthM: 4.6, widthM: 1.8 };
    const at = distM => ({ ...inward, x: distM * Math.SQRT1_2, z: distM * Math.SQRT1_2 });
    assert.equal(tramInFrontOfCar(at(40), bentTram), false);
    assert.equal(tramInFrontOfCar(at(28), bentTram), true);
    assert.equal(tramInFrontOfCar(at(23.6), bentTram), true, 'nose against its side');
    assert.equal(tramInFrontOfCar(at(8), bentTram), false, 'already past it');
    const beside = { x: 3.2, z: 0, fwdX: 0, fwdZ: 1, lengthM: 4.6, widthM: 1.8 };
    const straight = { curSpeed: 0, headX: 0, headZ: 20, tailX: 0, tailZ: -20, fwdX: 0, fwdZ: 1 };
    assert.equal(tramInFrontOfCar(beside, straight), false, 'on the lane beside the track');
});

test('a car gives way to a tram that comes round a bend, along its rails', () => {
    // Heading +x now, but the rails turn towards +z and cross the route at x = 0.
    const comingTram = {
        curSpeed: 6, headX: -12, headZ: 0, tailX: -32, tailZ: 0, fwdX: 1, fwdZ: 0,
        wayAhead: [[-12, 0], [-8, 1], [-5, 4], [-3, 8], [-1, 14], [0, 18]],
    };
    const meets = (route, tramNow) => tramGround(tramNow).some(body => crossingMeetsApproach(route, body));
    assert.equal(meets([[-10, 13], [10, 13]], comingTram), true);
    assert.equal(meets([[4, -8], [4, 2]], comingTram), false, 'straight ahead is not its way');
    assert.equal(meets([[-10, 13], [10, 13]], { ...comingTram, curSpeed: 0, wayAhead: [] }), false, 'it stands');
});
