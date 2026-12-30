import test from 'node:test';
import assert from 'node:assert/strict';

import { createLaneSegmentIndex, openWallForLanes } from '../core/lane-wall-openings.js';

const lane = [[0, -40], [0, 0], [0, 40]];
const wall = { ax: -10, az: 5, bx: 10, bz: 5, baseY: 100, topY: 110, normalX: 0, normalZ: 1 };
const open = (w, paths = [lane], roadY = 100) => (
    openWallForLanes(w, createLaneSegmentIndex(paths), () => roadY)
        .map(part => [part.ax, part.az, part.bx, part.bz].map(v => Math.round(v * 100) / 100))
);

test('a lane through a wall leaves a gap one lane wide', () => {
    assert.deepEqual(open(wall), [[-10, 5, -1.5, 5], [1.5, 5, 10, 5]]);
    assert.equal(openWallForLanes(wall, createLaneSegmentIndex([lane]), () => 100)[0].normalZ, 1);
});

test('a wall that reaches into the lane from the side is cut back', () => {
    assert.deepEqual(open({ ...wall, ax: 1, bx: 10 }), [[1.5, 5, 10, 5]]);
    // The side wall of an archway narrower than a lane.
    assert.deepEqual(open({ ...wall, ax: 1.2, az: 5, bx: 1.2, bz: 15 }), []);
});

test('two lanes side by side open one wide gap', () => {
    assert.deepEqual(open(wall, [lane, lane.map(([x, z]) => [x + 2.8, z])]), [[-10, 5, -1.5, 5], [4.3, 5, 10, 5]]);
});

test('walls beside the lane, below a bridge or above the road keep standing', () => {
    const whole = [[-10, 5, 10, 5]];
    assert.deepEqual(open({ ...wall, ax: 2, bx: 10 }), [[2, 5, 10, 5]]);
    assert.deepEqual(open(wall, [[[0, 20], [0, 40]]]), whole);
    assert.deepEqual(open(wall, [lane], 110), whole);
    assert.deepEqual(open({ ...wall, baseY: 104 }), whole);
    assert.deepEqual(open(wall, [lane], null), whole);
});
