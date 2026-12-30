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
let liveMirrorsEnabled = true;
let mirrorState = null;
let mirrorFrameCursor = 0;
const mirrorOriginScratch = new THREE.Vector3();
const mirrorLookScratch = new THREE.Vector3();
const mirrorUpScratch = new THREE.Vector3();
const mirrorQuatScratch = new THREE.Quaternion();

export function setCarCabMirrorsEnabled(enabled) {
    liveMirrorsEnabled = Boolean(enabled);
    if (!liveMirrorsEnabled && group?.userData?.mirrorGlassMat) {
        const ud = group.userData;
        if (ud.rearMirrorFace) ud.rearMirrorFace.material = ud.mirrorGlassMat;
        if (ud.leftMirrorFace) ud.leftMirrorFace.material = ud.mirrorGlassMat;
        if (ud.rightMirrorFace) ud.rightMirrorFace.material = ud.mirrorGlassMat;
    }
}

export function getCarCabMirrorsEnabled() {
    return liveMirrorsEnabled;
}

function ensureMirrorState(cab) {
    if (mirrorState) return mirrorState;
    const makeChannel = (w, h, fov, far, localPos, lookDir) => {
        const rt = new THREE.WebGLRenderTarget(w, h, {
            minFilter: THREE.LinearFilter,
            magFilter: THREE.LinearFilter,
            depthBuffer: true,
            stencilBuffer: false,
            generateMipmaps: false,
        });
        rt.texture.colorSpace = THREE.SRGBColorSpace;
        const mat = new THREE.MeshBasicMaterial({
            map: rt.texture,
            color: 0xe8eef4,
            toneMapped: false,
        });
        const cam = new THREE.PerspectiveCamera(fov, w / h, 0.4, far);
        return { rt, mat, cam, localPos, lookDir };
    };
    mirrorState = [
        {
            key: 'rear',
            face: cab.userData.rearMirrorFace,
            ...makeChannel(256, 96, 40, 160, new THREE.Vector3(-0.28, 0.28, -0.55), new THREE.Vector3(0, -0.04, -1)),
        },
        {
            key: 'left',
            face: cab.userData.leftMirrorFace,
            ...makeChannel(160, 112, 48, 140, new THREE.Vector3(0.95, 0.08, 0.45), new THREE.Vector3(0.18, -0.05, -1)),
        },
        {
            key: 'right',
            face: cab.userData.rightMirrorFace,
            ...makeChannel(160, 112, 48, 140, new THREE.Vector3(-1.15, 0.08, 0.45), new THREE.Vector3(-0.22, -0.05, -1)),
        },
    ];
    return mirrorState;
}

function renderNextLiveMirror(cab) {
    if (!renderer || !scene || typeof renderer.setRenderTarget !== 'function') return;
    const channels = ensureMirrorState(cab);
    // Attach live materials to all 3 mirror faces once active
    for (let i = 0; i < channels.length; i += 1) {
        const ch = channels[i];
        if (ch.face && ch.face.material !== ch.mat) {
            ch.face.material = ch.mat;
        }
    }
    const ch = channels[mirrorFrameCursor % channels.length];
    mirrorFrameCursor = (mirrorFrameCursor + 1) % channels.length;
    if (!ch?.face) return;

    mirrorQuatScratch.copy(cab.quaternion);
    mirrorOriginScratch.copy(ch.localPos).applyQuaternion(mirrorQuatScratch).add(cab.position);
    mirrorLookScratch.copy(ch.lookDir).normalize().applyQuaternion(mirrorQuatScratch).multiplyScalar(40).add(mirrorOriginScratch);
    mirrorUpScratch.set(0, 1, 0).applyQuaternion(mirrorQuatScratch);
    ch.cam.position.copy(mirrorOriginScratch);
    ch.cam.up.copy(mirrorUpScratch);
    ch.cam.lookAt(mirrorLookScratch);
    ch.cam.updateMatrixWorld();

    const prevTarget = renderer.getRenderTarget?.() ?? null;
    const prevShadows = renderer.shadowMap ? renderer.shadowMap.enabled : false;
    const prevAutoClear = renderer.autoClear;
    cab.visible = false;
    try {
        if (renderer.shadowMap) renderer.shadowMap.enabled = false;
        renderer.autoClear = true;
        renderer.setRenderTarget(ch.rt);
        renderer.clear();
        renderer.render(scene, ch.cam);
    } catch (_err) {
        // Ignore headless / context-lost mirror frame failures
    } finally {
        renderer.setRenderTarget(prevTarget);
        if (renderer.shadowMap) renderer.shadowMap.enabled = prevShadows;
        renderer.autoClear = prevAutoClear;
        cab.visible = true;
    }
}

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
    const leftSignalLit = (turnSignal === 'left' || turnSignal === 'hazard') && blinkOn;
    const rightSignalLit = (turnSignal === 'right' || turnSignal === 'hazard') && blinkOn;
    cab.userData.leftSignalLampMat.color.setHex(leftSignalLit ? 0x22c55e : 0x132b1c);
    cab.userData.rightSignalLampMat.color.setHex(rightSignalLit ? 0x22c55e : 0x132b1c);

    const mirrorsOn = data.liveMirrors !== undefined ? Boolean(data.liveMirrors) : liveMirrorsEnabled;
    if (mirrorsOn) {
        renderNextLiveMirror(cab);
    } else if (cab.userData.mirrorGlassMat) {
        if (cab.userData.rearMirrorFace) cab.userData.rearMirrorFace.material = cab.userData.mirrorGlassMat;
        if (cab.userData.leftMirrorFace) cab.userData.leftMirrorFace.material = cab.userData.mirrorGlassMat;
        if (cab.userData.rightMirrorFace) cab.userData.rightMirrorFace.material = cab.userData.mirrorGlassMat;
    }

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
    if (mirrorState) {
        for (const ch of mirrorState) {
            ch.rt?.dispose?.();
            ch.mat?.dispose?.();
        }
        mirrorState = null;
        mirrorFrameCursor = 0;
    }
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
