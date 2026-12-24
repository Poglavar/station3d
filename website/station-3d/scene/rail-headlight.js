// Owns the player-controlled rail headlight configuration on the scene's single
// pre-allocated SpotLight so toggling it at tunnel portals or night never
// changes NUM_SPOT_LIGHTS and never stalls WebGL with shader recompilation.

import * as THREE from 'three';

import { resolveRailHeadlightFrame } from '../core/rail-headlight.js';
import { playerSpotLight, playerSpotTarget, scene } from './setup.js';

const OWNER = 'rail-headlight';
const HEADLIGHT_COLOR = 0xfff1c4;
const HEADLIGHT_INTENSITY = 28 * Math.PI;
const HEADLIGHT_DISTANCE_M = 150;
const HEADLIGHT_ANGLE_RAD = 0.32;
const HEADLIGHT_PENUMBRA = 0.55;
const HEADLIGHT_DECAY = 1.2;

let fallbackSpot = null;
let fallbackTarget = null;

function resolveSpot() {
    if (playerSpotLight && playerSpotTarget) {
        return { spot: playerSpotLight, target: playerSpotTarget, shared: true };
    }
    if (!fallbackSpot && scene) {
        fallbackSpot = new THREE.SpotLight(
            HEADLIGHT_COLOR,
            0,
            HEADLIGHT_DISTANCE_M,
            HEADLIGHT_ANGLE_RAD,
            HEADLIGHT_PENUMBRA,
            HEADLIGHT_DECAY,
        );
        fallbackSpot.name = 'PlayerRailHeadlight';
        fallbackSpot.castShadow = false;
        fallbackTarget = new THREE.Object3D();
        fallbackTarget.name = 'PlayerRailHeadlightTarget';
        scene.add(fallbackSpot);
        scene.add(fallbackTarget);
        fallbackSpot.target = fallbackTarget;
    }
    return fallbackSpot ? { spot: fallbackSpot, target: fallbackTarget, shared: false } : null;
}

export function updateRailHeadlight(input) {
    const frame = resolveRailHeadlightFrame(input);
    if (!frame) {
        const active = playerSpotLight || fallbackSpot;
        if (active && (!active.userData.owner || active.userData.owner === OWNER)) {
            active.intensity = 0;
            active.userData.owner = null;
        }
        return null;
    }
    const rig = resolveSpot();
    if (!rig) return frame;
    const { spot, target } = rig;
    spot.userData.owner = OWNER;
    spot.color.setHex(HEADLIGHT_COLOR);
    spot.distance = HEADLIGHT_DISTANCE_M;
    spot.angle = HEADLIGHT_ANGLE_RAD;
    spot.penumbra = HEADLIGHT_PENUMBRA;
    spot.decay = HEADLIGHT_DECAY;
    spot.position.set(frame.position.x, frame.position.y, frame.position.z);
    target.position.set(frame.target.x, frame.target.y, frame.target.z);
    spot.intensity = HEADLIGHT_INTENSITY;
    return frame;
}

export function disposeRailHeadlight() {
    if (playerSpotLight && (!playerSpotLight.userData.owner || playerSpotLight.userData.owner === OWNER)) {
        playerSpotLight.intensity = 0;
        playerSpotLight.userData.owner = null;
    }
    if (fallbackSpot) {
        fallbackSpot.removeFromParent();
        fallbackSpot.dispose();
        fallbackSpot = null;
    }
    if (fallbackTarget) {
        fallbackTarget.removeFromParent();
        fallbackTarget = null;
    }
}
