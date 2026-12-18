// The inside of an entered building drawn from its floor plans: rooms, walls
// with their doors and windows, stairs between the storeys, railings and the
// slabs. Each plan is the provider's floor plan (core/building-interior-request.js),
// whose 3D parts are prisms in the plan's own metres; its four registration
// corners place it on the map.
//
// Per storey, four products:
//   • `render` — walls, slabs, stairs, frames and railings, one vertex-coloured
//     soup (slab tops in the floor colour, undersides in the ceiling colour);
//   • `glass` — the window panes, drawn see-through on their own;
//   • `collision` — a triangle soup for core/landmark-walk-surfaces.js: slab
//     and step tops carry the walker, walls and panes stop them, railings stand
//     a body's height so nobody steps over one into a stairwell, and the door
//     leaves are left out, because the doors open by themselves (a leaf with
//     no hinge, such as a lift's sliding door, stays shut and solid), and so
//     is the glass of a glazed door, a balcony's;
//   • `doors` — each door leaf, about its hinge, with the turn that opens it.
// Pure: no THREE, so the geometry is unit-tested without a renderer.

import earcut from 'earcut';
import { distanceToRing, insideRing } from './plan-ring.js';
import { linearFromSrgb } from './srgb.js';
import { landmarkSupportY } from './landmark-walk-surfaces.js';

export { distanceToRing };

// Picked on screen (sRGB), stored linear. Pale walls against a darker oak
// floor, dark frames and wooden doors, so rooms, doorways and floors read
// apart from each other and from the outside.
export const INTERIOR_COLORS = Object.freeze(Object.fromEntries(Object.entries({
    wall: [0.84, 0.81, 0.75],
    floor: [0.52, 0.37, 0.24],
    ceiling: [0.95, 0.94, 0.92],
    stair: [0.56, 0.54, 0.5],
    frame: [0.27, 0.24, 0.21],
    door: [0.47, 0.31, 0.18],
    railing: [0.18, 0.18, 0.2],
    lift: [0.66, 0.67, 0.69],
    liftFloor: [0.24, 0.24, 0.26],
    other: [0.6, 0.6, 0.6],
}).map(([kind, rgb]) => [kind, Object.freeze(linearFromSrgb(rgb))])));
// Kinds of 3D part the plans carry, and what each is in the world.
const RENDERED = new Set(['wall', 'slab', 'stair', 'frame', 'railing']);
const SOLID = new Set(['wall', 'slab', 'stair', 'glass']);
// A railing stops a body as a wall this tall would.
const RAILING_COLLISION_M = 2;
// The roof over the top storey drawn, as thick as a plan's slab.
const TOP_SLAB_M = 0.2;
// A door opening lies this close to the plan's outline to be a way in from outside.
const STREET_DOOR_SNAP_M = 0.45;
// A pane belongs to a glazed door when its middle lies this close to the door's line.
const GLAZED_DOOR_PANE_M = 0.2;
// A door leaf belongs to the opening whose middle is this close to its own.
const LEAF_MATCH_M = 1.2;
// Where the walker appears: this far in from the door they came in by.
const SPAWN_INSIDE_M = 0.9;

function finite(value) {
    return typeof value === 'number' && Number.isFinite(value);
}

// The plan's metres → scene XZ through its registration corners, the plan
// points [0,0], [W,0], [W,H], [0,H] on the map (blended, so a corner set that
// is not quite a parallelogram still lands every corner where it says).
// toScene(lon, lat) → { x, z }.
export function planFrame(plan, toScene) {
    const corners = plan?.registration?.corners;
    const W = plan?.widthM, H = plan?.depthM;
    if (!Array.isArray(corners) || corners.length !== 4 || !(W > 0) || !(H > 0)) return null;
    const scene = corners.map(([lon, lat]) => toScene(lon, lat));
    if (!scene.every(point => finite(point?.x) && finite(point?.z))) return null;
    const [c0, c1, c2, c3] = scene;
    return {
        at(x, y) {
            const u = x / W, v = y / H;
            return [
                (1 - u) * (1 - v) * c0.x + u * (1 - v) * c1.x + u * v * c2.x + (1 - u) * v * c3.x,
                (1 - u) * (1 - v) * c0.z + u * (1 - v) * c1.z + u * v * c2.z + (1 - u) * v * c3.z,
            ];
        },
    };
}

function sceneRings(rings, frame) {
    const out = [];
    for (const ring of rings || []) {
        const points = [];
        for (const point of ring || []) {
            if (!Array.isArray(point) || !finite(point[0]) || !finite(point[1])) continue;
            const [x, z] = frame.at(point[0], point[1]);
            const last = points[points.length - 1];
            if (last && Math.hypot(last[0] - x, last[1] - z) < 1e-4) continue;
            points.push([x, z]);
        }
        if (points.length > 2 && Math.hypot(points[0][0] - points.at(-1)[0], points[0][1] - points.at(-1)[1]) < 1e-4) points.pop();
        if (points.length >= 3) out.push(points);
    }
    return out;
}

