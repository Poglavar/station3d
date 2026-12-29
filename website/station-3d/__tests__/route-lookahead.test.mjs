import test from 'node:test';
import assert from 'node:assert/strict';
import { bendApproachSpeedMps, bendSpeedMps, pathOfPoints, sampleRouteAhead } from '../core/route-lookahead.js';

const lane = pathOfPoints([[0, 0], [20, 0]]);
const curve = pathOfPoints([[20, 0], [20, 28]]);
const beyond = pathOfPoints([[20, 28], [40, 28]]);
const sample = (stretches, arcs) => {
    const points = [];
    const reached = sampleRouteAhead(stretches, arcs, (p, arcM) => points.push([p.x, p.z, arcM]));
    assert.equal(reached, points.length);
    return points;
};

test('the junction curve between two lanes is part of the way ahead', () => {
    const stretches = [{ path: lane, fromM: 15 }, { path: curve, fromM: 0 }, { path: beyond, fromM: 0 }];
    assert.deepEqual(sample(stretches, [4, 9, 19, 35]), [[19, 0, 4], [20, 4, 9], [20, 14, 19], [22, 28, 35]]);
});

test('sampling stops where the known route ends and honours a later start on the next lane', () => {
    assert.deepEqual(sample([{ path: lane, fromM: 15 }], [4, 9, 19]), [[19, 0, 4]]);
    assert.deepEqual(sample([{ path: lane, fromM: 20 }, { path: beyond, fromM: 5 }], [3]), [[28, 28, 3]]);
});

const arc = (radiusM, angle, n = 24) => pathOfPoints(Array.from({ length: n + 1 }, (_, i) => [
    radiusM * Math.sin(angle * i / n), radiusM * (1 - Math.cos(angle * i / n)),
]));

test('a car slows down before a bend, and more for a tighter one', () => {
    const hairpin = arc(5, Math.PI);
    const wide = arc(20, Math.PI / 2);
    assert.equal(bendSpeedMps(lane), Infinity);
    assert.ok(Math.abs(bendSpeedMps(hairpin) - Math.sqrt(15)) < 0.15 * Math.sqrt(15));
    assert.ok(Math.abs(bendSpeedMps(wide) - Math.sqrt(60)) < 0.15 * Math.sqrt(60));
    const at = startM => bendApproachSpeedMps([{ path: lane, startM: 0 }, { path: hairpin, startM }]);
    assert.equal(at(0), bendSpeedMps(hairpin));
    assert.ok(at(5) > at(0) && at(5) < 8);
    assert.ok(at(30) > 13);
});
