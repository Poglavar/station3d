// The tram cab around the driver's eye: places it, moves the lever and wiper,
// lights it, and redraws its display when something shown on it changes.

import { camera, renderer, scene } from '../scene/setup.js';
import {
    CAB_DISPLAY_DISTANCE_M, CAB_DISPLAY_SIZE_M, CAB_WIPER_PARKED, CAB_WIPER_SWEPT, createCabInterior,
} from '../models/vehicles/cab-interior.js';
import {
    CAB_DISPLAY_HEIGHT, CAB_DISPLAY_WIDTH, CAB_SIGN_HEIGHT, cabDisplayScale, drawCabDisplay, drawCabSign,
} from '../models/vehicles/cab-display.js';
import { getLang, t } from '../core/i18n.js';
import { getCurrentHour } from '../scene/sky.js';
import { getRainIntensity } from '../core/weather.js';

let group = null;
let prewarmed = false;
let leverAngle = 0;
let lastDrawKey = '';
let lastSignKey = '';
let lastDrawMs = 0;
let wiperPhase = 0;
let lastFrameMs = 0;
// The display's canvas goes to the graphics card at most this often.
const DISPLAY_REDRAW_MS = 90;
// In a view this low (a phone on its side) the display shows less, larger.
const COMPACT_VIEW_PX = 520;

const isCompactView = () => renderer?.domElement?.clientHeight < COMPACT_VIEW_PX;

function fitCanvas(canvas, texture, height, scale) {
    const width = Math.round(CAB_DISPLAY_WIDTH * scale);
    if (canvas.width === width) return;
    canvas.width = width;
    canvas.height = Math.round(height * scale);
    texture.dispose();
}

// Compiles the cab's shaders ahead of boarding.
export function prewarmCabInterior() {
    if (prewarmed || !renderer || typeof renderer.compileAsync !== 'function' || !camera || !scene) return;
    prewarmed = true;
    if (!group) {
        group = createCabInterior();
    }
    const target = group;
    const wasVisible = target.visible;
    const wasParented = Boolean(target.parent);
    if (!wasParented) {
        target.visible = true;
        renderer.compileAsync(target, camera, scene)
            .catch(() => {})
            .finally(() => {
                if (group !== target) return;
                if (!target.parent) {
                    target.visible = wasVisible;
                    scene.add(target);
                }
            });
    }
}

export function updateCabInterior({
    x = 0,
    y = 0,
    z = 0,
    headingRad = 0,
    pitchRad = 0,
    visible = false,
    night = false,
    speedKmh = 0,
    speedLimitKmh = null,
    throttle = 0,
    altitudeM = 0,
    gradePct = 0,
    tripM = 0,
    doorsOpen = false,
    inTunnel = false,
    isTrain = false,
    message = '',
    passengers = 0,
    capacity = 0,
    balanceEur = null,
} = {}) {
    if (!visible) {
        if (group) group.visible = false;
        return;
    }
    if (!group) {
        group = createCabInterior();
        scene.add(group);
    } else if (!group.parent) {
        scene.add(group);
    }
    group.visible = true;
    group.position.set(x, y, z);
    group.rotation.order = 'YXZ';
    group.rotation.y = -headingRad;
    group.rotation.x = Number.isFinite(pitchRad) ? pitchRad : 0;

    const nowMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const dt = lastFrameMs > 0 ? Math.min(0.1, Math.max(0.001, (nowMs - lastFrameMs) / 1000)) : 0.016;
    lastFrameMs = nowMs;

    // Lever forward = power, back = brake.
    const targetLever = -Math.max(-1, Math.min(1, Number(throttle) || 0)) * 0.42;
    leverAngle += (targetLever - leverAngle) * Math.min(1, dt * 10);
    group.userData.leverPivot.rotation.x = leverAngle;

    const wiper = group.userData.wiperPivot;
    const rain = getRainIntensity(Date.now());
    if (rain > 0.05) {
        wiperPhase += dt * (2.6 + rain * 2.2);
        wiper.rotation.z = CAB_WIPER_PARKED + (CAB_WIPER_SWEPT - CAB_WIPER_PARKED) * (0.5 - 0.5 * Math.cos(wiperPhase));
    } else {
        wiperPhase = 0;
        wiper.rotation.z += (CAB_WIPER_PARKED - wiper.rotation.z) * Math.min(1, dt * 6);
    }

    const dark = Boolean(night || inTunnel);
    for (const mat of group.userData.glowMaterials) mat.emissiveIntensity = dark ? 0.34 : 0.2;
    group.userData.buttonMaterial.emissiveIntensity = dark ? 0.85 : 0.35;

    const { displayCanvas, displayTexture, sign, signCanvas, signTexture } = group.userData;
    sign.visible = Boolean(message);
    if (!displayCanvas || (lastDrawKey && nowMs - lastDrawMs < DISPLAY_REDRAW_MS)) return;
    const shown = {
        speedKmh, speedLimitKmh, throttle, altitudeM, gradePct, tripM, doorsOpen, inTunnel, night, isTrain,
        passengers, capacity, balanceEur, hour: getCurrentHour(),
    };
    const scale = cabDisplayScale({
        viewHeightPx: renderer?.domElement?.height, widthM: CAB_DISPLAY_SIZE_M.width, distanceM: CAB_DISPLAY_DISTANCE_M,
    });
    const signKey = `${scale}|${message}`;
    if (message && signKey !== lastSignKey) {
        lastSignKey = signKey;
        fitCanvas(signCanvas, signTexture, CAB_SIGN_HEIGHT, scale);
        drawCabSign(signCanvas.getContext('2d'), message, { scale });
        signTexture.needsUpdate = true;
    }
    const compact = isCompactView();
    const drawKey = [
        scale, compact, Math.round(speedKmh), speedLimitKmh, Math.round(throttle * 20), Math.round(altitudeM), Math.round(gradePct * 10),
        Math.round(tripM / 10), doorsOpen, dark, isTrain, passengers, capacity, balanceEur, Math.floor(shown.hour * 60), getLang(),
    ].join('|');
    if (drawKey === lastDrawKey) return;
    lastDrawKey = drawKey;
    lastDrawMs = nowMs;
    fitCanvas(displayCanvas, displayTexture, CAB_DISPLAY_HEIGHT, scale);
    drawCabDisplay(displayCanvas.getContext('2d'), shown, t, { scale, compact });
    displayTexture.needsUpdate = true;
}

// Whether the driver is looking out of the cab, so its display is the dashboard.
export function isCabInteriorVisible() {
    return Boolean(group?.visible);
}

// Whether that display has room for the passengers and the money too.
export const cabDisplayShowsAccount = () => isCabInteriorVisible() && !isCompactView();

export function disposeCabInterior() {
    if (!group) return;
    if (group.parent) group.parent.remove(group);
    group.traverse((child) => {
        if (child.geometry) child.geometry.dispose();
    });
    for (const texture of group.userData.ownedTextures || []) texture.dispose();
    for (const mat of group.userData.ownedMaterials || []) mat.dispose();
    group = null;
    prewarmed = false;
    lastDrawKey = '';
    lastSignKey = '';
    lastDrawMs = 0;
    leverAngle = 0;
    wiperPhase = 0;
    lastFrameMs = 0;
}
