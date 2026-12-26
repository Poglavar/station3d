import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';

import {
    applyCarCabVehicleLayout,
    carCabDriverEyeOffset,
    carCabVehicleClass,
    computeSimulatedEngineState,
    computeSteeringWheelRotationZ,
    createCarCabInterior,
    drawCarInstrumentCluster,
} from '../models/vehicles/car-cab-interior.js';

test('createCarCabInterior keeps all cockpit meshes strictly beyond camera.near = 0.5 m with zero shell gaps', () => {
    const cab = createCarCabInterior();
    const eye = new THREE.Vector3(0, 0, 0);
    const box = new THREE.Box3();
    const closest = new THREE.Vector3();

    for (const vehicleKind of ['sedan', 'suv', 'delivery_van', 'city_bus']) {
        applyCarCabVehicleLayout(cab, vehicleKind);
        cab.updateMatrixWorld(true);

        let meshCount = 0;
        let minEyeDist = Infinity;
        let closestMeshName = '';
        const invWorld = new THREE.Matrix4();
        const localEye = new THREE.Vector3();
        const worldClosest = new THREE.Vector3();
        cab.traverse((node) => {
            if (!node.isMesh || !node.geometry || !node.visible) return;
            meshCount += 1;
            if (!node.geometry.boundingBox) node.geometry.computeBoundingBox();
            invWorld.copy(node.matrixWorld).invert();
            localEye.copy(eye).applyMatrix4(invWorld);
            node.geometry.boundingBox.clampPoint(localEye, closest);
            worldClosest.copy(closest).applyMatrix4(node.matrixWorld);
            const dist = worldClosest.distanceTo(eye);
            if (dist < minEyeDist) {
                minEyeDist = dist;
                closestMeshName = node.name || node.parent?.name || 'mesh';
            }
        });
        assert.ok(meshCount >= 28, `expected sealed cockpit meshes for ${vehicleKind}, got ${meshCount}`);
        assert.ok(
            minEyeDist >= 0.52,
            `${vehicleKind} cockpit closest point to eye=${minEyeDist.toFixed(3)} m (${closestMeshName}) risks clipping camera.near=0.5 m`,
        );

        // Center windshield gaze corridor remains open for street and traffic-light sightlines.
        for (const [dx, dy] of [[0, 0.04], [0.22, 0.06], [-0.35, 0.06], [0, 0.22]]) {
            const dir = new THREE.Vector3(dx, dy, 1).normalize();
            const hits = new THREE.Raycaster(eye, dir, 0.1, 5).intersectObject(cab, true);
            assert.equal(hits.length, 0, `${vehicleKind} windshield sightline (${dx},${dy}) must remain clear`);
        }

        // Dense lower-hemisphere gap audit: rays below the dash & side beltline (all yaw angles)
        // must hit opaque cabin shell (no asphalt leaking under dash, steering wheel, or doors).
        for (let yawDeg = -180; yawDeg < 180; yawDeg += 15) {
            for (const pitchDeg of [-26, -38, -55, -75]) {
                const yaw = yawDeg * Math.PI / 180;
                const pitch = pitchDeg * Math.PI / 180;
                const dir = new THREE.Vector3(
                    Math.sin(yaw) * Math.cos(pitch),
                    Math.sin(pitch),
                    Math.cos(yaw) * Math.cos(pitch),
                ).normalize();
                const hits = new THREE.Raycaster(eye, dir, 0.1, 6).intersectObject(cab, true);
                assert.ok(
                    hits.length > 0,
                    `${vehicleKind} lower cabin gap at yaw=${yawDeg}° pitch=${pitchDeg}°`,
                );
            }
        }

        // Upper-hemisphere roof audit: rays steeply above header must hit sealed headliner/roof.
        for (let yawDeg = -180; yawDeg < 180; yawDeg += 20) {
            for (const pitchDeg of [46, 65, 85]) {
                const yaw = yawDeg * Math.PI / 180;
                const pitch = pitchDeg * Math.PI / 180;
                const dir = new THREE.Vector3(
                    Math.sin(yaw) * Math.cos(pitch),
                    Math.sin(pitch),
                    Math.cos(yaw) * Math.cos(pitch),
                ).normalize();
                const hits = new THREE.Raycaster(eye, dir, 0.1, 6).intersectObject(cab, true);
                assert.ok(
                    hits.length > 0,
                    `${vehicleKind} upper roof gap at yaw=${yawDeg}° pitch=${pitchDeg}°`,
                );
            }
        }
    }
});

