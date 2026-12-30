import test from 'node:test';
import assert from 'node:assert/strict';

import { brakingSpeedLimitMps } from '../core/npc-obstacle-avoidance.js';
import { VehicleSpatialIndex } from '../core/vehicle-obb-collision.js';
import {
    EscapeManeuverSearch,
    RoadbedSpace,
    createSeededRng,
    planLateralBypassOffset,
} from '../core/npc-obstacle-avoidance.js';
import {
    DEFAULT_NPC_ROAD_POLICY_ID,
    TramTransitSignalPolicy,
    WAYPOINT_NPC_ROAD_POLICY_ID,
    computeCirculationRegions,
    computeEndlessEdges,
    getNpcDriverPolicy,
    listNpcDriverPolicies,
    registerNpcDriverPolicy,
    setNpcDriverPolicy,
} from '../core/npc-vehicle-controller.js';
import { coordinateSignalProps, scheduledCoordinatedSignalPhase } from '../core/traffic-signal-controller.js';

test('computeCirculationRegions keeps vehicles inside strongly-connected loops and avoids dead-end stubs', () => {
    const graph = {
        a: ['b'],
        b: ['c', 'dead_stub'],
        c: ['a'],
        dead_stub: [],
    };
    const regions = computeCirculationRegions(Object.keys(graph), id => graph[id]);
    assert.equal(regions.get('a'), regions.get('b'));
    assert.equal(regions.get('b'), regions.get('c'));
    assert.equal(regions.has('dead_stub'), false, 'dead-end feeder stub must not belong to circulation SCC');

    const policy = getNpcDriverPolicy(DEFAULT_NPC_ROAD_POLICY_ID);
    const rng = createSeededRng(7);
    for (let i = 0; i < 12; i += 1) {
        const chosen = policy.chooseNextEdge({
            currentEdgeId: 'b',
            candidates: [
                { id: 'c', hasContinuation: true },
                { id: 'dead_stub', hasContinuation: false },
            ],
            regions,
        }, rng);
        assert.equal(chosen.id, 'c', 'NPC policy never routes into dead-end stub when SCC continuation exists');
    }
});

test('pluggable NpcDriverPolicy registry supports built-in and custom driver intelligence policies', () => {
    const initialList = listNpcDriverPolicies();
    assert.ok(initialList.some(p => p.id === DEFAULT_NPC_ROAD_POLICY_ID));
    assert.ok(initialList.some(p => p.id === WAYPOINT_NPC_ROAD_POLICY_ID));

    registerNpcDriverPolicy({
        id: 'test-always-left-turn',
        label: 'Test leftmost turn policy',
        chooseNextEdge({ candidates = [] }) {
            return [...candidates].sort((a, b) => (b.turnAngleRad || 0) - (a.turnAngleRad || 0))[0] || null;
        },
        decideMotion(ctx, dt) {
            return getNpcDriverPolicy(DEFAULT_NPC_ROAD_POLICY_ID).decideMotion(ctx, dt);
        },
    });

    assert.equal(setNpcDriverPolicy('test-always-left-turn'), true);
    const active = getNpcDriverPolicy();
    assert.equal(active.id, 'test-always-left-turn');
    const picked = active.chooseNextEdge({
        candidates: [
            { id: 'right', turnAngleRad: -1.1 },
            { id: 'left', turnAngleRad: 1.2 },
        ],
    });
    assert.equal(picked.id, 'left');

    // Restore default policy
    assert.equal(setNpcDriverPolicy(DEFAULT_NPC_ROAD_POLICY_ID), true);
});

