import test from 'node:test';
import assert from 'node:assert/strict';

import {
    COORDINATED_SLOT_SECONDS,
    buildTopologySignalPlan,
    coordinateSignalProps,
    coordinatedSignalBrakeFactor,
    scheduledCoordinatedSignalPhase,
} from '../core/traffic-signal-controller.js';
import { trafficSignalPhase } from '../core/traffic-signal-cycle.js';

test('coordinateSignalProps clusters multi-arm intersections so opposite arms share green and perpendicular arms never conflict', () => {
    // 4-way diagonal intersection (angled 32° off North, like an oblique city avenue crossing)
    const diagA = 0.56;
    const diagB = diagA + Math.PI / 2;
    const poles = coordinateSignalProps([
        { id: 'arm-ne', x: 8, z: -12, roadX: Math.sin(diagA), roadZ: Math.cos(diagA) },
        { id: 'arm-sw', x: -8, z: 12, roadX: -Math.sin(diagA), roadZ: -Math.cos(diagA) },
        { id: 'arm-se', x: 12, z: 8, roadX: Math.sin(diagB), roadZ: Math.cos(diagB) },
        { id: 'arm-nw', x: -12, z: -8, roadX: -Math.sin(diagB), roadZ: -Math.cos(diagB) },
    ]);

    assert.equal(poles[0].controllerId, poles[1].controllerId);
    assert.equal(poles[0].controllerId, poles[2].controllerId);
    assert.equal(poles[0].phaseIndex, poles[1].phaseIndex, 'opposite diagonal arms share green');
    assert.equal(poles[2].phaseIndex, poles[3].phaseIndex, 'perpendicular opposite arms share green');
    assert.notEqual(poles[0].phaseIndex, poles[2].phaseIndex, 'crossing axes receive distinct phases');

    const cycle = 2 * COORDINATED_SLOT_SECONDS;
    let sawAllRedClearance = false;
    for (let t = 0; t < cycle; t += 0.5) {
        const phaseA = trafficSignalPhase(poles[0], t);
        const phaseB = trafficSignalPhase(poles[2], t);
        assert.ok(
            !(phaseA !== 'red' && phaseB !== 'red'),
            `conflicting approaches were simultaneously non-red (${phaseA}, ${phaseB}) at t=${t}`,
        );
        if (phaseA === 'red' && phaseB === 'red') sawAllRedClearance = true;
    }
    assert.equal(sawAllRedClearance, true, 'must enforce all-red intersection clearance between phases');
});

test('buildTopologySignalPlan maps lane stop fractions and brakes approaching cars & trams on red', () => {
    const compiled = {
        lanes: [
            { id: 'lane-n', width: 3.25, points: [[0, -40], [0, 0]] },
            { id: 'lane-e', width: 3.25, points: [[-40, 0], [0, 0]] },
        ],
        connections: [],
    };
    const plan = buildTopologySignalPlan(compiled, [
        {
            id: 'sig-j1',
            controls: [
                { laneId: 'lane-n', fraction: 0.9 },
                { laneId: 'lane-e', fraction: 0.9 },
            ],
        },
    ]);

    assert.equal(plan.signals.length, 2);
    assert.notEqual(plan.signals[0].phaseIndex, plan.signals[1].phaseIndex);

    // Find an elapsed time where lane-n is red
    let redT = 0;
    for (let t = 0; t < 60; t += 1) {
        if (scheduledCoordinatedSignalPhase(plan.signals[0], t) === 'red') {
            redT = t;
            break;
        }
    }
    const stopDist = plan.stoppingDistanceForLane('lane-n', 20, redT);
    assert.ok(stopDist > 10 && stopDist < 17, `expected stop line ~13.5 m ahead, got ${stopDist}`);

    const carBrake = coordinatedSignalBrakeFactor({
        vehicleX: 0,
        vehicleZ: -14,
        fwdX: 0,
        fwdZ: 1,
        signals: plan.signals,
        elapsedSeconds: redT,
    });
    assert.ok(carBrake < 0.65, `approaching vehicle on red must brake, got factor=${carBrake}`);

    const emergencyFactor = coordinatedSignalBrakeFactor({
        vehicleX: 0,
        vehicleZ: -5,
        fwdX: 0,
        fwdZ: 1,
        signals: plan.signals,
        elapsedSeconds: redT,
        isEmergency: true,
    });
    assert.ok(emergencyFactor >= 0.45, 'emergency vehicle slows cautiously without locking at 0');
});