function faceNormal(a, b, c) {
    const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2];
    const vx = c[0] - a[0], vy = c[1] - a[1], vz = c[2] - a[2];
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const length = Math.hypot(nx, ny, nz) || 1;
    return [nx / length, ny / length, nz / length];
}

function pushTriangle(out, a, b, c, color) {
    out.positions.push(...a, ...b, ...c);
    if (!out.normals) return;
    const normal = faceNormal(a, b, c);
    for (let i = 0; i < 3; i++) {
        out.normals.push(...normal);
        out.colors?.push(...color);
    }
}

// A horizontal face over rings (outer first, then holes), wound to face up or down.
function pushCap(out, rings, y, up, color) {
    const flat = [], holes = [];
    rings.forEach((ring, r) => {
        if (r > 0) holes.push(flat.length / 2);
        for (const [x, z] of ring) flat.push(x, z);
    });
    const triangles = earcut(flat, holes, 2);
    const point = i => [flat[i * 2], y, flat[i * 2 + 1]];
    for (let t = 0; t < triangles.length; t += 3) {
        const a = point(triangles[t]);
        let b = point(triangles[t + 1]), c = point(triangles[t + 2]);
        // Seen from above with x right and z down, a face whose normal points
        // up runs clockwise in (x, z).
        const ny = (c[0] - a[0]) * (b[2] - a[2]) - (b[0] - a[0]) * (c[2] - a[2]);
        if ((ny > 0) !== up) [b, c] = [c, b];
        pushTriangle(out, a, b, c, color);
    }
}

// A prism: rings (scene XZ) from y0 up to y1, sides and both caps.
function pushPrism(out, rings, y0, y1, { side, top, bottom }) {
    if (!(y1 - y0 > 1e-4) || !rings.length) return;
    for (const ring of rings) {
        for (let i = 0; i < ring.length; i++) {
            const [ax, az] = ring[i];
            const [bx, bz] = ring[(i + 1) % ring.length];
            pushTriangle(out, [ax, y0, az], [bx, y0, bz], [bx, y1, bz], side);
            pushTriangle(out, [ax, y0, az], [bx, y1, bz], [ax, y1, az], side);
        }
    }
    pushCap(out, rings, y1, true, top);
    pushCap(out, rings, y0, false, bottom);
}

// One prism (rings in scene XZ, or in any frame) as a typed soup in a
// palette colour: the lift's cabin and its door leaves.
export function prismSoup(rings, y0, y1, colorKind) {
    const out = soup();
    pushPrism(out, rings, y0, y1, partColors(colorKind));
    return typed(out);
}

function soup(withColors = true) {
    return withColors ? { positions: [], normals: [], colors: [] } : { positions: [], normals: [] };
}

function typed(out) {
    return {
        positions: Float32Array.from(out.positions),
        normals: Float32Array.from(out.normals),
        ...(out.colors ? { colors: Float32Array.from(out.colors) } : {}),
    };
}

function partColors(kind) {
    if (kind === 'slab') return { side: INTERIOR_COLORS.wall, top: INTERIOR_COLORS.floor, bottom: INTERIOR_COLORS.ceiling };
    const color = INTERIOR_COLORS[kind] || INTERIOR_COLORS.other;
    return { side: color, top: color, bottom: color };
}

// Angle of a scene XZ direction as a THREE rotation about Y counts it: a turn
// by θ carries direction angle φ to φ + θ.
function yawOf(dx, dz) {
    return Math.atan2(-dz, dx);
}

function wrapAngle(angle) {
    let a = angle;
    while (a > Math.PI) a -= 2 * Math.PI;
    while (a <= -Math.PI) a += 2 * Math.PI;
    return a;
}

function ringCentre(ring) {
    let x = 0, z = 0;
    for (const [px, pz] of ring) { x += px; z += pz; }
    return [x / ring.length, z / ring.length];
}

// The door openings of a plan that swing on a hinge, in scene XZ.
function hingedDoors(plan, frame) {
    const doors = [];
    for (const opening of plan.openings || []) {
        if (opening?.kind !== 'door' || !Array.isArray(opening.hinge) || !Array.isArray(opening.openTip)) continue;
        if (![opening.a, opening.b].every(p => Array.isArray(p) && finite(p[0]) && finite(p[1]))) continue;
        const a = frame.at(...opening.a), b = frame.at(...opening.b);
        doors.push({
            middle: [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2],
            hinge: frame.at(...opening.hinge),
            openTip: frame.at(...opening.openTip),
            taken: false,
        });
    }
    return doors;
}

