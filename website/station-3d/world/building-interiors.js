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
    prismSoup,
    outlineCutoutPositions,
    planOutlineInScene,
    planSupportY,
    planFrame,
    planSpawn,
    planOutsideDoor,
    storeyFloorYs,
    walkerLeftPlan,
} from '../core/building-interior-plan.js';
import { buildLandmarkWalkIndex, landmarkSupportY } from '../core/landmark-walk-surfaces.js';
import {
    SURFACE_CLASS,
    SURFACE_COVERAGE_STATE,
    SURFACE_VERTICAL_RELATION,
    compileSurfaceClaim,
} from '../core/surface-hierarchy.js';
import { markSurfaceClaim } from '../core/surface-claim.js';
import { applySurfaceStencil } from './surface-material-authority.js';
import { WATER_CUTOUT_RENDER_ORDER } from './ground-surface-levels.js';
import {
    buildingExteriorBaseY,
    getBuildingShellSource,
    registerBuildingInteriorWalkSurfaces,
    setBuildingExteriorHidden,
    setPlannedTileHidden,
    unregisterBuildingInteriorWalkSurfaces,
} from './buildings.js';
import { terrainEvidenceSceneYAt } from './terrain.js';
import { planLifts } from '../core/building-interior-lifts.js';
import { registerModelLifts, unregisterModelLifts } from './lifts.js';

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

// The terrain under the ground storey: cut away by the depth-independent
// ground-cutout stencil bit, the one water bodies use to open the ground
// (the 3D terrain honours no other), so grass never shows through the floor.
const GROUND_CUTOUT_CLAIM = compileSurfaceClaim({
    surfaceClass: SURFACE_CLASS.WATER_CUTOUT,
    coverageState: SURFACE_COVERAGE_STATE.PUBLISHED,
    verticalRelation: SURFACE_VERTICAL_RELATION.SAME_LEVEL,
    verticalBand: 'ground',
    ownerId: 'building-interior-ground-cutout',
    sourceId: 'world/building-interiors.js',
    replacementBackstopReady: true,
    paintsColor: false,
    cutsBackstop: true,
});

function groundCutoutMesh(ring, y) {
    const positions = outlineCutoutPositions(ring, y);
    if (!positions.length) return null;
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    const material = applySurfaceStencil(new THREE.MeshBasicMaterial({ side: THREE.DoubleSide, toneMapped: false }), GROUND_CUTOUT_CLAIM);
    const mesh = new THREE.Mesh(geometry, material);
    mesh.name = 'BuildingInteriorGroundCutout';
    mesh.renderOrder = WATER_CUTOUT_RENDER_ORDER;
    mesh.frustumCulled = false;
    markSurfaceClaim(mesh, GROUND_CUTOUT_CLAIM);
    return mesh;
}

// The cabin: this much narrower and shallower than the shaft, this much
// taller than its door, with walls this thick.
const CABIN_CLEARANCE_M = 0.12;
const CABIN_OVER_DOOR_M = 0.3;
const CABIN_WALL_M = 0.04;
// A lift door leaf is matched to the plan's leaf by its middle, this close.
const LIFT_LEAF_MATCH_M = 0.05;

function mergedSoups(soups) {
    const merged = { positions: [], normals: [], colors: [] };
    for (const soup of soups) {
        merged.positions.push(...soup.positions);
        merged.normals.push(...soup.normals);
        merged.colors.push(...soup.colors);
    }
    return {
        positions: Float32Array.from(merged.positions),
        normals: Float32Array.from(merged.normals),
        colors: Float32Array.from(merged.colors),
    };
}

function ringMiddle(ring) {
    let x = 0, z = 0;
    for (const [px, pz] of ring) { x += px; z += pz; }
    return [x / ring.length, z / ring.length];
}

