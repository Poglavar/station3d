import test from 'node:test';
import assert from 'node:assert/strict';

import { inferLaneConnections } from '../core/lane-connection-inference.js';

// Lanes are [x, z] with z pointing south. A road of `count` lanes, each 3 m wide,
// runs from `from` to `to`; lane 0 is the leftmost one.
function road(sectionId, fromNode, toNode, from, to, count = 1, turns = []) {
    const length = Math.hypot(to[0] - from[0], to[1] - from[1]);
    const right = [-(to[1] - from[1]) / length, (to[0] - from[0]) / length];
    return Array.from({ length: count }, (_, i) => {
        const offset = (i - (count - 1) / 2) * 3;
        const move = p => [p[0] + right[0] * offset, p[1] + right[1] * offset];
        return {
            id: `${sectionId}:${i}`, sectionId, fromNode, toNode, direction: 'forward', kind: 'driving',
            turn: turns[i] || null, rightClearM: (count - 1 - i) * 3, points: [move(from), move(to)],
        };
    });
}
const infer = (lanes, extra = {}) => inferLaneConnections({
    lanes, connections: [], nodes: [{ id: 'n', unresolved: true }], ...extra,
}).map(c => `${c.fromLaneId}>${c.toLaneId} ${c.turnType}`).sort();

test('a multi-lane road continues lane by lane past an unresolved side street', () => {
    const lanes = [
        ...road('in', 'a', 'n', [-100, 0], [-8, 0], 3),
        ...road('out', 'n', 'b', [8, 0], [100, 0], 3),
        ...road('side', 'n', 'c', [0, 8], [0, 80], 1),
    ];
    assert.deepEqual(infer(lanes), [
        'in:0>out:0 through', 'in:1>out:1 through', 'in:2>out:2 through', 'in:2>side:0 right',
    ]);
});

test('left turns start in the left lane and turn arrows are obeyed', () => {
    const exits = [
        ...road('out', 'n', 'b', [8, 0], [100, 0], 1),
        ...road('north', 'n', 'c', [0, -8], [0, -80], 1),
    ];
    assert.deepEqual(infer([...road('in', 'a', 'n', [-100, 0], [-8, 0], 2), ...exits]), [
        'in:0>north:0 left', 'in:0>out:0 through', 'in:1>out:0 through',
    ]);
    assert.deepEqual(infer([...road('in', 'a', 'n', [-100, 0], [-8, 0], 2, ['left', 'through']), ...exits]), [
        'in:0>north:0 left', 'in:1>out:0 through',
    ]);
});

test('every lane has a way on at a T-junction', () => {
    const connections = infer([
        ...road('in', 'a', 'n', [-100, 0], [-8, 0], 3),
        ...road('north', 'n', 'c', [0, -8], [0, -80], 1),
        ...road('south', 'n', 'd', [0, 8], [0, 80], 1),
    ]);
    for (const lane of ['in:0', 'in:1', 'in:2']) {
        assert.ok(connections.some(c => c.startsWith(`${lane}>`)), `${lane} is a dead end`);
    }
});

test('resolved nodes, existing connections and U-turns are left alone', () => {
    const lanes = [
        ...road('in', 'a', 'n', [-100, 0], [-8, 0], 1),
        ...road('out', 'n', 'b', [8, 0], [100, 0], 1),
        ...road('back', 'n', 'a', [-8, -4], [-100, -4], 1),
    ];
    assert.deepEqual(infer(lanes, { nodes: [{ id: 'n' }] }), []);
    assert.deepEqual(infer(lanes, { connections: [{ fromLaneId: 'in:0', toLaneId: 'back:0' }] }), []);
    assert.deepEqual(infer(lanes), ['in:0>out:0 through']);
});

test('the connector joins both lanes smoothly', () => {
    const [connection] = inferLaneConnections({
        lanes: [
            ...road('in', 'a', 'n', [-100, 0], [-8, 0]),
            ...road('south', 'n', 'd', [0, 8], [0, 80]),
        ],
        nodes: [{ id: 'n', unresolved: true }],
    });
    assert.deepEqual(connection.points[0], [-8, 0]);
    assert.deepEqual(connection.points.at(-1), [0, 8]);
    for (let i = 2; i < connection.points.length; i += 1) {
        const [a, b, c] = connection.points.slice(i - 2, i + 1);
        const bend = Math.abs(Math.atan2(c[1] - b[1], c[0] - b[0]) - Math.atan2(b[1] - a[1], b[0] - a[0]));
        assert.ok(bend < 0.4, `a ${bend.toFixed(2)} rad kink at point ${i - 1}`);
    }
});