// The glazed doors of a plan (a balcony's), as scene XZ segments.
function glazedDoorLines(plan, frame) {
    const lines = [];
    for (const opening of plan.openings || []) {
        if (opening?.kind !== 'glazedDoor') continue;
        if (![opening.a, opening.b].every(p => Array.isArray(p) && finite(p[0]) && finite(p[1]))) continue;
        lines.push([frame.at(...opening.a), frame.at(...opening.b)]);
    }
    return lines;
}

function onGlazedDoor(lines, [x, z]) {
    return lines.some(([a, b]) => distanceToRing([a, b], x, z) <= GLAZED_DOOR_PANE_M);
}

// One door leaf: its prism around its hinge (positions relative to the hinge,
// so turning the leaf is a rotation about Y), the yaw that opens it, and where
// it stands.
function doorLeaf(rings, y0, y1, doors) {
    const [cx, cz] = ringCentre(rings[0]);
    let match = null, best = LEAF_MATCH_M;
    for (const door of doors) {
        if (door.taken) continue;
        const distance = Math.hypot(door.middle[0] - cx, door.middle[1] - cz);
        if (distance < best) { best = distance; match = door; }
    }
    if (!match) return null;
    match.taken = true;
    const [hx, hz] = match.hinge;
    // The leaf's closed direction: from the hinge to its farthest corner.
    let far = rings[0][0], farDistance = -1;
    for (const point of rings[0]) {
        const distance = Math.hypot(point[0] - hx, point[1] - hz);
        if (distance > farDistance) { farDistance = distance; far = point; }
    }
    const openYaw = wrapAngle(yawOf(match.openTip[0] - hx, match.openTip[1] - hz) - yawOf(far[0] - hx, far[1] - hz));
    const local = rings.map(ring => ring.map(([x, z]) => [x - hx, z - hz]));
    const out = soup();
    const color = INTERIOR_COLORS.door;
    pushPrism(out, local, y0, y1, { side: color, top: color, bottom: color });
    return { hinge: [hx, hz], y: y0, openYaw, ...typed(out) };
}

// One storey of the interior. floorY: the scene Y of this storey's floor;
// heightM: floor to floor; top: whether it is the highest storey drawn (it
// gets a roof slab, as no storey above lays its floor there).
// liftLeaf(rings): whether a leaf without a hinge is a lift's, drawn by the
// lift as it slides (it still stops the walker here).
export function buildPlanStorey({ plan, frame, floorY, heightM, top = false, liftLeaf = () => false }) {
    const render = soup(), glass = soup(false), collision = { positions: [] };
    const doors = hingedDoors(plan, frame);
    const glazedDoors = glazedDoorLines(plan, frame);
    const leaves = [];
    for (const part of plan.parts3d || []) {
        if (!finite(part?.baseM) || !finite(part?.heightM) || !(part.heightM > 0)) continue;
        const rings = sceneRings(part.rings, frame);
        if (!rings.length) continue;
        const y0 = floorY + part.baseM, y1 = y0 + part.heightM;
        const kind = part.kind;
        if (kind === 'door') {
            const leaf = doorLeaf(rings, y0, y1, doors);
            if (leaf) {
                leaves.push(leaf);
                continue;
            }
            // A leaf without a hinge (a lift's sliding door) stays shut for
            // the walker: the lift carries them through it.
            if (!liftLeaf(rings)) pushPrism(render, rings, y0, y1, partColors('door'));
            pushPrism(collision, rings, y0, y1, {});
            continue;
        }
        if (kind === 'glass') {
            pushPrism(glass, rings, y0, y1, { side: null, top: null, bottom: null });
            // A glazed door opens by itself, as a hinged one does.
            if (!onGlazedDoor(glazedDoors, ringCentre(rings[0]))) pushPrism(collision, rings, y0, y1, {});
            continue;
        }
        if (RENDERED.has(kind)) pushPrism(render, rings, y0, y1, partColors(kind));
        if (SOLID.has(kind)) pushPrism(collision, rings, y0, y1, {});
        else if (kind === 'railing') pushPrism(collision, rings, floorY, floorY + RAILING_COLLISION_M, {});
    }
    const outline = sceneRings([plan.outline], frame)[0] || null;
    if (top && outline) {
        const roof = [outline];
        pushPrism(render, roof, floorY + heightM - TOP_SLAB_M, floorY + heightM, partColors('slab'));
        pushPrism(collision, roof, floorY + heightM - TOP_SLAB_M, floorY + heightM, {});
    }
    return {
        render: typed(render),
        glass: typed(glass),
        collision: Float32Array.from(collision.positions),
        doors: leaves,
        outline,
        // The storey's balconies and terraces, outside the outline: a walker
        // on one is still in the building.
        balconies: sceneRings(plan.balconies, frame),
    };
}

