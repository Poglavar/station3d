// Solid building walls for the walker: a circle slides along footprint edges
// instead of passing through a facade and dropping under the visible ground
// (Split and Zagreb, 2026-09-09 audit). Walls come from the live footprint
// index or the baked pack's facade index; both hand over footprints shaped
// `{ objectId, baseY?, topY?, segments: [{ ax, az, bx, bz, baseY?, topY?,
// normalX?, normalZ? }] }` in scene metres.
//
// A wall with a known outward normal (the live index derives one from the
// footprint ring's winding) blocks only from its OUTWARD side, so a walker who
// is already inside — a bad spawn, an old save, a courtyard reached through an
// archway — walks straight out again instead of being sealed in. Walls without
// a normal (the pack's facade index: DoubleSide meshes, so winding proves
// nothing, and one claim per chunk, so no per-building outline) block from
// whichever side the walker approaches; a walker already embedded in such a
// wall's band is let through it rather than wedged. Pure, so the sliding rule
// is unit-tested without a renderer.

import { finiteOrNull } from './math.js';

export const WALK_WALL_BODY_RADIUS_M = 0.35;
const BODY_TOP_M = 1.7;
const FOOT_CLEARANCE_M = 0.25;
// Matches the walker's step-up: anything you could stand on top of is
// climbed, not collided with.
const STEP_UP_M = 1.75;
const MAX_SUBSTEP_M = 0.3;
// A live footprint may not know its height; a facade is tall until proven low.
const ASSUMED_WALL_HEIGHT_M = 24;

