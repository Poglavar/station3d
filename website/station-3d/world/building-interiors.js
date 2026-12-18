// Entering a building on foot: its outside is hidden, and its inside is drawn
// and walked in its place until the walker leaves by the door. The inside is
// the building's floor plans when the world provider has a full answer for it
// (core/building-interior-plan.js: rooms, doors that open, stairs between the
// storeys), else the empty shell (core/building-shell.js). A planned building
// (core/planned-buildings.js) is entered by its plans only, from its street
// door or from a balcony, on the storey the walker stands at. Loaded on the
// first E press at a door, so a player who never enters a building never
// loads, asks for or runs any of it.

import * as THREE from 'three';
import { camera, scene } from '../scene/setup.js';
import { getWorldProvider } from '../core/api.js';
import {
    buildBuildingShell,
    distanceToShellWalls,
    planBuildingShell,
    pointInsideShell,
} from '../core/building-shell.js';
import {
    buildingInteriorByIdUrl, buildingInteriorUrl, interiorRetryDelayMs, interiorStoreysFromAnswer,
} from '../core/building-interior-request.js';
import {
    buildPlanStorey,
    nextDoorOpening,
    planFrame,
    planSpawn,
    planOutsideDoor,
    storeyFloorYs,
    walkerLeftPlan,
} from '../core/building-interior-plan.js';
import { buildLandmarkWalkIndex } from '../core/landmark-walk-surfaces.js';
import {
    buildingExteriorBaseY,
    getBuildingShellSource,
    registerBuildingInteriorWalkSurfaces,
    setBuildingExteriorHidden,
    setPlannedTileHidden,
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
// How long the door takes to open at most: the wait for the provider's plans,
// asking again while it says it is still estimating. Past it the building is
// entered as its empty shell.
const PLANS_WAIT_MS = 10000;
// The walker's step-up inside a building drawn from plans: a stair's riser
// with room to spare, never the slab of the storey above a flight.
const INSIDE_STEP_UP_M = 0.5;
// A door leaf swings for a walker this close in height to its storey's floor.
const DOOR_STOREY_BAND_M = 1.6;

let active = null;

export function activeBuildingInterior() {
    return active;
}

function log(message) {
    console.info(`[${new Date().toISOString()}] [building-interior] ${message}`);
}

function meshFrom(soup, material, name) {
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(soup.positions, 3));
    geometry.setAttribute('normal', new THREE.BufferAttribute(soup.normals, 3));
    if (soup.colors) geometry.setAttribute('color', new THREE.BufferAttribute(soup.colors, 3));
    const mesh = new THREE.Mesh(geometry, material);
    mesh.name = name;
    return mesh;
}

function wallMaterial() {
    return new THREE.MeshStandardMaterial({ vertexColors: true, side: THREE.DoubleSide, roughness: 0.9, metalness: 0 });
}

// The provider's plans at url, as the storeys to draw, or { reason } (no plans
// offered, not ready, not reachable). readAnswer: the answer → storeys or reason.
async function loadPlans(url, readAnswer = answer => interiorStoreysFromAnswer(answer)) {
    if (!url) return { reason: 'no-provider' };
    const started = performance.now();
    const signal = AbortSignal.timeout(PLANS_WAIT_MS);
    for (let ask = 1; ; ask++) {
        let read;
        try {
            const response = await fetch(url, { signal });
            if (!response.ok) return { reason: `http-${response.status}` };
            read = readAnswer(await response.json());
        } catch (error) {
            return { reason: error?.name === 'TimeoutError' ? 'timeout' : `fetch-failed: ${error?.message || error}` };
        }
        const delayMs = read.storeys ? null : interiorRetryDelayMs(read, performance.now() - started, PLANS_WAIT_MS);
        if (delayMs === null) return ask > 1 && read.reason ? { ...read, reason: `${read.reason} after ${ask} asks` } : read;
        // The provider names the wait; there is no event to wait on instead.
        await new Promise(resolve => setTimeout(resolve, delayMs));
    }
}