// What carries a walker at x, z inside a building drawn from plans: the
// highest of its storeys' floors (walk indexes) at or below maxY, never the
// terrain under them. undefined outside the outline and its balconies (the
// world's ground applies there); null over a void such as a stairwell.
export function planSupportY(footprint, walkIndexes, x, z, maxY) {
    if (walkerLeftPlan(footprint, x, z, 0)) return undefined;
    let best = null;
    for (const index of walkIndexes) {
        const y = landmarkSupportY(index, x, z, maxY);
        if (y !== null && (best === null || y > best)) best = y;
    }
    return best;
}

// The plan's outline in scene XZ, or null.
export function planOutlineInScene(plan, frame) {
    return sceneRings([plan?.outline], frame)[0] || null;
}

// The outline as flat triangles at y (scene positions): the ground storey's
// footprint, where the terrain is cut away while the walker is inside.
export function outlineCutoutPositions(ring, y) {
    if (!Array.isArray(ring) || ring.length < 3 || !finite(y)) return new Float32Array(0);
    const indices = earcut(ring.flat());
    const positions = new Float32Array(indices.length * 3);
    indices.forEach((index, i) => positions.set([ring[index][0], y, ring[index][1]], i * 3));
    return positions;
}

export function pointInsideOutline(ring, x, z) {
    return Array.isArray(ring) && ring.length >= 3 && insideRing(ring, x, z);
}

// Whether a walker at x, z has left: farther than leaveM from the outline and
// from every balcony (a balcony deeper than leaveM keeps its railing).
export function walkerLeftPlan({ outline, balconies = [] }, x, z, leaveM) {
    for (const ring of [outline, ...balconies]) {
        if (!Array.isArray(ring) || ring.length < 3) continue;
        if (insideRing(ring, x, z) || distanceToRing(ring, x, z) <= leaveM) return false;
    }
    return true;
}

// The plan's door to the outside nearest the walker: a door or a glazed door
// in the outline (a street door, or a balcony's), with the direction into the
// building. null when the plan has none. near: { x, z } in scene metres.
export function planOutsideDoor(plan, frame, near) {
    const outline = sceneRings([plan.outline], frame)[0];
    if (!outline) return null;
    let best = null;
    for (const opening of plan.openings || []) {
        if (opening?.kind !== 'door' && opening?.kind !== 'glazedDoor') continue;
        if (![opening.a, opening.b].every(p => Array.isArray(p) && finite(p[0]) && finite(p[1]))) continue;
        const a = frame.at(...opening.a), b = frame.at(...opening.b);
        const x = (a[0] + b[0]) / 2, z = (a[1] + b[1]) / 2;
        if (distanceToRing(outline, x, z) > STREET_DOOR_SNAP_M) continue;
        const length = Math.hypot(b[0] - a[0], b[1] - a[1]);
        if (!(length > 0.3)) continue;
        let nx = -(b[1] - a[1]) / length, nz = (b[0] - a[0]) / length;
        if (!insideRing(outline, x + nx * 0.6, z + nz * 0.6)) { nx = -nx; nz = -nz; }
        if (!insideRing(outline, x + nx * 0.6, z + nz * 0.6)) continue;
        const distance = near && finite(near.x) && finite(near.z) ? Math.hypot(near.x - x, near.z - z) : 0;
        if (!best || distance < best.distance) best = { x, z, inwardX: nx, inwardZ: nz, widthM: length, distance };
    }
    return best;
}

// Where the walker appears in a building entered by its plans: just inside
// the door they came in by, facing in (heading 0 looks along -z).
export function planSpawn(door, floorY) {
    return {
        x: door.x + door.inwardX * SPAWN_INSIDE_M,
        z: door.z + door.inwardZ * SPAWN_INSIDE_M,
        y: floorY,
        yaw: Math.atan2(door.inwardX, -door.inwardZ),
    };
}

// The scene Y of each storey's floor: the door's storey at entryFloorY, the
// others above and below it by the plans' own elevations.
export function storeyFloorYs(storeys, entry, entryFloorY) {
    const base = storeys[entry].elevationM;
    return storeys.map(storey => entryFloorY + storey.elevationM - base);
}

// How far a door leaf is open (0 shut, 1 open) after dtS seconds: open while
// someone stands within reach on its storey, shut otherwise.
export const DOOR_REACH_M = 1.6;
const DOOR_SWING_PER_S = 2.2;
export function nextDoorOpening(opening, { distanceM, sameStorey, dtS }) {
    const target = sameStorey && distanceM <= DOOR_REACH_M ? 1 : 0;
    const step = DOOR_SWING_PER_S * Math.max(0, Math.min(0.1, dtS || 0));
    return opening < target ? Math.min(target, opening + step) : Math.max(target, opening - step);
}
