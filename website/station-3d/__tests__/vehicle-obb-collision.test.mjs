import test from 'node:test';
import assert from 'node:assert/strict';

import {
    VehicleSpatialIndex,
    vehicleBumperHeadwayM,
    vehicleObbOverlaps,
    vehicleOverlapsBox,
    vehiclesShareVerticalBand,
} from '../core/vehicle-obb-collision.js';

test('vehicleObbOverlaps distinguishes true oriented footprints from adjacent lanes', () => {
    const sedanA = { x: 0, y: 10, z: 0, heading: 0, lengthM: 4.6, widthM: 1.84, heightM: 1.48 };
    const adjacentLane = { x: 3.1, y: 10, z: 0, heading: 0, lengthM: 4.6, widthM: 1.84, heightM: 1.48 };
    const bumperOverlap = { x: 0, y: 10, z: 4.3, heading: 0, lengthM: 4.6, widthM: 1.84, heightM: 1.48 };
    const angledCross = { x: 1.2, y: 10, z: 1.5, heading: Math.PI * 0.35, lengthM: 4.6, widthM: 1.84, heightM: 1.48 };

    assert.equal(vehicleObbOverlaps(sedanA, adjacentLane), false, '3.1 m parallel lane must not false-collide');
    assert.equal(vehicleObbOverlaps(sedanA, bumperOverlap), true, '4.3 m center spacing overlaps 4.6 m bumpers');
    assert.equal(vehicleObbOverlaps(sedanA, angledCross), true, 'angled intersection encroachment overlaps');
    assert.equal(
        vehicleOverlapsBox(sedanA, { x: 0, y: 10, z: 2.8, heading: Math.PI / 2, heightM: 1.5 }, 4.6, 1.84),
        true,
    );
});

test('3D vertical clearance gate prevents overpass and underpass false collisions while preserving sloped streets', () => {
    const underpassBus = { x: 0, y: 100.0, z: 0, heading: 0, lengthM: 12.0, widthM: 2.55, heightM: 3.1 };
    const overpassCar = { x: 0, y: 105.2, z: 0, heading: Math.PI / 2, lengthM: 4.6, widthM: 1.84, heightM: 1.48 };
    const hillFollower = { x: 0, y: 100.0, z: 0, heading: 0, lengthM: 4.6, widthM: 1.84, heightM: 1.48 };
    const hillLeader = { x: 0, y: 100.55, z: 4.2, heading: 0, lengthM: 4.6, widthM: 1.84, heightM: 1.48 };

    assert.equal(vehiclesShareVerticalBand(underpassBus, overpassCar), false);
    assert.equal(vehicleObbOverlaps(underpassBus, overpassCar), false, 'overpass car must never collide with underpass bus');
    assert.equal(vehicleObbOverlaps(hillFollower, hillLeader), true, '13% street slope keeps OBB collision active');
});

test('vehicleBumperHeadwayM prevents 10.8 m+ city bus interpenetration', () => {
    const busA = { lengthM: 11.4, widthM: 2.55, speedMps: 0 };
    const busB = { lengthM: 11.4, widthM: 2.55, speedMps: 0 };
    const sedan = { lengthM: 4.5, widthM: 1.82, speedMps: 10 };

    const busQueueSpacing = vehicleBumperHeadwayM(busA, busB, 2.0, 0);
    assert.ok(busQueueSpacing >= 13.4 - 1e-6, `two 11.4 m buses require >= 13.4 m center spacing, got ${busQueueSpacing}`);

    const movingFollowSpacing = vehicleBumperHeadwayM(sedan, busB, 2.0, 0.5);
    assert.ok(movingFollowSpacing >= (4.5 + 11.4) * 0.5 + 2.0 + 5.0 - 1e-6);
});

test('VehicleSpatialIndex detects swept-path blockers and true bumper-to-OBB forward conflicts', () => {
    const index = new VehicleSpatialIndex();
    // 12 m bus crossing perpendicularly 7 m ahead of ego's center (bus side is at z = 7 - 1.275 = 5.725 m)
    index.set('crossing-bus', {
        x: 0,
        y: 12,
        z: 7.0,
        heading: Math.PI / 2,
        lengthM: 12.0,
        widthM: 2.55,
        heightM: 3.0,
        speedMps: 0,
        isStatic: true,
    });
    // Overpass vehicle at the exact same XZ must be ignored!
    index.set('overpass-truck', {
        x: 0,
        y: 18.5,
        z: 4.0,
        heading: 0,
        lengthM: 7.4,
        widthM: 2.4,
        heightM: 3.1,
        speedMps: 0,
        isStatic: true,
    });

    const ego = { x: 0, y: 12, z: 0, heading: 0, lengthM: 4.6, widthM: 1.84, heightM: 1.48 };
    const conflict = index.nearestForwardConflict(ego, { selfId: 'ego', lookaheadM: 8.0 });
    assert.ok(conflict, 'should detect perpendicular crossing bus');
    assert.equal(conflict.id, 'crossing-bus', 'must ignore overpass truck and report crossing bus');
    // Ego front bumper is at z = 2.3; bus side face is at z = 7.0 - 1.275 = 5.725 -> true gap = 3.425 m
    assert.ok(Math.abs(conflict.gapM - 3.425) < 0.05, `expected ~3.425 m true bumper-to-side gap, got ${conflict.gapM}`);

    // Swept move from z = 0 to z = 11 must detect 'crossing-bus' even if end pose at z = 11 clears it!
    const afterPass = { ...ego, z: 11.5 };
    assert.equal(
        index.blocker('ego', afterPass, ego),
        'crossing-bus',
        'swept-pose interpolation catches tunneling through a perpendicular bus',
    );
});