// One lift of the plans as the shared passenger-lift system's model lift
// (world/lifts.js): a root on the shaft's middle facing its landings (+z), a
// cabin with a two-leaf door, and at each stop the plan's own landing leaves,
// all sliding along the root's x. key: the building's key.
function buildLift(lift, key, material, nearFloorY) {
    const [nx, nz] = lift.normal;
    const yaw = Math.atan2(nx, nz);
    const cos = Math.cos(yaw), sin = Math.sin(yaw);
    const [cx, cz] = lift.centre;
    const toLocal = ([x, z]) => {
        const dx = x - cx, dz = z - cz;
        return [dx * cos - dz * sin, dx * sin + dz * cos];
    };
    const rect = (x0, z0, x1, z1) => [[[x0, z0], [x1, z0], [x1, z1], [x0, z1]]];
    const W = Math.max(1, lift.widthM - CABIN_CLEARANCE_M), D = Math.max(1, lift.depthM - CABIN_CLEARANCE_M);
    const doorW = Math.min(lift.doorWidthM, W - 2 * CABIN_WALL_M);
    const H = lift.doorHeightM + CABIN_OVER_DOOR_M, T = CABIN_WALL_M;

    const root = new THREE.Group();
    root.name = `BuildingInteriorLift:${lift.id}`;
    root.position.set(cx, 0, cz);
    root.rotation.y = yaw;
    const named = (soup, name) => {
        const mesh = meshFrom(soup, material, name);
        mesh.receiveShadow = true;
        return mesh;
    };

    const cabin = new THREE.Group();
    cabin.add(named(mergedSoups([
        prismSoup(rect(-W / 2, -D / 2, W / 2, D / 2), 0, 0.05, 'liftFloor'),
        prismSoup(rect(-W / 2, -D / 2, W / 2, D / 2), H - 0.05, H, 'lift'),
        prismSoup(rect(-W / 2, -D / 2, W / 2, -D / 2 + T), 0.05, H - 0.05, 'lift'),
        prismSoup(rect(-W / 2, -D / 2, -W / 2 + T, D / 2), 0.05, H - 0.05, 'lift'),
        prismSoup(rect(W / 2 - T, -D / 2, W / 2, D / 2), 0.05, H - 0.05, 'lift'),
        prismSoup(rect(-W / 2, D / 2 - T, -doorW / 2, D / 2), 0.05, H - 0.05, 'lift'),
        prismSoup(rect(doorW / 2, D / 2 - T, W / 2, D / 2), 0.05, H - 0.05, 'lift'),
        prismSoup(rect(-doorW / 2, D / 2 - T, doorW / 2, D / 2), lift.doorHeightM, H - 0.05, 'lift'),
    ]), 'BuildingInteriorLiftCabin'));
    // Its door: two leaves just inside the front, parting to the sides.
    const cabinDoors = [-1, 1].map(side => {
        const x0 = side < 0 ? -doorW / 2 : 0, x1 = side < 0 ? 0 : doorW / 2;
        const leaf = named(prismSoup(rect(x0, D / 2 - T - 0.03, x1, D / 2 - T), 0.05, lift.doorHeightM, 'lift'), 'BuildingInteriorLiftDoor');
        cabin.add(leaf);
        return { object: leaf, closedX: 0, openX: side * doorW / 2 };
    });
    root.add(cabin);

    const stops = lift.stops.map(stop => {
        const doors = stop.leaves.map(leaf => {
            const rings = leaf.rings.map(ring => ring.map(toLocal));
            const xs = rings[0].map(point => point[0]);
            const width = Math.max(...xs) - Math.min(...xs);
            const middle = ringMiddle(rings[0])[0];
            const y0 = stop.floorY + (Number.isFinite(leaf.baseM) ? leaf.baseM : 0);
            const mesh = named(prismSoup(rings, y0, y0 + (Number.isFinite(leaf.heightM) ? leaf.heightM : lift.doorHeightM), 'door'), 'BuildingInteriorLiftLandingDoor');
            root.add(mesh);
            return { object: mesh, closedX: 0, openX: (middle < 0 ? -1 : 1) * width };
        });
        const [lx, lz] = toLocal(stop.landing);
        return { id: String(stop.key), y: stop.floorY, landing: { x: lx, z: lz }, doors, doorNormal: { x: 0, z: 1 }, storey: stop.key };
    });
    // The cabin waits at the stop nearest the walker's storey.
    const waiting = stops.reduce((best, stop) => (Math.abs(stop.y - nearFloorY) < Math.abs(best.y - nearFloorY) ? stop : best));
    cabin.position.set(0, waiting.y, 0);
    root.userData.lifts = [{
        id: `interior:${key}:${lift.id}`, nameKey: 'world.buildingLift', cabin, doors: cabinDoors, stops, widthM: W, depthM: D,
    }];
    return root;
}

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
async function loadPlans(url, entrySignal, readAnswer = answer => interiorStoreysFromAnswer(answer)) {
    if (!url) return { reason: 'no-provider' };
    const started = performance.now();
    const signal = AbortSignal.any([entrySignal, AbortSignal.timeout(PLANS_WAIT_MS)]);
    for (let ask = 1; ; ask++) {
        if (signal.aborted) return { reason: entrySignal.aborted ? 'cancelled' : 'timeout' };
        let read;
        try {
            const response = await fetch(url, { signal });
            if (!response.ok) return { reason: `http-${response.status}` };
            const answer = await response.json();
            if (signal.aborted) return { reason: entrySignal.aborted ? 'cancelled' : 'timeout' };
            read = readAnswer(answer);
        } catch (error) {
            return { reason: error?.name === 'TimeoutError' ? 'timeout' : `fetch-failed: ${error?.message || error}` };
        }
        const delayMs = read.storeys ? null : interiorRetryDelayMs(read, performance.now() - started, PLANS_WAIT_MS);
        if (delayMs === null) return ask > 1 && read.reason ? { ...read, reason: `${read.reason} after ${ask} asks` } : read;
        // The provider names the wait; there is no event to wait on instead.
        await new Promise(resolve => {
            const timer = setTimeout(finish, delayMs);
            function finish() {
                clearTimeout(timer);
                signal.removeEventListener('abort', finish);
                resolve();
            }
            signal.addEventListener('abort', finish, { once: true });
        });
    }
}

