// Finding a building's lifts in its floor plans: the shaft behind each
// sliding door, the same door on several storeys, and the leaves it slides.
import test from 'node:test';
import assert from 'node:assert/strict';
import { isSlidingDoorLeaf, planLifts, slidingDoorsOfPlan } from '../core/building-interior-lifts.js';

const frame = { at: (x, y) => [x, y] };
const box = (x0, z0, x1, z1) => [[x0, z0], [x1, z0], [x1, z1], [x0, z1]];
const wall = ring => ({ kind: 'wall', baseM: 0, heightM: 2.9, rings: [ring] });

// A 1.8 × 2 m shaft west of a hall, its door on x = 1.9 facing east.
function liftPlan() {
    return {
        openings: [{ kind: 'slidingDoor', a: [1.9, 0.5], b: [1.9, 1.5], sillM: 0, heightM: 2.1 }],
        parts3d: [
            wall(box(-0.2, -0.2, 0, 2.2)),
            wall(box(0, -0.2, 2, 0)),
            wall(box(0, 2, 2, 2.2)),
            wall(box(1.8, 0, 2, 0.5)),
            wall(box(1.8, 1.5, 2, 2)),
            { kind: 'wall', baseM: 2.1, heightM: 0.8, rings: [box(1.8, 0.5, 2, 1.5)] },
            { kind: 'door', baseM: 0, heightM: 2.05, rings: [box(1.88, 0.5, 1.92, 1)] },
            { kind: 'door', baseM: 0, heightM: 2.05, rings: [box(1.88, 1, 1.92, 1.5)] },
            { kind: 'door', baseM: 0, heightM: 2.05, hinge: [5, 5], rings: [box(5, 5, 5.9, 5.04)] },
        ],
    };
}

test('a sliding door with walls close on both sides behind it is a lift, its landing on the open side', () => {
    const plan = liftPlan();
    const lifts = planLifts([0, 1, 2].map(key => ({ key, plan, frame, floorY: 10 + key * 3 })));
    assert.equal(lifts.length, 1);
    const [lift] = lifts;
    assert.deepEqual(lift.normal.map(v => Math.round(v) + 0), [1, 0], 'the landing is in the hall, east');
    assert.ok(Math.abs(lift.centre[0] - 0.95) < 0.05 && Math.abs(lift.centre[1] - 1) < 0.05, `shaft middle ${lift.centre}`);
    assert.ok(Math.abs(lift.widthM - 2) < 0.05 && Math.abs(lift.depthM - 1.9) < 0.05);
    assert.deepEqual(lift.stops.map(stop => stop.key), [0, 1, 2]);
    assert.deepEqual(lift.stops.map(stop => stop.floorY), [10, 13, 16]);
    assert.ok(lift.stops[1].landing[0] > 2.5, 'the walker waits in the hall');
    assert.equal(lift.stops[0].leaves.length, 2, 'its two leaves, not the hinged door');
});

test('a sliding door into an open hall on both sides is no lift, and a lift on one storey is none', () => {
    const open = liftPlan();
    open.parts3d = open.parts3d.filter(part => part.kind !== 'wall' || part.baseM > 0);
    assert.equal(planLifts([0, 1].map(key => ({ key, plan: open, frame, floorY: key * 3 }))).length, 0);
    assert.equal(planLifts([{ key: 0, plan: liftPlan(), frame, floorY: 0 }]).length, 0);
});

test('the lift\'s leaves are told apart from other doors', () => {
    const doors = slidingDoorsOfPlan(liftPlan(), frame);
    assert.equal(doors.length, 1);
    assert.equal(isSlidingDoorLeaf([box(1.88, 0.5, 1.92, 1)], doors), true);
    assert.equal(isSlidingDoorLeaf([box(5, 5, 5.9, 5.04)], doors), false);
});
