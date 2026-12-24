// The walker's own handheld lamp: reuses the scene's single pre-allocated
// SpotLight (shared with rail-headlight, which is never active on foot) so
// toggling night walk never changes NUM_SPOT_LIGHTS and never triggers a
// full-scene WebGL shader recompile stall.
//
// cab.js owns the camera pose, so it calls updateWalkerLamp() each walk frame
// with the eye position + forward vector and whether it's dark enough to be on.

import * as THREE from 'three';
import { playerSpotLight, playerSpotTarget, scene } from './setup.js';

const OWNER = 'walker-lamp';
const LAMP_COLOR = 0xffe6b0;      // warm white
const LAMP_INTENSITY = 4.2 * Math.PI;  // π-scaled to match setup.js's convention
const LAMP_DISTANCE = 42;         // reach (m)
const LAMP_ANGLE = 0.62;          // cone half-angle (rad)
const LAMP_PENUMBRA = 0.5;        // soft edge
const AIM_AHEAD = 8;              // metres in front the cone is aimed
const AIM_DROP = 4.5;             // metres below eye the aim point sits (look down)

let fallbackSpot = null;
let fallbackTarget = null;

function resolveSpot() {
    if (playerSpotLight && playerSpotTarget) {
        return { spot: playerSpotLight, target: playerSpotTarget };
    }
    if (!fallbackSpot && scene) {
        fallbackSpot = new THREE.SpotLight(LAMP_COLOR, 0, LAMP_DISTANCE, LAMP_ANGLE, LAMP_PENUMBRA, 1.2);
        fallbackSpot.castShadow = false;
        fallbackTarget = new THREE.Object3D();
        scene.add(fallbackSpot);
        scene.add(fallbackTarget);
        fallbackSpot.target = fallbackTarget;
    }
    return fallbackSpot ? { spot: fallbackSpot, target: fallbackTarget } : null;
}

// eyeX/eyeY/eyeZ — camera position; fx/fz — normalised forward heading (XZ).
// `on` gates the whole thing (walk mode AND night). When off the light is
// parked at zero intensity and stays in the graph (zero shader recompiles).
export function updateWalkerLamp(eyeX, eyeY, eyeZ, fx, fz, on) {
    if (!on) {
        const active = playerSpotLight || fallbackSpot;
        if (active && (!active.userData.owner || active.userData.owner === OWNER)) {
            active.intensity = 0;
            active.userData.owner = null;
        }
        return;
    }
    const rig = resolveSpot();
    if (!rig) return;
    const { spot, target } = rig;
    spot.userData.owner = OWNER;
    spot.color.setHex(LAMP_COLOR);
    spot.distance = LAMP_DISTANCE;
    spot.angle = LAMP_ANGLE;
    spot.penumbra = LAMP_PENUMBRA;
    spot.decay = 1.2;
    spot.position.set(eyeX, eyeY, eyeZ);
    target.position.set(eyeX + fx * AIM_AHEAD, eyeY - AIM_DROP, eyeZ + fz * AIM_AHEAD);
    spot.intensity = LAMP_INTENSITY;
}

export function disposeWalkerLamp() {
    if (playerSpotLight && (!playerSpotLight.userData.owner || playerSpotLight.userData.owner === OWNER)) {
        playerSpotLight.intensity = 0;
        playerSpotLight.userData.owner = null;
    }
    if (fallbackSpot) {
        if (fallbackSpot.parent) fallbackSpot.parent.remove(fallbackSpot);
        fallbackSpot.dispose();
        fallbackSpot = null;
    }
    if (fallbackTarget) {
        if (fallbackTarget.parent) fallbackTarget.parent.remove(fallbackTarget);
        fallbackTarget = null;
    }
}