test('Simulacija road policy waits patiently at red lights but laterally bypasses a parked obstacle in lane', () => {
    const policy = getNpcDriverPolicy(DEFAULT_NPC_ROAD_POLICY_ID);
    const rng = createSeededRng(99);
    const driver = policy.createDriverState({}, rng, 0);
    driver.reactionS = 0.5;

    const obbIndex = new VehicleSpatialIndex();
    // Stationary abandoned car blocking lane center at z = 9.0
    obbIndex.set('parked-blocker', {
        x: 0,
        y: 0,
        z: 9.0,
        heading: 0,
        lengthM: 4.5,
        widthM: 1.82,
        heightM: 1.48,
        speedMps: 0,
        isStatic: true,
    });
    const egoPose = { x: 0, y: 0, z: 2.0, heading: 0, lengthM: 4.5, widthM: 1.82, heightM: 1.48 };
    obbIndex.set('ego', egoPose);
    const conflict = obbIndex.nearestForwardConflict(egoPose, { selfId: 'ego', lookaheadM: 10 });
    assert.ok(conflict && conflict.isStatic);

    // 1. While waiting at a RED traffic light (signalFactor = 0), car must NOT initiate obstacle bypass!
    for (let step = 0; step < 8; step += 1) {
        const res = policy.decideMotion({
            vehicleId: 'ego',
            pose: egoPose,
            cruiseSpeedMps: 10,
            currentSpeedMps: 0,
            signalFactor: 0,
            forwardConflict: conflict,
            obbIndex,
            driver,
            rng,
            nowS: step * 0.25,
        }, 0.25);
        assert.equal(res.targetSpeedMps, 0);
        assert.equal(res.lateralOffsetM, 0, 'must stay in lane when stopped for a red signal');
    }

    // 2. When signal is GREEN (signalFactor = 1) and blocker remains stationary, car initiates swept-OBB lateral bypass!
    let finalDecision = null;
    for (let step = 0; step < 12; step += 1) {
        finalDecision = policy.decideMotion({
            vehicleId: 'ego',
            pose: egoPose,
            cruiseSpeedMps: 10,
            currentSpeedMps: 0,
            signalFactor: 1,
            forwardConflict: conflict,
            obbIndex,
            driver,
            rng,
            nowS: 3.0 + step * 0.25,
        }, 0.25);
    }
    assert.ok(Math.abs(finalDecision.lateralOffsetM) > 1.8, `expected lateral bypass around parked car, got ${finalDecision.lateralOffsetM}`);
    assert.equal(finalDecision.maneuverKind, 'bypass');
});

test('EscapeManeuverSearch finds multi-point forward/reverse escape around a close nose blocker within roadbed', () => {
    const roadbed = new RoadbedSpace([
        { points: [[0, -10], [0, 30]], widthM: 9.5 },
    ]);
    const obbIndex = new VehicleSpatialIndex();
    obbIndex.set('wreck', {
        x: 0,
        y: 0,
        z: 5.2,
        heading: 0,
        lengthM: 4.4,
        widthM: 1.8,
        heightM: 1.5,
        isStatic: true,
    });
    const search = new EscapeManeuverSearch({
        egoId: 'ego',
        startPose: { x: 0, y: 0, z: 0, heading: 0 },
        goalPose: { x: 0, y: 0, z: 12.5, heading: 0 },
        vehicleSpec: { lengthM: 4.4, widthM: 1.8, wheelbaseM: 2.6, minTurnRadiusM: 4.8 },
        obbIndex,
        roadbedSpace: roadbed,
    });
    while (!search.done) search.advance(45);
    assert.ok(search.result, 'weighted-A* search must find valid escape maneuver around nose blocker');
    assert.ok(search.result.waypoints.length >= 4);
});

test('TramTransitSignalPolicy brakes trams for red coordinated signals and rings bell when car blocks tracks', () => {
    const signals = coordinateSignalProps([
        { id: 'sig-tram', x: 1.5, z: 12.0, roadX: 0, roadZ: 1, bidirectional: false },
        { id: 'sig-cross', x: 8.0, z: 14.0, roadX: 1, roadZ: 0, bidirectional: false },
    ]);
    let redT = 0;
    for (let t = 0; t < 60; t += 1) {
        if (scheduledCoordinatedSignalPhase(signals[0], t) === 'red') {
            redT = t;
            break;
        }
    }

    const redDecision = TramTransitSignalPolicy.decideTramMotion({
        tramX: 0,
        tramY: 0,
        tramZ: 0,
        fwdX: 0,
        fwdZ: 1,
        cruiseSpeedMps: 10,
        currentSpeedMps: 8,
        signals,
        elapsedSeconds: redT,
    });
    assert.ok(redDecision.targetSpeedMps < 6.5, `tram must brake for red light ahead, got ${redDecision.targetSpeedMps}`);

    const obbIndex = new VehicleSpatialIndex();
    obbIndex.set('player-car-on-tracks', {
        x: 0.4,
        y: 0,
        z: 8.0,
        heading: 0.3,
        lengthM: 4.6,
        widthM: 1.84,
        heightM: 1.48,
        isStatic: true,
    });
    const blockedDecision = TramTransitSignalPolicy.decideTramMotion({
        tramX: 0,
        tramY: 0,
        tramZ: 0,
        fwdX: 0,
        fwdZ: 1,
        cruiseSpeedMps: 10,
        currentSpeedMps: 6,
        signals: [],
        obbIndex,
        selfId: 'tram:1',
        bellCooldownS: 0,
    });
    assert.equal(blockedDecision.blockedByObstacle, true);
    assert.equal(blockedDecision.shouldRingBell, true, 'tram rings bell when player car blocks tracks');
    assert.ok(blockedDecision.targetSpeedMps < 3.0);
});

