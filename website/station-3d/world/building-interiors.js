// Entering a building on foot: its outside is hidden, the empty shell
// (core/building-shell.js) is drawn and walked in its place, and both are undone
// when the walker leaves by the door. Loaded on the first E press at a door, so
// a player who never enters a building never loads or runs any of it.

import * as THREE from 'three';
import { camera, scene } from '../scene/setup.js';
import {
    buildBuildingShell,
    distanceToShellWalls,
    planBuildingShell,
    pointInsideShell,
} from '../core/building-shell.js';
import { buildLandmarkWalkIndex } from '../core/landmark-walk-surfaces.js';
import {
    getBuildingShellSource,
    registerBuildingInteriorWalkSurfaces,
    setBuildingExteriorHidden,
    unregisterBuildingInteriorWalkSurfaces,
} from './buildings.js';
import { terrainEvidenceSceneYAt } from './terrain.js';

// Inside, walls are an arm's length away: the outdoor 0.5 m near plane would
// cut them open whenever the walker stands at one.
const INSIDE_NEAR_M = 0.1;
// Where the walker appears: this far in from the door.
const SPAWN_INSIDE_M = 0.8;
// The walker has left once this far outside the outline.
const LEAVE_DISTANCE_M = 1.2;

let active = null;

export function activeBuildingInterior() {
    return active;
}

// Builds and shows the shell of one building and returns where the walker
// stands in it, or null with a reason when the building cannot be entered.
export function enterBuilding(objectId) {
    if (active) leaveBuilding();
    const source = getBuildingShellSource(objectId);
    if (!source) return { error: 'not-loaded' };
    const plan = planBuildingShell(source, { terrainYAt: terrainEvidenceSceneYAt });
    const shell = plan && buildBuildingShell(plan);
    if (!shell?.doorway) return { error: 'no-shell' };

    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(shell.render.positions, 3));
    geometry.setAttribute('normal', new THREE.BufferAttribute(shell.render.normals, 3));
    geometry.setAttribute('color', new THREE.BufferAttribute(shell.render.colors, 3));
    const material = new THREE.MeshStandardMaterial({
        vertexColors: true,
        side: THREE.DoubleSide,
        roughness: 0.9,
        metalness: 0,
    });
    const mesh = new THREE.Mesh(geometry, material);
    mesh.name = 'BuildingInteriorShell';
    // Its slabs and walls shade the inside from the sun. Adding and removing a
    // caster also changes the cached sun shadow's caster set
    // (core/cached-shadow-map.js), so the hidden outside's shadow is redrawn.
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    mesh.userData.buildingInterior = String(objectId);

    const walkKey = `interior:${objectId}`;
    registerBuildingInteriorWalkSurfaces(walkKey, buildLandmarkWalkIndex(shell.collision));
    const hiddenPieces = setBuildingExteriorHidden(objectId, true);
    scene.add(mesh);
    const previousNear = camera.near;
    camera.near = Math.min(previousNear, INSIDE_NEAR_M);
    camera.updateProjectionMatrix();

    const { doorway } = shell;
    active = {
        objectId: String(objectId),
        storeys: shell.storeys,
        openings: shell.openings,
        hiddenPieces,
        spawn: {
            x: doorway.x + doorway.inwardX * SPAWN_INSIDE_M,
            z: doorway.z + doorway.inwardZ * SPAWN_INSIDE_M,
            y: doorway.floorY,
            // Facing into the building (heading 0 looks along -z).
            yaw: Math.atan2(doorway.inwardX, -doorway.inwardZ),
        },
        hasLeft(x, z) {
            return !pointInsideShell(plan.rings, x, z, plan.door)
                && distanceToShellWalls(plan.rings, x, z, plan.door) > LEAVE_DISTANCE_M;
        },
        dispose() {
            scene.remove(mesh);
            geometry.dispose();
            material.dispose();
            unregisterBuildingInteriorWalkSurfaces(walkKey);
            setBuildingExteriorHidden(objectId, false);
            camera.near = previousNear;
            camera.updateProjectionMatrix();
        },
    };
    return active;
}

export function leaveBuilding() {
    const leaving = active;
    active = null;
    leaving?.dispose();
    return !!leaving;
}
