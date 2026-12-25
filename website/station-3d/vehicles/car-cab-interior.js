// First-person road-vehicle cab lifecycle, steering-wheel animation, and
// throttled digital/analog instrument cluster updater.

import * as THREE from 'three';
import {
    applyCarCabVehicleLayout,
    carCabVehicleClass,
    computeSimulatedEngineState,
    computeSteeringWheelRotationZ,
    createCarCabInterior,
    drawCarInstrumentCluster,
} from '../models/vehicles/car-cab-interior.js';
import { getRainIntensity } from '../core/weather.js';
import { camera, renderer, scene } from '../scene/setup.js';
import { getCurrentHour } from '../scene/sky.js';

export { computeSimulatedEngineState, drawCarInstrumentCluster };

let group = null;
let prewarmed = false;
let smoothedWheelRotZ = 0;
let wiperPhase = 0;
let lastFrameMs = 0;
let lastDrawMs = 0;
let lastDrawKey = '';

function ensureCarCabGroup() {
    if (group) return group;
    group = createCarCabInterior();
    if (typeof document !== 'undefined') {
        const canvas = document.createElement('canvas');
        canvas.width = 768;
        canvas.height = 256;
        drawCarInstrumentCluster(canvas, { clockHour: getCurrentHour() });
        const tex = new THREE.CanvasTexture(canvas);
        tex.colorSpace = THREE.SRGBColorSpace;
        tex.anisotropy = 4;
        tex.minFilter = THREE.LinearFilter;
        tex.magFilter = THREE.LinearFilter;
        group.userData.clusterCanvas = canvas;
        group.userData.clusterTexture = tex;
        group.userData.clusterScreenMat.map = tex;
        group.userData.clusterScreenMat.needsUpdate = true;
    }
    return group;
}

export function updateCarCabInterior({
    visible = false,
    x = 0,
    y = 0,
    z = 0,
    quaternion = null,
    headingRad = 0,
    night = false,
    telemetry = null,
} = {}) {
    if (!visible) {
        if (group) group.visible = false;
        return;
    }

    const cab = ensureCarCabGroup();
    if (!cab.parent && scene) {
        scene.add(cab);
    }
    if (!prewarmed && renderer && scene && camera) {
        prewarmed = true;
        cab.visible = true;
        try {
            renderer.compile(scene, camera);
        } catch (_err) {
            // Headless / mock renderer fallback
        }
    }
    cab.visible = true;
    cab.position.set(x, y, z);
    if (quaternion && Number.isFinite(quaternion.w)) {
        cab.quaternion.set(quaternion.x, quaternion.y, quaternion.z, quaternion.w);
    } else {
        cab.rotation.set(0, headingRad, 0);
    }

    const nowMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const dt = lastFrameMs > 0 ? Math.min(0.1, (nowMs - lastFrameMs) / 1000) : 0.016;
    lastFrameMs = nowMs;

    const data = telemetry || {};
    applyCarCabVehicleLayout(cab, data.vehicleKind);

    if (data.vehicleColor != null) {
        cab.userData.hoodPaintMat.color.set(data.vehicleColor);
    }

    const targetWheelRotZ = computeSteeringWheelRotationZ(data.steeringRad, data.maxSteerRad);
    smoothedWheelRotZ += (targetWheelRotZ - smoothedWheelRotZ) * Math.min(1, dt * 16);
    cab.userData.wheelSpinPivot.rotation.z = smoothedWheelRotZ;

    const rain = typeof getRainIntensity === 'function' ? (Number(getRainIntensity()) || 0) : 0;
    if (rain > 0.04) {
        const speedHz = 0.65 + rain * 0.75;
        wiperPhase = (wiperPhase + dt * speedHz) % 1;
        const sweep = Math.sin(wiperPhase * Math.PI) * 1.18;
        cab.userData.leftWiper.rotation.z = -sweep;
        cab.userData.rightWiper.rotation.z = -sweep;
    } else if (wiperPhase > 0.005) {
        wiperPhase = Math.max(0, wiperPhase - dt * 1.4);
        const sweep = Math.sin(wiperPhase * Math.PI) * 1.18;
        cab.userData.leftWiper.rotation.z = -sweep;
        cab.userData.rightWiper.rotation.z = -sweep;
    }

    const glow = night ? 0.30 : 0.16;
    cab.userData.frameMat.emissiveIntensity = glow;
    cab.userData.dashMat.emissiveIntensity = glow + 0.04;
    cab.userData.leatherMat.emissiveIntensity = glow + 0.02;

    const blinkOn = (Math.floor(nowMs / 380) % 2) === 0;
    const turnSignal = String(data.turnSignal || 'off');
    cab.userData.leftSignalLampMat.color.setHex(
        turnSignal === 'left' && blinkOn ? 0x22c55e : 0x132b1c,
    );
    cab.userData.rightSignalLampMat.color.setHex(
        turnSignal === 'right' && blinkOn ? 0x22c55e : 0x132b1c,
    );

    const canvas = cab.userData.clusterCanvas;
    const tex = cab.userData.clusterTexture;
    const clockHour = getCurrentHour();
    if (canvas && tex && (nowMs - lastDrawMs >= 55 || !lastDrawKey)) {
        const drawKey = [
            Math.round(Number(data.speedKmh) || 0),
            String(data.gear || 'D'),
            Math.round((Number(data.throttle) || 0) * 10),
            data.braking ? 1 : 0,
            data.handbrake ? 1 : 0,
            night ? 1 : 0,
            turnSignal,
            blinkOn ? 1 : 0,
            Math.round(Number(data.headingDeg) || 0),
            carCabVehicleClass(data.vehicleKind),
            Math.floor(clockHour * 60),
        ].join('|');
        if (drawKey !== lastDrawKey) {
            lastDrawKey = drawKey;
            lastDrawMs = nowMs;
            drawCarInstrumentCluster(canvas, { ...data, night, blinkOn, clockHour });
            tex.needsUpdate = true;
        }
    }
}

export function disposeCarCabInterior() {
    if (!group) return;
    if (group.parent) group.parent.remove(group);
    group.traverse((child) => {
        if (child.geometry) child.geometry.dispose();
    });
    if (group.userData?.clusterTexture) group.userData.clusterTexture.dispose();
    for (const mat of group.userData?.ownedMaterials || []) mat.dispose();
    group = null;
    prewarmed = false;
    smoothedWheelRotZ = 0;
    wiperPhase = 0;
    lastFrameMs = 0;
    lastDrawMs = 0;
    lastDrawKey = '';
}