test('applyCarCabVehicleLayout adapts eye height, steering wheel, and hood visibility by vehicle class', () => {
    assert.equal(carCabVehicleClass('sedan'), 'car');
    assert.equal(carCabVehicleClass({ id: 'suv' }), 'suv');
    assert.equal(carCabVehicleClass('delivery_van'), 'van');
    assert.equal(carCabVehicleClass('city_bus'), 'bus');

    const carEye = carCabDriverEyeOffset('sedan');
    const busEye = carCabDriverEyeOffset('city_bus');
    assert.ok(busEye.y > carEye.y + 0.7, 'bus driver sits significantly higher than sedan driver');
    assert.ok(busEye.z > carEye.z + 2.5, 'bus driver sits near the flat front windshield');
    assert.ok(carEye.x > 0, 'driver sits on European LHD left (+X)');

    const cab = createCarCabInterior();
    assert.equal(cab.userData.hoodGroup.visible, true);
    applyCarCabVehicleLayout(cab, 'city_bus');
    assert.equal(cab.userData.vehicleClass, 'bus');
    assert.equal(cab.userData.hoodGroup.visible, false, 'flat-front bus hides front bonnet');
    assert.ok(cab.userData.wheelSpinPivot.scale.x > 1.1, 'bus uses larger commercial steering wheel');

    applyCarCabVehicleLayout(cab, 'sedan');
    assert.equal(cab.userData.vehicleClass, 'car');
    assert.equal(cab.userData.hoodGroup.visible, true);
});

test('steering wheel rotation and instrument cluster telemetry render exact heading, clock, speed, and gear', () => {
    const cab = createCarCabInterior();
    const rotQuarterLeft = computeSteeringWheelRotationZ(0.135, 0.5);
    assert.ok(rotQuarterLeft < 0, 'positive Rapier left steering produces negative Z rotation');
    cab.userData.wheelSpinPivot.rotation.z = rotQuarterLeft;
    cab.updateMatrixWorld(true);
    // Top point of wheel (0, 0.178, 0) rotated ~90° left sits near (+0.178, 0, 0).
    const topPoint = new THREE.Vector3(0, 0.178, 0).applyEuler(cab.userData.wheelSpinPivot.rotation);
    assert.ok(topPoint.x > 0.15, `wheel top should move toward driver left (+X), got x=${topPoint.x}`);

    const engineD = computeSimulatedEngineState({ speedKmh: 48, gear: 'D', throttle: 0.8, vehicleClass: 'car' });
    assert.equal(engineD.gearLabel, 'D3');
    assert.ok(engineD.rpm > 1200 && engineD.rpm <= 6500);

    const engineBus = computeSimulatedEngineState({ speedKmh: 35, gear: 'D', throttle: 0.5, vehicleClass: 'bus' });
    assert.equal(engineBus.gearLabel, 'D3');
    assert.ok(engineBus.rpm <= 2600, 'diesel city bus redlines at 2600 RPM');

    const engineRev = computeSimulatedEngineState({ speedKmh: 8, gear: 'R', throttle: 1, vehicleClass: 'car' });
    assert.equal(engineRev.gearLabel, 'R');

    const texts = [];
    const mockCanvas = {
        width: 768,
        height: 256,
        getContext() {
            return {
                fillStyle: '',
                strokeStyle: '',
                lineWidth: 1,
                lineCap: 'butt',
                font: '',
                textAlign: 'left',
                textBaseline: 'alphabetic',
                fillRect() {},
                beginPath() {},
                moveTo() {},
                lineTo() {},
                quadraticCurveTo() {},
                closePath() {},
                stroke() {},
                fill() {},
                arc() {},
                fillText(str) { texts.push(String(str)); },
            };
        },
    };
    drawCarInstrumentCluster(mockCanvas, {
        speedKmh: 52,
        gear: 'D',
        throttle: 0.6,
        headingDeg: 90,
        clockHour: 14.5,
        vehicleKind: 'sedan',
        turnSignal: 'left',
        blinkOn: true,
    });
    assert.ok(texts.includes('52'), 'renders speed in km/h');
    assert.ok(texts.includes('E · 14:30'), `renders compass point and clock, got ${JSON.stringify(texts)}`);
    assert.ok(texts.includes('D3'), 'renders simulated gear');
});