// Enters one building by the door the walker stands at: its plans when the
// provider has them, else its empty shell. Resolves to the entered interior
// (where the walker stands, hasLeft, update, dispose) or { error }.
// door: { x, z, lon, lat }, the door in scene metres and on the map;
// toScene(lon, lat) → { x, z }.
export async function enterBuilding(objectId, { door = null, toScene = null } = {}) {
    if (active) leaveBuilding();
    const source = getBuildingShellSource(objectId);
    if (!source) return { error: 'not-loaded' };
    const shellPlan = planBuildingShell(source, { terrainYAt: terrainEvidenceSceneYAt });
    if (!shellPlan) return { error: 'no-shell' };
    if (door && toScene) {
        const started = performance.now();
        const plans = await loadPlans(buildingInteriorUrl(getWorldProvider(), { objectId, lon: door.lon, lat: door.lat, floor: 0 }));
        if (active) leaveBuilding();
        if (plans.storeys) {
            const entered = enterByPlans({ key: String(objectId), exterior: { objectIds: [objectId] }, entryFloorY: shellPlan.levels[0], near: door }, plans, toScene);
            if (!entered.error) {
                log(`${objectId}: ${plans.storeys.length} storeys from plans (${plans.storeys.map(storey => `${storey.key} ${storey.source}`).join(', ')}), answer in ${Math.round(performance.now() - started)} ms`);
                return entered;
            }
            log(`${objectId}: plans not drawn (${entered.error}); the empty shell instead`);
        } else {
            log(`${objectId}: no plans (${plans.reason}); the empty shell instead`);
        }
    }
    return enterAsShell(objectId, shellPlan);
}

// Enters a planned building (core/planned-buildings.js) by its plans, on the
// storey the walker stands at: its street door's, or a balcony's. Resolves to
// the entered interior or { error } (no plans offered, none for this storey).
// walker: { x, y, z } in the scene; exterior: what draws its outside ({ tileKey }
// of its model, or { objectIds }); toScene(lon, lat) → { x, z }.
export async function enterPlannedBuilding(buildingId, { exterior, walker, toScene } = {}) {
    if (active) leaveBuilding();
    if (!exterior) return { error: 'not-drawn' };
    // Its ground floor: where its outside stands.
    const baseY = buildingExteriorBaseY(exterior);
    if (!Number.isFinite(baseY)) return { error: 'no-ground' };
    const started = performance.now();
    const plans = await loadPlans(buildingInteriorByIdUrl(getWorldProvider(), { buildingId }),
        answer => interiorStoreysFromAnswer(answer, { entryElevationM: walker.y - baseY }));
    if (active) leaveBuilding();
    if (!plans.storeys) {
        log(`${buildingId}: no plans to enter by (${plans.reason})`);
        return { error: plans.reason };
    }
    const { storeys, entry } = plans;
    const entered = enterByPlans({
        key: buildingId, exterior, entryFloorY: baseY + storeys[entry].elevationM, near: walker,
    }, plans, toScene);
    if (entered.error) {
        log(`${buildingId}: plans not drawn (${entered.error})`);
        return entered;
    }
    log(`${buildingId}: storeys ${storeys.map(storey => storey.key).join(', ')} from plans, in on ${storeys[entry].key}, answer in ${Math.round(performance.now() - started)} ms`);
    return entered;
}

