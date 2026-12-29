import test from 'node:test';
import assert from 'node:assert/strict';

import { openSolidLines } from '../core/solid-line-openings.js';
import { createDrivingRulesTracker } from '../core/driving-rules-tracker.js';

const line = { sourceWayId: '7', points: [{ x: 0, z: -20 }, { x: 0, z: 20 }] };
const turn = [[-10, 0], [10, 0]];

function penalties(solidLines, z) {
    const tracker = createDrivingRulesTracker();
    for (let x = -5; x <= 5; x += 0.4) {
        tracker.update({ dt: 0.05, x, z, headingDeg: 90, speedMps: 8, topology: { solidLines } });
    }
    return tracker.getSnapshot().counts.solidLine;
}

test('a permitted turn across a solid line is no offence, the rest of the line still is', () => {
    const opened = openSolidLines([line], [turn]);
    assert.equal(opened.length, 2);
    assert.ok(opened.every(part => part.sourceWayId === '7'));
    assert.equal(penalties([line], 0.1), 1);
    assert.equal(penalties(opened, 0.1), 0);
    assert.equal(penalties(opened, 1.2), 0);
    assert.equal(penalties(opened, 8), 1);
});

test('a lane beside a solid line leaves it untouched', () => {
    const lane = [[1.6, -20], [1.6, 20]];
    assert.deepEqual(openSolidLines([line], [lane]), [line]);
});
