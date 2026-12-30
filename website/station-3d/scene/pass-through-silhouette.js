// The look of a rail vehicle while the player's own passes through it (core/rail-pass-through.js):
// the orange of the replaced buildings and tracks.

import * as THREE from 'three';
import { registerShared } from '../core/dispose.js';

let material = null;

export function passThroughSilhouetteMaterial() {
    if (!material) {
        material = new THREE.MeshBasicMaterial({
            color: 0xff7a45,
            transparent: true,
            opacity: 0.16,
            depthWrite: false,
            side: THREE.DoubleSide,
            // Two trams of one model share their surfaces while they coincide.
            polygonOffset: true,
            polygonOffsetFactor: -1,
            polygonOffsetUnits: -1,
        });
        material.name = 'RailPassThroughSilhouette';
        registerShared(material);
    }
    return material;
}

// Draws a whole vehicle as the silhouette, or gives it its own materials back.
export function setPassThroughSilhouette(vehicle, on) {
    if (Boolean(vehicle.userData.passThroughMaterials) === on) return;
    if (on) {
        const own = new Map();
        vehicle.traverse((child) => {
            if (child.isMesh) own.set(child, child.material);
        });
        for (const child of own.keys()) child.material = passThroughSilhouetteMaterial();
        vehicle.userData.passThroughMaterials = own;
        return;
    }
    for (const [child, ownMaterial] of vehicle.userData.passThroughMaterials) child.material = ownMaterial;
    vehicle.userData.passThroughMaterials = null;
}