// Enters one building by the door the walker stands at: its plans when the
// provider has them, else its empty shell. Resolves to the entered interior
// (where the walker stands, hasLeft, update, dispose) or { error }.
// door: { x, z, lon, lat }, the door in scene metres and on the map;
// toScene(lon, lat) → { x, z }.
export async function enterBuilding(objectId, { door, toScene, signal, isCurrent, bakedSource = null }) {
    if (!isCurrent() || active) return { error: 'cancelled' };
    const source = bakedSource || getBuildingShellSource(objectId);
    if (!source) return { error: 'not-loaded' };
    const terrainYFn = typeof bakedSource?.terrainYAt === 'function' ? bakedSource.terrainYAt : terrainEvidenceSceneYAt;
    const shellPlan = planBuildingShell(source, { terrainYAt: terrainYFn });
    if (!shellPlan) return { error: 'no-shell' };
    const provider = getWorldProvider();
    const plansUrl = door && toScene ? buildingInteriorUrl(provider, { objectId, lon: door.lon, lat: door.lat, floor: 0 }) : null;
    if (plansUrl && (!bakedSource || !String(plansUrl).includes('/demo-api/'))) {
        const started = performance.now();
        const plans = await loadPlans(plansUrl, signal);
        if (!isCurrent() || active) return { error: 'cancelled' };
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
    return enterAsShell(objectId, shellPlan, bakedSource);
}

// Enters a planned building (core/planned-buildings.js) by its plans, on the
// storey the walker stands at: its street door's, or a balcony's. Resolves to
// the entered interior or { error } (no plans offered, none for this storey).
// walker: { x, y, z } in the scene; exterior: what draws its outside ({ tileKey }
// of its model, or { objectIds }); toScene(lon, lat) → { x, z }.
export async function enterPlannedBuilding(buildingId, { exterior, walker, toScene, signal, isCurrent }) {
    if (!isCurrent() || active) return { error: 'cancelled' };
    if (!exterior) return { error: 'not-drawn' };
    // Its ground floor: where its outside stands.
    const baseY = buildingExteriorBaseY(exterior);
    if (!Number.isFinite(baseY)) return { error: 'no-ground' };
    const started = performance.now();
    const plans = await loadPlans(buildingInteriorByIdUrl(getWorldProvider(), { buildingId }), signal,
        answer => interiorStoreysFromAnswer(answer, { entryElevationM: walker.y - baseY }));
    if (!isCurrent() || active) return { error: 'cancelled' };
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
    log(`${buildingId}: storeys ${storeys.map(storey => storey.key).join(', ')} from plans, ${entered.lifts} lifts, in on ${storeys[entry].key}, answer in ${Math.round(performance.now() - started)} ms`);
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
    const lifts = planLifts(storeys.map((storey, index) => ({ key: storey.key, plan: storey.plan, frame: frames[index], floorY: floorYs[index] })));
    // The plan's leaves of each lift's doors, by storey: the lift draws them.
    const liftLeafMiddles = new Map();
    for (const lift of lifts) {
        for (const stop of lift.stops) {
            const middles = liftLeafMiddles.get(stop.key) || [];
            for (const leaf of stop.leaves) middles.push(ringMiddle(leaf.rings[0]));
            liftLeafMiddles.set(stop.key, middles);
        }
    }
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
        const middles = liftLeafMiddles.get(storey.key) || [];
        const liftLeaf = rings => {
            const [x, z] = ringMiddle(rings[0]);
            return middles.some(([mx, mz]) => Math.hypot(mx - x, mz - z) < LIFT_LEAF_MATCH_M);
        };
        const result = buildPlanStorey({ plan: storey.plan, frame: frames[index], floorY: floorYs[index], heightM: storey.heightM, top, liftLeaf });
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
        const walkIndex = buildLandmarkWalkIndex(result.collision);
        registerBuildingInteriorWalkSurfaces(walkKey, walkIndex);
        built.set(index, { pieces, walkKey, walkIndex });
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
    const cutout = groundCutoutMesh(planOutlineInScene(storeys[0].plan, frames[0]), floorYs[0]);
    if (cutout) group.add(cutout);
    const liftRoots = lifts.map(lift => buildLift(lift, key, material, floorYs[entry]));
    for (const root of liftRoots) group.add(root);
    scene.add(group);
    for (const root of liftRoots) registerModelLifts(root);
    const previousNear = camera.near;
    camera.near = Math.min(previousNear, INSIDE_NEAR_M);
    camera.updateProjectionMatrix();

    active = {
        objectId: key,
        storeys: storeys.length,
        entryStorey: storeys[entry].key,
        lifts: lifts.length,
        fromPlans: true,
        stepUpM: INSIDE_STEP_UP_M,
        hiddenPieces,
        spawn: planSpawn(outsideDoor, floorYs[entry]),
        hasLeft(x, z) {
            return walkerLeftPlan({ outline, balconies }, x, z, LEAVE_DISTANCE_M);
        },
        // Where the walker stands inside: the plans' own floors, never the
        // terrain beneath them (it may rise above the ground storey's floor).
        // undefined outside the outline and its balconies; null over a void.
        supportYAt(x, z, maxY) {
            return planSupportY({ outline, balconies }, [...built.values()].map(storey => storey.walkIndex), x, z, maxY);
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
            cutout?.material.dispose();
            for (const root of liftRoots) unregisterModelLifts(root);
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
function enterAsShell(objectId, plan, bakedSource = null) {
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
    const walkIndex = buildLandmarkWalkIndex(shell.collision);
    registerBuildingInteriorWalkSurfaces(walkKey, walkIndex);
    const hiddenPieces = bakedSource?.setExteriorHidden
        ? bakedSource.setExteriorHidden(true)
        : setBuildingExteriorHidden(objectId, true);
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
        supportYAt(x, z, maxY) {
            if (!pointInsideShell(plan.rings, x, z, plan.door)) return undefined;
            const y = landmarkSupportY(walkIndex, x, z, maxY);
            return Number.isFinite(y) ? y : doorway.floorY;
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
            if (bakedSource?.setExteriorHidden) bakedSource.setExteriorHidden(false);
            else setBuildingExteriorHidden(objectId, false);
            camera.near = previousNear;
            camera.updateProjectionMatrix();
        },
    };
    return active;
}

export function leaveBuilding(interior) {
    if (active !== interior) return;
    const leaving = active;
    active = null;
    leaving?.dispose();
    return !!leaving;
}
