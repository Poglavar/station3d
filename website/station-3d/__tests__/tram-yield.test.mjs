import test from 'node:test';
import assert from 'node:assert/strict';

import { crossingMeetsApproach } from '../core/junction-flow.js';
import { tramAsVehicles, tramGround, tramInFrontOfCar, tramMustStopFor, tramSpotTaken } from '../core/tram-yield.js';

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
