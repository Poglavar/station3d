import test from 'node:test';
import assert from 'node:assert/strict';

import { brakingSpeedLimitMps } from '../core/npc-obstacle-avoidance.js';
import { VehicleSpatialIndex } from '../core/vehicle-obb-collision.js';
import {
    EscapeManeuverSearch,
    RoadbedSpace,
    createSeededRng,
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