// The storeys of the plans, the door's storey built at once and the others
// one per frame (update), so a tall block never builds in one frame. key: the
// building's own key; exterior: what draws its outside ({ objectIds } or
// { tileKey }); entryFloorY: the scene Y of the entry storey's floor; near:
// { x, z }, where the walker comes in.
function enterByPlans({ key, exterior, entryFloorY, near }, { storeys, entry }, toScene) {
    const frames = storeys.map(storey => planFrame(storey.plan, toScene));
    if (frames.some(frame => !frame)) return { error: 'no-frame' };
    const floorYs = storeyFloorYs(storeys, entry, entryFloorY);
    const outsideDoor = planOutsideDoor(storeys[entry].plan, frames[entry], near);
    if (!outsideDoor) return { error: 'no-outside-door' };

    const material = wallMaterial();
    const glassMaterial = new THREE.MeshStandardMaterial({
        color: 0xbcd4e0, transparent: true, opacity: 0.22, side: THREE.DoubleSide, depthWrite: false, roughness: 0.1, metalness: 0,
    });
    const group = new THREE.Group();
    group.name = 'BuildingInteriorPlans';
    group.userData.buildingInterior = key;
    const built = new Map();
    const leaves = [];
    let outline = null;
    const balconies = [];

    const buildStorey = index => {
        const storey = storeys[index];
        const top = index === storeys.length - 1;
        const result = buildPlanStorey({ plan: storey.plan, frame: frames[index], floorY: floorYs[index], heightM: storey.heightM, top });
        const pieces = [];
        const solid = meshFrom(result.render, material, `BuildingInteriorStorey:${storey.key}`);
        // Its slabs and walls shade the inside from the sun; adding a caster
        // redraws the cached sun shadow (core/cached-shadow-map.js).
        solid.castShadow = true;
        solid.receiveShadow = true;
        pieces.push(solid);
        if (result.glass.positions.length) pieces.push(meshFrom(result.glass, glassMaterial, `BuildingInteriorGlass:${storey.key}`));
        for (const leaf of result.doors) {
            // The leaf turns about its hinge; it casts no shadow, as the cached
            // sun shadow does not follow a swing.
            const pivot = new THREE.Group();
            pivot.position.set(leaf.hinge[0], 0, leaf.hinge[1]);
            const mesh = meshFrom(leaf, material, 'BuildingInteriorDoor');
            mesh.receiveShadow = true;
            pivot.add(mesh);
            pieces.push(pivot);
            leaves.push({ pivot, hingeX: leaf.hinge[0], hingeZ: leaf.hinge[1], floorY: floorYs[index], openYaw: leaf.openYaw, opening: 0 });
        }
        for (const piece of pieces) group.add(piece);
        const walkKey = `interior:${key}:${storey.key}`;
        registerBuildingInteriorWalkSurfaces(walkKey, buildLandmarkWalkIndex(result.collision));
        built.set(index, { pieces, walkKey });
        balconies.push(...result.balconies);
        if (index === entry) outline = result.outline;
    };

    buildStorey(entry);
    if (!outline) {
        for (const { walkKey } of built.values()) unregisterBuildingInteriorWalkSurfaces(walkKey);
        material.dispose();
        glassMaterial.dispose();
        return { error: 'no-outline' };
    }
    // Nearest storeys first.
    const pending = storeys.map((_, index) => index).filter(index => index !== entry)
        .sort((a, b) => Math.abs(a - entry) - Math.abs(b - entry));

    const hiddenPieces = setExteriorHidden(exterior, true);
    scene.add(group);
    const previousNear = camera.near;
    camera.near = Math.min(previousNear, INSIDE_NEAR_M);
    camera.updateProjectionMatrix();

    active = {
        objectId: key,
        storeys: storeys.length,
        entryStorey: storeys[entry].key,
        fromPlans: true,
        stepUpM: INSIDE_STEP_UP_M,
        hiddenPieces,
        spawn: planSpawn(outsideDoor, floorYs[entry]),
        hasLeft(x, z) {
            return walkerLeftPlan({ outline, balconies }, x, z, LEAVE_DISTANCE_M);
        },
        // Per frame while inside: one more storey built, and the doors near
        // the walker opened.
        update(x, y, z, dtS) {
            if (pending.length) buildStorey(pending.shift());
            for (const leaf of leaves) {
                const next = nextDoorOpening(leaf.opening, {
                    distanceM: Math.hypot(x - leaf.hingeX, z - leaf.hingeZ),
                    sameStorey: Math.abs(y - leaf.floorY) < DOOR_STOREY_BAND_M,
                    dtS,
                });
                if (next === leaf.opening) continue;
                leaf.opening = next;
                leaf.pivot.rotation.y = leaf.openYaw * next;
            }
        },
        dispose() {
            scene.remove(group);
            group.traverse(node => node.geometry?.dispose());
            material.dispose();
            glassMaterial.dispose();
            for (const { walkKey } of built.values()) unregisterBuildingInteriorWalkSurfaces(walkKey);
            setExteriorHidden(exterior, false);
            camera.near = previousNear;
            camera.updateProjectionMatrix();
        },
    };
    return active;
}

// Hides or restores what draws a building's outside; how many pieces.
function setExteriorHidden(exterior, hidden) {
    if (exterior.tileKey != null) return setPlannedTileHidden(exterior.tileKey, hidden);
    let pieces = 0;
    for (const id of exterior.objectIds || []) pieces += setBuildingExteriorHidden(id, hidden);
    return pieces;
}

// The empty shell of a building the provider has no plans for.
function enterAsShell(objectId, plan) {
    const shell = buildBuildingShell(plan);
    if (!shell?.doorway) return { error: 'no-shell' };
    const material = wallMaterial();
    const mesh = meshFrom(shell.render, material, 'BuildingInteriorShell');
    const geometry = mesh.geometry;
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
        // A shell has nothing that moves.
        update() {},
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