test('Simulacija road policy breaks non-red angled deadlocks via priority creep and bypasses long-stalled NPCs', () => {
    const policy = getNpcDriverPolicy(DEFAULT_NPC_ROAD_POLICY_ID);
    const rng = createSeededRng(123);
    const driver = policy.createDriverState({}, rng, 0);
    driver.priority = 0.85;
    driver.stuckForS = 3.5;

    const egoPose = { x: 0, y: 0, z: 0, heading: 0, fwdX: 0, fwdZ: 1, lengthM: 4.5, widthM: 1.82, heightM: 1.5 };
    const creepDecision = policy.decideMotion({
        vehicleId: 'ego',
        pose: egoPose,
        cruiseSpeedMps: 10,
        currentSpeedMps: 0,
        signalFactor: 1,
        forwardConflict: {
            id: 'other',
            gapM: 1.2,
            headDot: 0.1,
            priority: 0.25,
            stuckForS: 3.5,
            waitingAtRed: false,
            isStatic: true,
            isStalledBypassable: false,
        },
        driver,
        rng,
        nowS: 5,
    }, 0.2);
    assert.equal(creepDecision.maneuverKind, 'deadlock-creep');
    assert.ok(creepDecision.targetSpeedMps > 1.5, 'higher-priority driver creeps through angled deadlock');
});

test('a city tram holds behind the tram the player rides, and passes it on the other track', () => {
    const ridden = { y: 0, fwdX: 0, fwdZ: 1, lengthM: 21, widthM: 2.4, heightM: 3.3, speedMps: 0 };
    const targetSpeed = (x, z) => {
        const obbIndex = new VehicleSpatialIndex();
        obbIndex.set('ridden-rail', { ...ridden, x, z });
        return TramTransitSignalPolicy.decideTramMotion({
            tramX: 0, tramY: 0, tramZ: 0, fwdX: 0, fwdZ: 1, cruiseSpeedMps: 10,
            currentSpeedMps: 8, signals: [], obbIndex, selfId: 'tram:1',
        }).targetSpeedMps;
    };
    assert.equal(targetSpeed(0, 12), 0, 'nose 1.5 m behind the ridden tram');
    assert.ok(targetSpeed(0, 20) < 6, 'slows as it closes in');
    assert.equal(targetSpeed(3.4, 12), 10, 'the other track of the pair is clear');
});

test('a following car can always brake to its leader within the gap', () => {
    assert.equal(brakingSpeedLimitMps(0, 10), 0);
    assert.ok(brakingSpeedLimitMps(10, 0) <= 10);
    assert.ok(brakingSpeedLimitMps(10, 8) > brakingSpeedLimitMps(10, 0));
    // Approach a standing car at 12 m/s and never brake harder than a car can.
    let gapM = 30, speed = 12, hardest = 0;
    for (let step = 0; step < 400 && gapM > 0.01; step += 1) {
        const next = Math.min(speed, brakingSpeedLimitMps(gapM, 0));
        if (gapM > 0.5) hardest = Math.max(hardest, (speed - next) / 0.05);
        speed = next;
        gapM -= speed * 0.05;
    }
    assert.ok(hardest < 8, `braked at ${hardest.toFixed(1)} m/s2`);
    assert.ok(gapM > -0.05);
});

test('cars keep out of lanes that only lead to a dead end', () => {
    // 1 → 2 → 1 is a loop, 3 leads into it, 2 → 4 → 5 ends.
    const next = { 1: [2], 2: [1, 4], 3: [1], 4: [5], 5: [], 6: [6] };
    assert.deepEqual([...computeEndlessEdges([1, 2, 3, 4, 5, 6], id => next[id])], [1, 2, 3, 6]);
    assert.deepEqual([...computeEndlessEdges([4, 5], id => next[id])], []);
});