test('nearestPathConflict catches curved roundabout leaders missed by straight ray lookahead', () => {
    const index = new VehicleSpatialIndex();
    // Quarter-circle roundabout curve (radius 20 m): ego at (20, 0) heading +Z; leader 9 m along arc (~25 deg)
    const R = 20;
    const leaderAngle = 9.0 / R;
    index.set('leader', {
        x: R * Math.cos(leaderAngle),
        y: 120,
        z: R * Math.sin(leaderAngle),
        fwdX: -Math.sin(leaderAngle),
        fwdZ: Math.cos(leaderAngle),
        lengthM: 4.6,
        widthM: 1.84,
        heightM: 1.5,
        speedMps: 0,
        isRoundabout: true,
    });
    const ego = {
        x: R,
        y: 120,
        z: 0,
        fwdX: 0,
        fwdZ: 1,
        heading: 0,
        lengthM: 4.6,
        widthM: 1.84,
        heightM: 1.5,
        isRoundabout: true,
    };
    const samples = [2.2, 4.4, 6.8, 9.4, 12.2].map((arcM) => {
        const a = arcM / R;
        return {
            arcM,
            x: R * Math.cos(a),
            y: 120,
            z: R * Math.sin(a),
            fwdX: -Math.sin(a),
            fwdZ: Math.cos(a),
            heading: Math.atan2(-Math.sin(a), Math.cos(a)),
        };
    });
    const hit = index.nearestPathConflict(ego, samples, { selfId: 'ego' });
    assert.ok(hit, 'curved path-swept OBB must detect roundabout leader');
    assert.equal(hit.id, 'leader');
    assert.ok(hit.gapM < 5.5 && hit.gapM >= 0, `expected reasonable curved bumper gap, got ${hit.gapM}`);
});

test('nearestForwardConflict breaks symmetric 0 m/s angled deadlocks deterministically and grants roundabout priority', () => {
    const index = new VehicleSpatialIndex();
    // Realistic 45-degree roundabout merge: car-a is inside the roundabout ring heading +Z,
    // car-b is approaching from the right merging into the ring ahead of car-a.
    index.set('car-a', {
        x: 0, y: 120, z: 0, fwdX: 0, fwdZ: 1, lengthM: 4.5, widthM: 1.82, heightM: 1.5,
        speedMps: 0, stuckForS: 3.5, priority: 0.9, isRoundabout: true,
    });
    index.set('car-b', {
        x: 2.8, y: 120, z: 5.5, fwdX: -Math.SQRT1_2, fwdZ: -Math.SQRT1_2, lengthM: 4.5, widthM: 1.82, heightM: 1.5,
        speedMps: 0, stuckForS: 3.5, priority: 0.2, isRoundabout: false,
    });
    const conflictForA = index.nearestForwardConflict(index.positions.get('car-a'), { selfId: 'car-a', lookaheadM: 10 });
    const conflictForB = index.nearestForwardConflict(index.positions.get('car-b'), { selfId: 'car-b', lookaheadM: 10 });
    assert.equal(conflictForA, null, 'vehicle inside roundabout with higher priority proceeds without deadlocking');
    assert.ok(conflictForB, 'entering vehicle must still yield to roundabout vehicle');
});

test('nearestPathConflict ignores a car behind, even bumper to bumper', () => {
    const index = new VehicleSpatialIndex();
    const car = (x, id) => index.set(id, { x, z: 0, heading: Math.PI / 2, lengthM: 4.5, widthM: 1.8, speedMps: 0 });
    const ego = { id: 'ego', x: 0, z: 0, heading: Math.PI / 2, lengthM: 4.5, widthM: 1.8 };
    const path = [2.2, 4.4, 6.8, 9.4].map(arcM => ({ x: arcM, z: 0, heading: Math.PI / 2, arcM }));
    car(-4.6, 'behind');
    assert.equal(index.nearestPathConflict(ego, path, { selfId: 'ego' }), null);
    car(8, 'ahead');
    assert.equal(index.nearestPathConflict(ego, path, { selfId: 'ego' })?.id, 'ahead');
});
