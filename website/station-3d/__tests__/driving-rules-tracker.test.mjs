import test from 'node:test';
import assert from 'node:assert/strict';

import {
    createDrivingExamSession,
    createDrivingRulesTracker,
} from '../core/driving-rules-tracker.js';

test('DrivingRulesTracker flags speeding, wrong-way, solid-line crossing, red-light running, and crashes', () => {
    const tracker = createDrivingRulesTracker({
        speedToleranceKph: 5,
        speedHoldSeconds: 1.0,
        wrongWayHoldSeconds: 1.0,
        wrongWayMinDistM: 4.0,
        crashForceThreshold: 1200,
    });
    const topology = {
        lanes: [
            {
                id: 'northbound-1',
                speedKph: 50,
                points: [[0, 100], [0, -100]], // travel direction = North (-Z)
            },
        ],
        solidLines: [
            {
                points: [[-1.6, 100], [-1.6, -100]],
            },
        ],
    };
    const signals = [
        { id: 'sig-1', x: 0, z: -20, roadX: 0, roadZ: -1, state: 0 }, // RED facing North
    ];

    // 1. Speeding at 72 km/h in 50 km/h zone for 1.2 s
    for (let i = 0; i < 6; i += 1) {
        tracker.update({
            dt: 0.25, nowS: i * 0.25, x: 0, z: 50 - i * 5, headingDeg: 0,
            speedMps: 20, speedKmh: 72, topology, signals, impactCount: 0,
        });
    }
    assert.equal(tracker.getSnapshot().counts.speeding, 1);

    // 2. Solid line crossing from x = -0.5 to x = -2.5
    tracker.update({
        dt: 0.25, nowS: 3.0, x: -0.5, z: 10, headingDeg: 0,
        speedMps: 10, topology, signals, impactCount: 0,
    });
    tracker.update({
        dt: 0.25, nowS: 3.25, x: -2.5, z: 5, headingDeg: 0,
        speedMps: 10, topology, signals, impactCount: 0,
    });
    assert.equal(tracker.getSnapshot().counts.solidLine, 1);

    // 3. Running red light at z = -20 (approaching North from z = -15 -> z = -22)
    tracker.update({
        dt: 0.25, nowS: 4.0, x: 0, z: -15, headingDeg: 0,
        speedMps: 12, topology, signals, impactCount: 0,
    });
    tracker.update({
        dt: 0.25, nowS: 4.25, x: 0, z: -22, headingDeg: 0,
        speedMps: 12, topology, signals, impactCount: 0,
    });
    assert.equal(tracker.getSnapshot().counts.redLight, 1);

    // 4. Driving wrong-way South (headingDeg = 180) on a Northbound lane for 1.5 s
    for (let i = 0; i < 6; i += 1) {
        tracker.update({
            dt: 0.25, nowS: 6.0 + i * 0.25, x: 0, z: -10 + i * 2.5, headingDeg: 180,
            speedMps: 10, topology, signals: [], impactCount: 0,
        });
    }
    assert.equal(tracker.getSnapshot().counts.wrongWay, 1);

    // 5. Crash detection via physics impact count + force
    tracker.update({
        dt: 0.25, nowS: 10.0, x: 0, z: 10, headingDeg: 0,
        speedMps: 5, topology, signals: [], impactCount: 1, lastImpactForce: 2500,
    });
    const snap = tracker.getSnapshot();
    assert.equal(snap.counts.crash, 1);
    assert.equal(snap.total, 5);
});

test('DrivingExamSession grades A->B clean trial and instructor blinker compliance', () => {
    const route = {
        id: 'test-route',
        name: 'Test Exam',
        waypoints: [
            { lat: 45.8000, lon: 15.9700, maneuver: 'right', label: 'Turn right' },
            { lat: 45.8000, lon: 15.9720, maneuver: 'destination', label: 'Finish' },
        ],
    };

    // Pass case: driver signals right before waypoint 1 and reaches finish with 0 infractions
    const passExam = createDrivingExamSession({ mode: 'instructor', route });
    passExam.update({ dt: 0.5, lat: 45.8000, lon: 15.9696, turnSignal: 'right', rulesSnapshot: { total: 0 } });
    passExam.update({ dt: 0.5, lat: 45.8000, lon: 15.9700, turnSignal: 'right', rulesSnapshot: { total: 0 } });
    const passState = passExam.update({ dt: 0.5, lat: 45.8000, lon: 15.9720, turnSignal: 'off', rulesSnapshot: { total: 0 } });
    assert.equal(passState.status, 'passed');
    assert.equal(passState.missedBlinkers, 0);

    // Fail case: driver skips right blinker before waypoint 1
    const failExam = createDrivingExamSession({ mode: 'instructor', route });
    failExam.update({ dt: 0.5, lat: 45.8000, lon: 15.9700, turnSignal: 'off', rulesSnapshot: { total: 0 } });
    const failState = failExam.update({ dt: 0.5, lat: 45.8000, lon: 15.9720, turnSignal: 'off', rulesSnapshot: { total: 0 } });
    assert.equal(failState.status, 'failed');
    assert.equal(failState.missedBlinkers, 1);
});

test('at a merge only the signal facing the driver counts', () => {
    // Two ramps 26 degrees apart meet, one controller, opposite phases.
    const penalties = (ownState, otherState) => {
        const signals = [
            { x: 5.6, z: -20, oncomingFaceX: 0, oncomingFaceZ: 1, state: ownState, controllerId: 'j' },
            { x: -8.4, z: -18, oncomingFaceX: 0.44, oncomingFaceZ: 0.9, state: otherState, controllerId: 'j' },
        ];
        const tracker = createDrivingRulesTracker();
        for (let z = 0; z > -40; z -= 0.4) {
            tracker.update({ dt: 0.05, x: 0, z, headingDeg: 0, speedMps: 8, signals });
        }
        return tracker.getSnapshot().counts.redLight;
    };
    assert.equal(penalties(2, 0), 0, 'own light is green');
    assert.equal(penalties(0, 2), 1, 'own light is red');
});

test('the back of a red signal for oncoming traffic is no red light', () => {
    const tracker = createDrivingRulesTracker();
    const signals = [{ x: -6, z: -20, oncomingFaceX: 0, oncomingFaceZ: -1, state: 0, controllerId: 'j' }];
    for (let z = 0; z > -40; z -= 0.4) {
        tracker.update({ dt: 0.05, x: 0, z, headingDeg: 0, speedMps: 8, signals });
    }
    assert.equal(tracker.getSnapshot().counts.redLight, 0);
});

test('being hit while standing is not the driver\'s offence, hitting something is', () => {
    const crashes = speedBeforeMps => {
        const tracker = createDrivingRulesTracker();
        const step = (speedMps, impactCount, health) => tracker.update({
            dt: 0.05, x: 0, z: 0, speedMps, impactCount, lastImpactForce: 30000, health,
        });
        for (let i = 0; i < 40; i += 1) step(speedBeforeMps, 0, 100);
        step(3, 1, 88); // The impact itself throws the car forward …
        step(2, 2, 80); // … into the one ahead.
        for (let i = 0; i < 100; i += 1) step(0, 2, 80);
        return tracker.getSnapshot().counts.crash;
    };
    assert.equal(crashes(0), 0);
    assert.equal(crashes(8), 1);
});