test('a tram watches the rails around a bend, not the ground straight ahead', () => {
    const pathSamples = [];
    for (let arcM = 1.2; arcM <= 16.5; arcM += 1.2) {
        const heading = arcM / 15;
        pathSamples.push({
            arcM, heading, x: 15 * (1 - Math.cos(heading)), z: 15 * Math.sin(heading),
            fwdX: Math.sin(heading), fwdZ: Math.cos(heading),
        });
    }
    const decide = (car) => {
        const obbIndex = new VehicleSpatialIndex();
        obbIndex.set('ext:car', { ...car, y: 0, lengthM: 4.5, widthM: 1.8, heightM: 1.5, speedMps: 0 });
        return TramTransitSignalPolicy.decideTramMotion({
            tramX: 0, tramY: 0, tramZ: 0, fwdX: 0, fwdZ: 1, cruiseSpeedMps: 9, obbIndex, pathSamples,
        });
    };
    const onTheBend = pathSamples[9];
    assert.equal(decide({ ...onTheBend, fwdX: 1, fwdZ: 0 }).blockedByObstacle, true);
    assert.equal(decide({ x: -1.5, z: 14, fwdX: 0, fwdZ: 1 }).blockedByObstacle, false);
});

test('a car that overtook something returns to its lane only once it is past', () => {
    const policy = getNpcDriverPolicy(DEFAULT_NPC_ROAD_POLICY_ID);
    const settle = ({ obstacleZ, speedMps, bodyZ = null }) => {
        const driver = policy.createDriverState({}, createSeededRng(5), 0);
        driver.bypassOffsetM = 2.85;
        const obbIndex = new VehicleSpatialIndex();
        // Heading +z, so right is −x: the lane it left lies at x = 0.
        obbIndex.set('ext:car', { x: 0, y: 0, z: obstacleZ, fwdX: 0, fwdZ: 1, lengthM: 4.5, widthM: 1.8, heightM: 1.5 });
        for (let step = 0; step < 60; step += 1) {
            policy.decideMotion({
                vehicleId: 'ego',
                pose: { x: -driver.bypassOffsetM, y: 0, z: 0, heading: 0, fwdX: 0, fwdZ: 1, lengthM: 4.5, widthM: 1.8, heightM: 1.5 },
                bodyPose: bodyZ === null ? null : { x: -driver.bypassOffsetM, y: 0, z: bodyZ, heading: 0, lengthM: 4.5, widthM: 1.8, heightM: 1.5 },
                currentSpeedMps: speedMps, obbIndex, driver, nowS: 10,
            }, 0.05);
        }
        return driver.bypassOffsetM;
    };
    assert.equal(settle({ obstacleZ: -1, speedMps: 5 }), 2.85, 'still alongside');
    assert.equal(settle({ obstacleZ: -30, speedMps: 0 }), 2.85, 'a standing car does not slide sideways');
    assert.equal(settle({ obstacleZ: -30, speedMps: 5 }), 0);
    assert.equal(settle({ obstacleZ: -8, speedMps: 5 }), 0);
    assert.equal(settle({ obstacleZ: -8, speedMps: 5, bodyZ: -6 }), 2.85, 'its body still trails alongside');
});

test('a car swinging round one obstacle stops for the next one standing there', () => {
    const policy = getNpcDriverPolicy(DEFAULT_NPC_ROAD_POLICY_ID);
    const speedAt = gapM => {
        const driver = policy.createDriverState({}, createSeededRng(5), 0);
        Object.assign(driver, { bypassOffsetM: 2.85, bypassTargetM: 2.85, bypassHoldUntilS: 20 });
        return policy.decideMotion({
            pose: { x: 0, y: 0, z: 0, heading: 0, fwdX: 0, fwdZ: 1, lengthM: 4.5, widthM: 1.8, heightM: 1.5 },
            forwardConflict: { id: 'ext:player', gapM, otherSpeedMps: 0, headDot: -1, isStalledBypassable: true },
            driver, nowS: 10,
        }, 0.05).targetSpeedMps;
    };
    assert.equal(speedAt(0), 0);
    assert.equal(speedAt(0.7), 0);
    assert.ok(speedAt(6) > 3);
});

test('a car goes round an obstacle only with the borrowed lane free and room to return', () => {
    // Driving towards +Z; the lane for the other direction lies 3 m to the left.
    const egoPose = { x: 0, y: 0, z: 0, heading: 0, lengthM: 4.5, widthM: 1.8, heightM: 1.5 };
    const car = (x, z, heading, speedMps = 0) => ({ ...egoPose, x, z, heading, speedMps });
    const plan = (...others) => {
        const obbIndex = new VehicleSpatialIndex();
        obbIndex.set('wreck', car(0, 9, 0));
        others.forEach((other, i) => obbIndex.set(`car:${i}`, other));
        return planLateralBypassOffset({
            egoId: 'ego', egoPose, obbIndex, obstacleGapM: 4.5, obstacleId: 'wreck', candidateOffsetsM: [-2.85],
        });
    };
    assert.ok(plan());
    assert.equal(plan(car(2.85, 45, Math.PI, 10)), null, 'someone is coming');
    assert.equal(plan(car(2.85, 16, Math.PI, 0)), null, 'someone stands nose to nose');
    assert.ok(plan(car(2.85, 90, Math.PI, 5)), 'far enough away');
    assert.ok(plan(car(2.85, 30, 0, 8)), 'driving the same way');
    assert.equal(plan(car(0, 16, 0, 0)), null, 'no room to return behind the next car');
    assert.ok(plan(car(0, 40, 0, 0)));
});

