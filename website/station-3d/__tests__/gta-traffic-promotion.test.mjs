import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import RAPIER from '@dimforge/rapier3d-compat';

import {
    planTrafficPhysicsBubble,
    promotedTrafficRouteMayAdvance,
    promotedTrafficRouteStepM,
    railBodyStep,
    strandedSeconds,
    trafficGuidanceCommand,
    trafficPhysicsMode,
    trafficRideVelocityY,
    trafficSpawnHasClearance,
} from '../core/gta-traffic-promotion.js';
import { GTA_TRAFFIC_TUNING } from '../core/gta-config.js';

const carsSource = await readFile(new URL('../world/cars.js', import.meta.url), 'utf8');
const gtaSource = await readFile(new URL('../modes/gta.js', import.meta.url), 'utf8');

test('traffic physics uses enter/retire hysteresis without duplicating identities', () => {
    const plan = planTrafficPhysicsBubble({
        obstacles: [
            { id: 'new-near', state: 'moving', x: 70, z: 0 },
            { id: 'new-between', state: 'moving', x: 90, z: 0 },
            { id: 'existing-between', state: 'moving', x: 100, z: 0 },
            { id: 'existing-far', state: 'moving', x: 130, z: 0 },
            { id: 'new-near', state: 'moving', x: 75, z: 0 },
        ],
        existingIds: ['existing-between', 'existing-far'],
        enterRadiusM: 80,
        retireRadiusM: 120,
        maxBodies: 8,
    });
    assert.deepEqual(plan.selected.map(candidate => candidate.id), [
        'existing-between',
        'new-near',
    ]);
    assert.deepEqual(plan.retireIds, ['existing-far']);
});

test('contacting and already-promoted cars win a hard capacity decision', () => {
    const plan = planTrafficPhysicsBubble({
        obstacles: [
            { id: 'nearest-new', state: 'moving', x: 1, z: 0 },
            { id: 'existing', state: 'moving', x: 40, z: 0 },
            { id: 'contacting', state: 'moving', x: 140, z: 0 },
        ],
        existingIds: ['existing', 'contacting'],
        contactingIds: ['contacting'],
        enterRadiusM: 80,
        retireRadiusM: 120,
        maxBodies: 2,
    });
    assert.deepEqual(plan.selected.map(candidate => candidate.id), ['contacting', 'existing']);
    assert.equal(plan.capacityHit, true);
    assert.deepEqual(plan.retireIds, []);
});

test('moving cars are dynamic while parked and wrecked obstacles stay kinematic', () => {
    assert.equal(trafficPhysicsMode({ state: 'moving' }), 'dynamic');
    assert.equal(trafficPhysicsMode({ state: 'parked' }), 'kinematic');
    assert.equal(trafficPhysicsMode({ state: 'wrecked' }), 'kinematic');
});

test('traffic bubble rejects malformed candidates and returns deterministic IDs', () => {
    const plan = planTrafficPhysicsBubble({
        obstacles: [
            { id: 'b', state: 'moving', x: 10, z: 0 },
            { id: '', state: 'moving', x: 0, z: 0 },
            { id: 'bad', state: 'moving', x: Number.NaN, z: 0 },
            { id: 'a', state: 'moving', x: -10, z: 0 },
        ],
        maxBodies: 8,
    });
    assert.deepEqual(plan.selected.map(candidate => candidate.id), ['a', 'b']);
});