function finite(value) {
    return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

// Where a far building's walls stand and end, from its render payload:
// `{ baseY, heightM, topY }` in scene metres. `absoluteToSceneY` converts a
// surveyed ground height; without one the world is flat and every base is 0.
// A building whose payload carries no ground keeps a null base, so the wall
// stands on the terrain under the walker. Cast through Number(), that null
// became 0 m above the datum and put the walls far below the walker's feet,
// where they blocked nothing.
export function buildingFootprintVerticalExtent(properties, absoluteToSceneY = null) {
    const heightM = [properties?.height, properties?.ridge_height_m, properties?.eave_height_m]
        .map(Number)
        .find(value => Number.isFinite(value) && value > 0) ?? null;
    let baseY = 0;
    if (typeof absoluteToSceneY === 'function') {
        const groundZ = finiteOrNull(properties?.ground_z_m);
        baseY = groundZ === null ? null : finite(absoluteToSceneY(groundZ));
    }
    return {
        baseY,
        heightM,
        topY: baseY !== null && heightM !== null ? baseY + heightM : null,
    };
}

// A wall with no surveyed base stands on the ground under the walker, never
// on the walker's own feet: anchored to the feet, an unknown facade followed a
// jetpack walker up and held them at every altitude (Zagreb, 2026-09-10).
// `groundY` is the terrain under the walker; without one the feet remain the
// only reference. A footprint may name its height (`heightM`) without knowing
// where it stands, so the top is taken from that before the assumed cornice.
function wallBlocksAtHeight(segment, footprint, feetY, groundY, stepUpM = STEP_UP_M) {
    const baseY = finite(segment.baseY) ?? finite(footprint.baseY) ?? groundY ?? feetY;
    const topY = finite(segment.topY) ?? finite(footprint.topY)
        ?? (baseY + (finite(footprint.heightM) ?? ASSUMED_WALL_HEIGHT_M));
    if (topY <= feetY + FOOT_CLEARANCE_M) return false;
    if (baseY >= feetY + BODY_TOP_M) return false;
    if (topY <= feetY + stepUpM) return false;
    return true;
}

// Flattens footprints into the walls that can block a walker standing at
// `feetY`, with the per-wall constants the substep loop needs. `groundY` is
// the terrain under the walker, the base for walls that do not know theirs.
// `stepUpM` is the highest wall top climbed rather than collided with: inside
// a building a stair's side or a window sill is a wall, not a step.
export function walkerWallsFromFootprints(footprints, feetY, { groundY = null, stepUpM = STEP_UP_M } = {}) {
    const walls = [];
    const groundReferenceY = finite(groundY);
    for (const footprint of footprints || []) {
        for (const segment of footprint?.segments || []) {
            const ax = finite(segment?.ax);
            const az = finite(segment?.az);
            const bx = finite(segment?.bx);
            const bz = finite(segment?.bz);
            if (ax === null || az === null || bx === null || bz === null) continue;
            const ex = bx - ax;
            const ez = bz - az;
            const lengthSq = ex * ex + ez * ez;
            if (lengthSq < 1e-6) continue;
            if (!wallBlocksAtHeight(segment, footprint, feetY, groundReferenceY, stepUpM)) continue;
            const nx = finite(segment.normalX);
            const nz = finite(segment.normalZ);
            // Which side of the directed edge is "outside": the sign of
            // cross(edge, outwardNormal). Zero means unknown.
            const outwardSide = nx !== null && nz !== null
                ? Math.sign(ex * nz - ez * nx)
                : 0;
            walls.push({ ax, az, bx, bz, ex, ez, lengthSq, outwardSide, objectId: String(footprint.objectId ?? '') });
        }
    }
    return walls;
}

// A custom model has one wall slice per material. Only treat those open
// fragments as a shell if the body is surrounded in every sampled direction.
// Closed survey outlines use even/odd containment (including courtyards).
function wallRay(walls, x, z, dx, dz) {
    let count = 0, nearest = Infinity;
    for (const w of walls) {
        const ax = w.ax - x, az = w.az - z;
        const u = dx * az - dz * ax;
        const v = dx * (w.bz - z) - dz * (w.bx - x);
        if ((u > 0) === (v > 0)) continue;
        const t = u / (u - v);
        const d = dx * (ax + w.ex * t) + dz * (az + w.ez * t);
        if (d > 0) {
            count++;
            nearest = Math.min(nearest, d);
        }
    }
    return { count, nearest };
}

// The loading hold runs walking physics with zero elapsed time. When the
// permanent ground replaces higher provisional support, the feet can still
// be suspended at the old height with zero velocity. Slice the walls at the
// new support, leaving real drops, flight and explicit spawns alone.
export function freeWalkSpawnFeetY(walk) {
    if (!walk || walk.spawnY !== 0 || walk.initialGroundY != null || walk.parachute) return null;
    if (!walk.airborne) return finite(walk.y);
    return walk.vy === 0 && !walk.groundMissSeconds ? finite(walk.lastDetectedGroundY) : null;
}

export function exteriorSpawnPoint(x, z, footprints, { feetY = 0, heading = 0, accept = () => true } = {}) {
    const rings = [], slices = [], all = [];
    for (const footprint of footprints || []) {
        const walls = walkerWallsFromFootprints([footprint], feetY, { stepUpM: 0.3 });
        if (footprint.closed && walls.length >= 3) rings.push(walls);
        if (footprint.landmarkWalk) {
            for (const wall of walls) slices.push(wall);
        }
        for (const wall of walls) all.push(wall);
    }
    const inRing = (px, pz) => rings.some(ring => wallRay(ring, px, pz, 1, 0).count % 2);
    const inside = inRing(x, z);
    if (!inside && !slices.length) return null;
    const maxWallDistanceM = 30;
    const exits = [];
    const directions = [];
    for (let i = 0; i < 16; i++) {
        const angle = heading + i * Math.PI / 8;
        const dx = -Math.sin(angle), dz = Math.cos(angle);
        directions.push({ dx, dz });
        const d = wallRay(inside ? all : slices, x, z, dx, dz).nearest;
        if (d > maxWallDistanceM) {
            if (!inside) return null;
            continue;
        }
        exits.push({ dx, dz, d, cost: d + 18 * (1 - Math.cos(angle - heading)) });
    }
    // Leave room to see the facade, preferably looking back towards it.
    // Reject a second facade, an unsupported step or a point still indoors.
    exits.sort((a, b) => a.cost - b.cost);
    for (const { dx, dz, d } of exits) {
        // Leave extra viewing distance for towers. Keep the closer option
        // on narrow streets and never jump across another facade to get it.
        const offsets = slices.length ? [9, 4] : [4];
        for (const offset of offsets) {
            const px = x + dx * (d + offset), pz = z + dz * (d + offset);
            if (inRing(px, pz) || all.some(w => distanceToWall(w, px, pz) < 1.1)) continue;
            if (wallRay(all, px, pz, -dx, -dz).nearest < offset - 1.5) continue;
            if (slices.length && wallRay(slices, px, pz, dx, dz).nearest < 3) continue;
            // The first wall can be an interior partition. Apply the same
            // enclosure test at the destination before accepting its floor.
            if (slices.length && directions.every(dir =>
                wallRay(slices, px, pz, dir.dx, dir.dz).nearest <= maxWallDistanceM)) continue;
            if (accept(px, pz)) return { x: px, z: pz };
        }
    }
    return null;
}

// Distance from a point to a wall segment.
function distanceToWall(wall, x, z) {
    const tl = ((x - wall.ax) * wall.ex + (z - wall.az) * wall.ez) / wall.lengthSq;
    const t = Math.max(0, Math.min(1, tl));
    return Math.hypot(x - (wall.ax + t * wall.ex), z - (wall.az + t * wall.ez));
}

// A walker this far inside a wall's body band did not get there through this
// code; let them out instead of wedging them. A walker sliding along a wall
// sits at exactly the radius and is never treated as embedded.
const EMBEDDED_SLACK_M = 0.05;

// Which walls can block a walker standing at (x, z): outward-normal walls when
// the walker is on their outside, and normal-less walls the walker is not
// already embedded in.
function wallsBlockingFrom(walls, fromX, fromZ, radius) {
    const blocking = [];
    for (const wall of walls) {
        if (wall.outwardSide !== 0) {
            const fromSign = Math.sign(sideOf(wall, fromX, fromZ));
            if (fromSign !== 0 && fromSign !== wall.outwardSide) continue;
            blocking.push(wall);
            continue;
        }
        if (distanceToWall(wall, fromX, fromZ) < radius - EMBEDDED_SLACK_M) continue;
        blocking.push(wall);
    }
    return blocking;
}

function sideOf(wall, x, z) {
    return wall.ex * (z - wall.az) - wall.ez * (x - wall.ax);
}

function resolvePoint(x, z, fromX, fromZ, walls, radius) {
    let outX = x;
    let outZ = z;
    for (let pass = 0; pass < 2; pass++) {
        let moved = false;
        for (const wall of walls) {
            const sideFrom = sideOf(wall, fromX, fromZ);
            const fromSign = Math.sign(sideFrom);
            const tl = ((outX - wall.ax) * wall.ex + (outZ - wall.az) * wall.ez) / wall.lengthSq;
            const t = Math.max(0, Math.min(1, tl));
            const qx = wall.ax + t * wall.ex;
            const qz = wall.az + t * wall.ez;
            const dx = outX - qx;
            const dz = outZ - qz;
            const distance = Math.hypot(dx, dz);
            const sideNow = Math.sign(sideOf(wall, outX, outZ));
            const crossed = fromSign !== 0 && sideNow !== 0 && sideNow !== fromSign && tl > 0 && tl < 1;
            if (!crossed && distance >= radius) continue;
            const invLength = 1 / Math.sqrt(wall.lengthSq);
            // Perpendicular on the positive side of the edge, flipped to the
            // side the walker came from.
            const keepSign = fromSign !== 0 ? fromSign : (sideNow !== 0 ? sideNow : 1);
            const nx = -wall.ez * invLength * keepSign;
            const nz = wall.ex * invLength * keepSign;
            if (crossed || (tl > 0 && tl < 1)) {
                // Slide: keep the position along the wall, sit `radius` off it.
                const lx = wall.ax + tl * wall.ex;
                const lz = wall.az + tl * wall.ez;
                outX = lx + nx * radius;
                outZ = lz + nz * radius;
            } else if (distance > 1e-6) {
                // Rounding a corner: circle against the endpoint.
                outX = qx + (dx / distance) * radius;
                outZ = qz + (dz / distance) * radius;
            } else {
                outX = qx + nx * radius;
                outZ = qz + nz * radius;
            }
            moved = true;
        }
        if (!moved) break;
    }
    return { x: outX, z: outZ };
}

// Walks the move in short substeps so a stride cannot tunnel through a thin
// facade, depenetrating at each one. `insidePassage(x, z)` names the points
// where a shader-cut archway or entrance lets the walker through the block.
export function resolveWalkAgainstBuildingWalls(fromX, fromZ, toX, toZ, feetY, footprints, {
    radiusM = WALK_WALL_BODY_RADIUS_M,
    insidePassage = null,
    groundY = null,
    stepUpM = STEP_UP_M,
} = {}) {
    const walls = walkerWallsFromFootprints(footprints, feetY, { groundY, stepUpM });
    if (walls.length === 0) return { x: toX, z: toZ, blocked: false };
    const dx = toX - fromX;
    const dz = toZ - fromZ;
    const distance = Math.hypot(dx, dz);
    if (distance < 1e-6) return { x: toX, z: toZ, blocked: false };
    const substeps = Math.max(1, Math.ceil(distance / MAX_SUBSTEP_M));
    const stepX = dx / substeps;
    const stepZ = dz / substeps;
    let x = fromX;
    let z = fromZ;
    let blocked = false;
    for (let i = 0; i < substeps; i++) {
        const targetX = x + stepX;
        const targetZ = z + stepZ;
        if (typeof insidePassage === 'function' && insidePassage(targetX, targetZ)) {
            x = targetX;
            z = targetZ;
            continue;
        }
        const resolved = resolvePoint(targetX, targetZ, x, z, wallsBlockingFrom(walls, x, z, radiusM), radiusM);
        if (Math.hypot(resolved.x - targetX, resolved.z - targetZ) > 1e-6) blocked = true;
        x = resolved.x;
        z = resolved.z;
    }
    return { x, z, blocked };
}