test('a tram stops for a vehicle that only the corner of its section would hit in a bend', () => {
    // The nose follows the rails, the 9 m section turns across a car beside them.
    const obbIndex = new VehicleSpatialIndex();
    obbIndex.set('ext:bus', { x: 3.5, y: 0, z: 9, heading: 0, lengthM: 4.6, widthM: 1.8, heightM: 1.5 });
    const poses = Array.from({ length: 10 }, (_, i) => {
        const arcM = (i + 1) * 1.2;
        const heading = -0.05 * arcM;
        return { arcM, x: 0, z: arcM - 4.5, heading, fwdX: Math.sin(heading), fwdZ: Math.cos(heading) };
    });
    const target = sectionLengthM => TramTransitSignalPolicy.decideTramMotion({
        tramX: 0, tramY: 0, tramZ: 0, fwdX: 0, fwdZ: 1, cruiseSpeedMps: 9, obbIndex, sectionLengthM,
        pathSamples: poses, tramWidthM: 2.4,
    }).targetSpeedMps;
    assert.equal(target(0), 9);
    assert.ok(target(9) < 9);
});

test('a car with a body pulls out only with room to steer', () => {
    const policy = getNpcDriverPolicy(null, { domain: 'road' });
    const pulledOut = (gapM, { stuckForS = 9, queueBehind = false } = {}) => {
        const pose = { x: 0, y: 0, z: 0, heading: 0, fwdX: 0, fwdZ: 1, lengthM: 4.5, widthM: 1.8, heightM: 1.5 };
        const obbIndex = new VehicleSpatialIndex();
        obbIndex.set('ext:player', { ...pose, z: 4.5 + gapM });
        if (queueBehind) obbIndex.set('car:2', { ...pose, z: -5 });
        const driver = Object.assign(policy.createDriverState({}, () => 0.5, 0), { stuckForS });
        policy.decideMotion({
            vehicleId: 'car:1', pose, bodyPose: pose, cruiseSpeedMps: 10, currentSpeedMps: 0, obbIndex, driver,
            forwardConflict: { id: 'ext:player', gapM, otherSpeedMps: 0, headDot: 1, isStalledBypassable: true },
            rng: () => 0.5, nowS: 20,
        }, 0.05);
        return Math.abs(driver.bypassTargetM) > 0;
    };
    assert.equal(pulledOut(0.9), false);
    assert.equal(pulledOut(3), true);
    assert.equal(pulledOut(1.6, { stuckForS: 4, queueBehind: true }), false);
    assert.equal(pulledOut(1.6, { queueBehind: true }), true, 'boxed in, it does not wait for ever');
});

test('a tram drives on past a car that is already against its side, not one before its nose', () => {
    const pathSamples = Array.from({ length: 10 }, (_, i) => ({
        arcM: (i + 1) * 1.2, x: 0, z: (i + 1) * 1.2 - 7, heading: 0, fwdX: 0, fwdZ: 1,
    }));
    const decide = car => {
        const obbIndex = new VehicleSpatialIndex();
        obbIndex.set('car:1', { y: 0, heading: 0, lengthM: 4.6, widthM: 1.8, heightM: 1.5, ...car });
        return TramTransitSignalPolicy.decideTramMotion({
            tramX: 0, tramY: 0, tramZ: 0, fwdX: 0, fwdZ: 1, cruiseSpeedMps: 9, obbIndex, pathSamples,
            sectionLengthM: 14, tramWidthM: 2.4, headSection: { x: 0, z: -7, fwdX: 0, fwdZ: 1, lengthM: 14 },
        }).obstacleId;
    };
    assert.equal(decide({ x: 2, z: -5 }), null, 'against its side');
    assert.equal(decide({ x: 0, z: 2 }), 'car:1', 'touching its nose');
    assert.equal(decide({ x: 0, z: 8 }), 'car:1', 'ahead');
});