test('dynamic route guidance is acceleration-capped and preserves vertical velocity', () => {
    const command = trafficGuidanceCommand({
        translation: { x: 0, z: 0 },
        velocity: { x: 0, y: -2, z: 0 },
        yaw: 0,
        angularVelocity: { x: 0.2, y: 0, z: -0.1 },
        target: { x: 100, z: 0, heading: Math.PI / 2, speedMps: 20 },
        dt: 1 / 60,
        tuning: GTA_TRAFFIC_TUNING,
    });
    assert.ok(
        Math.hypot(command.linearVelocity.x, command.linearVelocity.z)
            <= GTA_TRAFFIC_TUNING.maxRecoveryAccelerationMps2 / 60 + 1e-9,
    );
    assert.equal(command.linearVelocity.y, -2);
    assert.equal(command.angularVelocity.x, 0.2);
    assert.equal(command.angularVelocity.z, -0.1);
    assert.equal(command.angularVelocity.y, GTA_TRAFFIC_TUNING.maxYawRateRadS);
});

test('dynamic route guidance turns across the short side of the angle wrap', () => {
    const command = trafficGuidanceCommand({
        translation: { x: 0, z: 0 },
        velocity: { x: 0, y: 0, z: 0 },
        yaw: Math.PI - 0.05,
        angularVelocity: { x: 0, y: 0, z: 0 },
        target: { x: 0, z: 0, heading: -Math.PI + 0.05, speedMps: 0 },
        dt: 1 / 60,
        tuning: GTA_TRAFFIC_TUNING,
    });
    assert.ok(command.angularVelocity.y > 0);
    assert.ok(command.angularVelocity.y < 0.3);
});

test('a promoted route shadow pauses before it can escape a blocked physical car', () => {
    assert.equal(promotedTrafficRouteMayAdvance({
        actual: { x: 0, z: 0, speedMps: 0 },
        target: { x: 1.49, z: 0 },
        tuning: GTA_TRAFFIC_TUNING,
    }), true);
    assert.equal(promotedTrafficRouteMayAdvance({
        actual: { x: 0, z: 0, speedMps: 0 },
        target: { x: 1.51, z: 0 },
        tuning: GTA_TRAFFIC_TUNING,
    }), false);
    assert.equal(promotedTrafficRouteMayAdvance({
        actual: { x: 0, z: 0, speedMps: 10 },
        target: { x: 4.99, z: 0 },
        tuning: GTA_TRAFFIC_TUNING,
    }), true, 'a moving body may use the bounded speed-scaled lead');
    assert.equal(promotedTrafficRouteMayAdvance({
        actual: { x: 0, z: 0, speedMps: 10 },
        target: { x: 5.01, z: 0 },
        tuning: GTA_TRAFFIC_TUNING,
    }), false, 'the configured hard cap always wins');
});

test('a promoted route shadow freezes on malformed poses', () => {
    assert.equal(promotedTrafficRouteMayAdvance({
        actual: { x: null, z: 0, speedMps: 0 },
        target: { x: 0, z: 0 },
        tuning: GTA_TRAFFIC_TUNING,
    }), false);
});

test('the route leash and upright-only traffic rotation are wired into GTA', () => {
    const promotedRoute = carsSource.slice(
        carsSource.indexOf('function updatePromotedTrafficRoute'),
        carsSource.indexOf('// Per-frame across the global car pool'),
    );
    const trafficBody = gtaSource.slice(
        gtaSource.indexOf('function makeTrafficBody'),
        gtaSource.indexOf('function syncTraffic'),
    );
    assert.match(promotedRoute, /promotedTrafficRouteMayAdvance\(\{/,
        'the tested route policy must gate the live shadow simulation');
    assert.match(trafficBody, /\.enabledRotations\(false, true, false\)/,
        'simple traffic cuboids may yaw but must not roll onto their doors');
});

test('traffic spawning rejects overlapping bodies but permits adjacent lanes', () => {
    const candidate = {
        x: 0,
        z: 0,
        heading: 0,
        widthM: 1.8,
        lengthM: 4.5,
    };
    assert.equal(trafficSpawnHasClearance(candidate, [{
        x: 0,
        z: 3,
        heading: 0,
        widthM: 1.8,
        lengthM: 4.5,
    }]), false, 'a short same-lane headway would begin in penetration');
    assert.equal(trafficSpawnHasClearance(candidate, [{
        x: 3.5,
        z: 0,
        heading: Math.PI,
        widthM: 1.8,
        lengthM: 4.5,
    }]), true, 'the opposing lane must remain available');
    assert.equal(trafficSpawnHasClearance(candidate, [{
        x: 0,
        z: 0,
        heading: Math.PI / 2,
        widthM: 1.8,
        lengthM: 4.5,
    }]), false, 'crossing physical footprints also overlap');
});

test('traffic spawning refuses malformed candidates instead of inventing zero coordinates', () => {
    assert.equal(trafficSpawnHasClearance({
        x: null,
        z: 0,
        widthM: 1.8,
        lengthM: 4.5,
    }), false);
});

test('a body ahead of its route shadow lets the shadow catch up', () => {
    const target = { x: 0, z: 0, heading: 0, speedMps: 0 };
    const tuning = GTA_TRAFFIC_TUNING;
    assert.equal(promotedTrafficRouteMayAdvance({ actual: { x: 0, z: 12 }, target, tuning }), true);
    assert.equal(promotedTrafficRouteMayAdvance({ actual: { x: 0, z: -12 }, target, tuning }), false);
});

test('ambient cars ride at the height of their route without jumping', () => {
    const at = (wheelY, routeY) => trafficRideVelocityY({ wheelY, routeY, tuning: GTA_TRAFFIC_TUNING });
    assert.equal(at(100, 100), 0);
    assert.ok(at(99.9, 100) > 0 && at(100.1, 100) < 0);
    assert.equal(at(90, 100), GTA_TRAFFIC_TUNING.maxRideHeightMps);
    assert.equal(at(100, undefined), 0);
});

test('a promoted car moves off and crosses a kerb under route guidance alone', async () => {
    await RAPIER.init();
    const world = new RAPIER.World({ x: 0, y: -9.81, z: 0 });
    const dt = 1 / 60;
    world.timestep = dt;
    world.createCollider(RAPIER.ColliderDesc.cuboid(20, 0.5, 60).setTranslation(0, -0.5, 0).setFriction(1));
    world.createCollider(RAPIER.ColliderDesc.cuboid(20, 0.07, 1).setTranslation(0, 0.07, 10).setFriction(1));
    const halfY = 0.72, clearanceM = GTA_TRAFFIC_TUNING.groundClearanceM;
    const body = world.createRigidBody(RAPIER.RigidBodyDesc.dynamic()
        .setTranslation(0, halfY, 0).enabledRotations(false, true, false).setGravityScale(0)
        .setLinearDamping(GTA_TRAFFIC_TUNING.linearDamping));
    world.createCollider(RAPIER.ColliderDesc.cuboid(0.9, halfY - clearanceM * 0.5, 2.3)
        .setTranslation(0, clearanceM * 0.5, 0)
        .setDensity(GTA_TRAFFIC_TUNING.bodyDensityKgM3).setFriction(0.9), body);
    for (let step = 0; step < 240; step += 1) {
        const translation = body.translation();
        const velocity = { ...body.linvel() };
        velocity.y = trafficRideVelocityY({ wheelY: translation.y - halfY, routeY: 0, tuning: GTA_TRAFFIC_TUNING });
        const command = trafficGuidanceCommand({
            translation, velocity, yaw: 0, angularVelocity: body.angvel(),
            target: { x: 0, z: translation.z + 2, heading: 0, speedMps: 8 },
            dt, tuning: GTA_TRAFFIC_TUNING,
        });
        body.setLinvel(command.linearVelocity, true);
        body.setAngvel(command.angularVelocity, true);
        world.step();
    }
    assert.ok(body.translation().z > 20, `the car only reached z=${body.translation().z.toFixed(1)}`);
    world.free();
    assert.match(gtaSource, /velocity\.y = trafficRideVelocityY\(\{/);
    assert.match(gtaSource, /\.setGravityScale\(0\)/);
});

test('a tram hits a standing car at tram speed, whatever the frame rate', async () => {
    await RAPIER.init();
    const dt = 1 / 60;
    const speedMps = 7;
    for (const stepsPerFrame of [1, 3, 4]) {
        const world = new RAPIER.World({ x: 0, y: 0, z: 0 });
        world.timestep = dt;
        const tram = world.createRigidBody(RAPIER.RigidBodyDesc.kinematicPositionBased());
        world.createCollider(RAPIER.ColliderDesc.cuboid(1.2, 1.5, 7), tram);
        const car = world.createRigidBody(RAPIER.RigidBodyDesc.dynamic().setTranslation(0, 0, 11));
        world.createCollider(RAPIER.ColliderDesc.cuboid(0.9, 0.7, 2.2).setDensity(150), car);
        let fastest = 0;
        const to = { x: 0, y: 0, z: 0, heading: 0 };
        for (let step = 0; step < 90; step += 1) {
            if (step % stepsPerFrame === 0) to.z += speedMps * dt * stepsPerFrame;
            const next = railBodyStep({ from: { ...tram.translation(), heading: 0 }, to, speedMps, dt });
            assert.equal(next.teleport, false);
            tram.setNextKinematicTranslation(next);
            world.step();
            fastest = Math.max(fastest, car.linvel().z);
        }
        assert.ok(Math.abs(tram.translation().z - to.z) < 0.5, 'the body keeps up with the tram');
        assert.ok(fastest > 5 && fastest < 13, `car thrown at ${fastest.toFixed(1)} m/s`);
        world.free();
    }
    const far = railBodyStep({ from: { x: 0, y: 0, z: 0, heading: 0 }, to: { x: 0, y: 0, z: 40, heading: 1 }, speedMps, dt });
    assert.deepEqual([far.teleport, far.z, far.heading], [true, 40, 1]);
});

test('only a car that stands far off its route counts as stranded', () => {
    const after = (seconds, state) => {
        let strandedS = 0;
        for (let t = 0; t < seconds; t += 0.05) {
            strandedS = strandedSeconds({ strandedS, dt: 0.05, tuning: GTA_TRAFFIC_TUNING, ...state });
        }
        return strandedS >= GTA_TRAFFIC_TUNING.strandedAfterS;
    };
    assert.equal(after(8, { distanceM: 9, speedMps: 0 }), true);
    assert.equal(after(4, { distanceM: 9, speedMps: 0 }), false);
    assert.equal(after(8, { distanceM: 9, speedMps: 3 }), false);
    assert.equal(after(8, { distanceM: GTA_TRAFFIC_TUNING.routeTargetMaxLeadM, speedMps: 0 }), false);
});

test('the route shadow of a car that stays stuck returns to it instead of dragging it on', () => {
    // Heading +z; the body is held at z = 0 and the shadow has got 4 m ahead.
    const run = seconds => {
        const hold = {};
        let z = 4;
        for (let t = 0; t < seconds; t += 0.05) {
            z += promotedTrafficRouteStepM({
                hold, stepM: 0, dt: 0.05, tuning: GTA_TRAFFIC_TUNING,
                actual: { x: 0, z: 0, speedMps: 0 }, target: { x: 0, z, heading: 0 },
            });
        }
        return z;
    };
    assert.equal(run(GTA_TRAFFIC_TUNING.routeTargetRecallAfterS - 0.5), 4, 'a short hold-up only pauses it');
    assert.ok(run(8) < 0.05);

    const step = z => promotedTrafficRouteStepM({
        hold: {}, stepM: 0.4, dt: 0.05, tuning: GTA_TRAFFIC_TUNING,
        actual: { x: 0, z: 0, speedMps: 8 }, target: { x: 0, z, heading: 0 },
    });
    assert.equal(step(1), 0.4);
    assert.equal(step(6), 0);
});
