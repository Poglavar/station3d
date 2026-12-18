// The empty interior of an entered building that has no floor plan: a floor
// and a ceiling per storey, the outer walls with holes where the outside paints
// its windows, and the door the player came in by. No stairs and no rooms.
//
// Two separate products, because what is seen and what stops a body differ:
//   • `render` — what the player sees: wall faces with the painted openings cut
//     out, floor tops and ceiling undersides, one vertex-coloured soup;
//   • `collision` — what the walker stands on and runs into, as a triangle soup
//     for core/landmark-walk-surfaces.js: the storey floors, and every wall
//     whole from below the floor to the head, except the door. A window is a
//     hole to look through, never a way out.
// Pure: no THREE, so the geometry is unit-tested without a renderer.

import earcut from 'earcut';
import { facadeOpeningsInMetres, facadeStoreyLevelsM, floorsForHeight } from './facade-opening-layout.js';
import { linearFromSrgb } from './srgb.js';

// Collision walls reach this far below the ground-storey floor, so a walker
// stepping down onto it still meets them.
const COLLISION_WALL_FOOT_M = 0.6;
// The underside of each slab, under the floor above.
export const SHELL_SLAB_M = 0.3;
// The visible walls stand this far inside the outline: a neighbour's party wall
// on the same line would otherwise draw through them.
export const SHELL_WALL_INSET_M = 0.12;
// A painted opening must lie this close to an outline edge, and this nearly
// parallel to it, to be cut into that edge.
const OPENING_SNAP_M = 0.75;
const OPENING_PARALLEL = 0.97;
// Openings narrower or lower than this are not worth a hole.
const MIN_OPENING_M = 0.2;
// A storey lower than this above the ground floor is not a storey to stand in.
const MIN_STOREY_M = 2.2;
// The ground floor sits this far above the highest ground inside the outline.
const FLOOR_CLEARANCE_M = 0.05;
// Ground samples across the outline when finding its highest ground.
const GROUND_SAMPLES_PER_SIDE = 10;

// Picked on screen (sRGB), stored linear, as the plans' INTERIOR_COLORS.
export const SHELL_COLORS = Object.freeze({
    wall: Object.freeze(linearFromSrgb([0.84, 0.81, 0.75])),
    floor: Object.freeze(linearFromSrgb([0.52, 0.37, 0.24])),
    ceiling: Object.freeze(linearFromSrgb([0.95, 0.94, 0.92])),
});

function finite(value) {
    return typeof value === 'number' && Number.isFinite(value);
}

function cleanRing(ring) {
    const points = [];
    for (const point of ring || []) {
        const x = Array.isArray(point) ? point[0] : point?.x;
        const z = Array.isArray(point) ? point[1] : point?.z;
        if (!finite(x) || !finite(z)) continue;
        const last = points[points.length - 1];
        if (last && Math.hypot(last[0] - x, last[1] - z) < 1e-3) continue;
        points.push([x, z]);
    }
    if (points.length > 1) {
        const [fx, fz] = points[0];
        const [lx, lz] = points[points.length - 1];
        if (Math.hypot(fx - lx, fz - lz) < 1e-3) points.pop();
    }
    return points.length >= 3 ? points : null;
}

function signedArea(ring) {
    let twice = 0;
    for (let i = 0; i < ring.length; i++) {
        const [ax, az] = ring[i];
        const [bx, bz] = ring[(i + 1) % ring.length];
        twice += ax * bz - bx * az;
    }
    return twice / 2;
}

// Every outline edge, outer ring and courtyards alike, each with the unit
// vector (ix, iz) pointing into the building.
function edgesOf(rings) {
    const edges = [];
    rings.forEach((ring, r) => {
        // The interior lies left of an edge of a ring with positive signed
        // area; a courtyard's interior is the building around it.
        const sign = (signedArea(ring) > 0 ? 1 : -1) * (r === 0 ? 1 : -1);
        for (let i = 0; i < ring.length; i++) {
            const [ax, az] = ring[i];
            const [bx, bz] = ring[(i + 1) % ring.length];
            const length = Math.hypot(bx - ax, bz - az);
            if (length < 0.05) continue;
            const tx = (bx - ax) / length, tz = (bz - az) / length;
            edges.push({ ax, az, bx, bz, length, tx, tz, ix: -tz * sign, iz: tx * sign, openings: [] });
        }
    });
    return edges;
}

// Projects one painted wall's openings onto the outline edges it lies along.
// A wall is { ax, az, bx, bz, openings: [{ u0, u1, y0, y1, kind }] } with u in
// metres from a towards b and y in scene metres.
function assignOpenings(edges, walls) {
    for (const wall of walls || []) {
        if (![wall?.ax, wall?.az, wall?.bx, wall?.bz].every(finite)) continue;
        const length = Math.hypot(wall.bx - wall.ax, wall.bz - wall.az);
        if (length < 0.05) continue;
        const tx = (wall.bx - wall.ax) / length;
        const tz = (wall.bz - wall.az) / length;
        for (const edge of edges) {
            if (Math.abs(edge.tx * tx + edge.tz * tz) < OPENING_PARALLEL) continue;
            for (const opening of wall.openings || []) {
                if (![opening?.u0, opening?.u1, opening?.y0, opening?.y1].every(finite)) continue;
                const s = [opening.u0, opening.u1].map(u => {
                    const x = wall.ax + tx * u;
                    const z = wall.az + tz * u;
                    return {
                        along: (x - edge.ax) * edge.tx + (z - edge.az) * edge.tz,
                        off: Math.abs((x - edge.ax) * -edge.tz + (z - edge.az) * edge.tx),
                    };
                });
                if (s.some(point => point.off > OPENING_SNAP_M)) continue;
                const s0 = Math.max(0, Math.min(s[0].along, s[1].along));
                const s1 = Math.min(edge.length, Math.max(s[0].along, s[1].along));
                if (s1 - s0 < MIN_OPENING_M) continue;
                edge.openings.push({ s0, s1, y0: opening.y0, y1: opening.y1, kind: opening.kind || 'window' });
            }
        }
    }
}

// The edge the door stands in: the nearest one to the door's wall point.
function doorEdge(edges, door) {
    if (!door || ![door.x, door.z].every(finite)) return null;
    let best = null;
    for (const edge of edges) {
        const t = Math.max(0, Math.min(edge.length, (door.x - edge.ax) * edge.tx + (door.z - edge.az) * edge.tz));
        const distance = Math.hypot(door.x - (edge.ax + edge.tx * t), door.z - (edge.az + edge.tz * t));
        if (!best || distance < best.distance) best = { edge, along: t, distance };
    }
    return best && best.distance <= OPENING_SNAP_M * 2 ? best : null;
}

function pushTriangle(out, a, b, c, normal, color) {
    out.positions.push(...a, ...b, ...c);
    for (let i = 0; i < 3; i++) {
        out.normals.push(...normal);
        out.colors.push(...color);
    }
}

// A wall rectangle (along the edge 0..length, y0..y1) minus its openings, as
// the cells of the grid their edges draw.
function pushWallWithHoles(out, edge, y0, y1, holes, inset = 0) {
    const us = new Set([0, edge.length]);
    const ys = new Set([y0, y1]);
    for (const hole of holes) {
        us.add(hole.s0); us.add(hole.s1);
        ys.add(hole.y0); ys.add(hole.y1);
    }
    const uList = [...us].filter(u => u >= 0 && u <= edge.length).sort((a, b) => a - b);
    const yList = [...ys].filter(y => y >= y0 && y <= y1).sort((a, b) => a - b);
    const normal = [edge.ix, 0, edge.iz];
    const at = (u, y) => [edge.ax + edge.tx * u + edge.ix * inset, y, edge.az + edge.tz * u + edge.iz * inset];
    for (let i = 0; i + 1 < uList.length; i++) {
        const u0 = uList[i], u1 = uList[i + 1];
        if (u1 - u0 < 1e-4) continue;
        const um = (u0 + u1) / 2;
        for (let j = 0; j + 1 < yList.length; j++) {
            const ya = yList[j], yb = yList[j + 1];
            if (yb - ya < 1e-4) continue;
            const ym = (ya + yb) / 2;
            if (holes.some(hole => um > hole.s0 && um < hole.s1 && ym > hole.y0 && ym < hole.y1)) continue;
            const a = at(u0, ya), b = at(u1, ya), c = at(u1, yb), d = at(u0, yb);
            pushTriangle(out, a, b, c, normal, SHELL_COLORS.wall);
            pushTriangle(out, a, c, d, normal, SHELL_COLORS.wall);
        }
    }
}

// One horizontal face over the outline (with its courtyards cut out), facing
// up for a floor and down for a ceiling.
function pushSlabFace(target, rings, y, up, color) {
    const flat = [];
    const holes = [];
    for (let r = 0; r < rings.length; r++) {
        if (r > 0) holes.push(flat.length / 2);
        for (const [x, z] of rings[r]) flat.push(x, z);
    }
    const triangles = earcut(flat, holes, 2);
    const point = i => [flat[i * 2], y, flat[i * 2 + 1]];
    for (let t = 0; t < triangles.length; t += 3) {
        let a = point(triangles[t]), b = point(triangles[t + 1]), c = point(triangles[t + 2]);
        // Winding by the plan's signed area: a face whose cross product points
        // up is wound counter-clockwise seen from above (x right, z down).
        const ny = (c[0] - a[0]) * (b[2] - a[2]) - (b[0] - a[0]) * (c[2] - a[2]);
        if ((ny > 0) !== up) [b, c] = [c, b];
        if (target.normals) pushTriangle(target, a, b, c, [0, up ? 1 : -1, 0], color);
        else target.positions.push(...a, ...b, ...c);
    }
}

// rings: [outer, ...courtyards], each [[x, z], ...] in scene metres.
// levels: ascending scene Y of each storey's floor, then the head of the top
//   storey (so storeys = levels.length - 1). levels[0] is the ground floor.
// walls: the painted walls with their openings (see assignOpenings).
// door: { x, z, widthM, heightM } — the entrance the player uses, on a wall.
export function buildBuildingShell({ rings, levels, walls = [], door = null } = {}) {
    const clean = shellRings(rings, door);
    if (!clean) return null;
    const storeyLevels = (levels || []).filter(finite);
    for (let i = 1; i < storeyLevels.length; i++) {
        if (!(storeyLevels[i] > storeyLevels[i - 1])) return null;
    }
    if (storeyLevels.length < 2) return null;
    const floorY = storeyLevels[0];
    const topY = storeyLevels[storeyLevels.length - 1];
    const edges = edgesOf(clean);
    assignOpenings(edges, walls);
    const doorPlace = doorEdge(edges, door);
    const doorWidth = finite(door?.widthM) ? Math.max(0.9, door.widthM) : 1.2;
    const doorTop = floorY + (finite(door?.heightM) ? Math.max(2.1, door.heightM) : 2.4);
    let doorway = null;
    if (doorPlace) {
        const s0 = Math.max(0, doorPlace.along - doorWidth / 2);
        const s1 = Math.min(doorPlace.edge.length, doorPlace.along + doorWidth / 2);
        doorPlace.edge.openings = doorPlace.edge.openings.filter(hole => hole.s1 <= s0 || hole.s0 >= s1 || hole.y0 >= doorTop);
        doorPlace.edge.openings.push({ s0, s1, y0: floorY, y1: doorTop, kind: 'door' });
        const along = (s0 + s1) / 2;
        const x = doorPlace.edge.ax + doorPlace.edge.tx * along;
        const z = doorPlace.edge.az + doorPlace.edge.tz * along;
        doorway = {
            x, z, widthM: s1 - s0, heightM: doorTop - floorY, floorY,
            inwardX: doorPlace.edge.ix, inwardZ: doorPlace.edge.iz,
        };
    }

    const render = { positions: [], normals: [], colors: [] };
    for (const edge of edges) {
        const holes = edge.openings
            .map(hole => ({ ...hole, y0: Math.max(floorY, hole.y0), y1: Math.min(topY, hole.y1) }))
            .filter(hole => hole.y1 - hole.y0 >= MIN_OPENING_M);
        pushWallWithHoles(render, edge, floorY, topY, holes, SHELL_WALL_INSET_M);
    }
    for (let i = 0; i < storeyLevels.length; i++) {
        const y = storeyLevels[i];
        if (i < storeyLevels.length - 1) pushSlabFace(render, clean, y, true, SHELL_COLORS.floor);
        if (i > 0) pushSlabFace(render, clean, i === storeyLevels.length - 1 ? y : y - SHELL_SLAB_M, false, SHELL_COLORS.ceiling);
    }

    const collision = { positions: [] };
    for (let i = 0; i < storeyLevels.length - 1; i++) pushSlabFace(collision, clean, storeyLevels[i], true);
    const footY = floorY - COLLISION_WALL_FOOT_M;
    for (const edge of edges) {
        const gap = doorPlace?.edge === edge ? edge.openings.find(hole => hole.kind === 'door') : null;
        const scratch = { positions: [], normals: [], colors: [] };
        pushWallWithHoles(scratch, edge, footY, topY, gap ? [{ ...gap, y0: footY }] : []);
        collision.positions.push(...scratch.positions);
    }

    return {
        storeys: storeyLevels.length - 1,
        floorY,
        topY,
        doorway,
        render: {
            positions: Float32Array.from(render.positions),
            normals: Float32Array.from(render.normals),
            colors: Float32Array.from(render.colors),
        },
        collision: Float32Array.from(collision.positions),
        openings: edges.reduce((sum, edge) => sum + edge.openings.length, 0),
    };
}

function insideRing(ring, x, z) {
    let hit = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
        const [xi, zi] = ring[i];
        const [xj, zj] = ring[j];
        if ((zi > z) !== (zj > z) && x < ((xj - xi) * (z - zi)) / (zj - zi) + xi) hit = !hit;
    }
    return hit;
}

function distanceToRing(ring, x, z) {
    let best = Infinity;
    for (let i = 0; i < ring.length; i++) {
        const [ax, az] = ring[i];
        const [bx, bz] = ring[(i + 1) % ring.length];
        const length2 = (bx - ax) ** 2 + (bz - az) ** 2;
        const t = length2 > 0 ? Math.max(0, Math.min(1, ((x - ax) * (bx - ax) + (z - az) * (bz - az)) / length2)) : 0;
        best = Math.min(best, Math.hypot(x - (ax + (bx - ax) * t), z - (az + (bz - az) * t)));
    }
    return best;
}

// The rings of the one part the shell is built in: an outline of several
// separate parts keeps the part whose wall is nearest the door (else the
// largest), with the courtyards inside it. Outer ring first.
function shellRings(rings, door) {
    const clean = (rings || []).map(cleanRing).filter(Boolean)
        .sort((a, b) => Math.abs(signedArea(b)) - Math.abs(signedArea(a)));
    if (!clean.length) return null;
    const outers = clean.filter((ring, i) => !clean.slice(0, i).some(larger => insideRing(larger, ring[0][0], ring[0][1])));
    let outer = outers[0];
    if (door && finite(door.x) && finite(door.z)) {
        outer = outers.reduce((best, ring) => (
            distanceToRing(ring, door.x, door.z) < distanceToRing(best, door.x, door.z) ? ring : best
        ), outer);
    }
    const courtyards = clean.filter(ring => ring !== outer && !outers.includes(ring)
        && insideRing(outer, ring[0][0], ring[0][1]));
    return [outer, ...courtyards];
}

// Whether a plan point lies inside the shell's part (not in a courtyard).
export function pointInsideShell(rings, x, z, door = null) {
    const clean = shellRings(rings, door);
    if (!clean) return false;
    return insideRing(clean[0], x, z) && !clean.slice(1).some(ring => insideRing(ring, x, z));
}

// How far a plan point is from the shell's walls.
export function distanceToShellWalls(rings, x, z, door = null) {
    const clean = shellRings(rings, door);
    if (!clean) return Infinity;
    return Math.min(...clean.map(ring => distanceToRing(ring, x, z)));
}

// What the shell is built from, out of what the engine draws for a building
// (world/buildings.js getBuildingShellSource):
//   • walls: each painted wall surface, as its two plan ends and the openings
//     the painter puts on it (scene Y). Painted entrances other than the door
//     stay wall: only the door is a way in.
//   • levels: the storey lines of the widest painted wall, the grid the
//     outside shows, stretched to its head; without paint, the same grid over
//     the building's height.
//   • the ground floor: above the highest ground inside the outline, so no
//     terrain shows through it on a slope, and never below the door.
// terrainYAt(x, z) gives the ground's scene Y or null where it is not known.
export function planBuildingShell(source, { terrainYAt = null } = {}) {
    if (!source || !finite(source.baseY) || !Array.isArray(source.rings)) return null;
    const baseY = source.baseY;
    const entrance = source.entrance;
    const door = entrance && finite(entrance.wallX) && finite(entrance.wallZ)
        ? { x: entrance.wallX, z: entrance.wallZ, widthM: entrance.doorWidthM, heightM: entrance.doorHeightM }
        : null;
    const rings = shellRings(source.rings, door);
    if (!rings) return null;

    const walls = [];
    let widest = null;
    for (const wall of source.walls || []) {
        const surface = wall?.surface;
        if (!surface || ![surface.nx, surface.nz, surface.d, surface.minU, surface.maxU].every(finite)) continue;
        if (!(wall.headM > 0) || !(wall.floors >= 1) || !(wall.bays >= 1)) continue;
        const tx = surface.nz, tz = -surface.nx;
        const at = u => [surface.nx * surface.d + tx * u, surface.nz * surface.d + tz * u];
        const [ax, az] = at(surface.minU);
        const [bx, bz] = at(surface.maxU);
        const openings = facadeOpeningsInMetres({
            floors: wall.floors,
            bays: wall.bays,
            headM: wall.headM,
            minU: 0,
            maxU: surface.maxU - surface.minU,
            openingMask: wall.openingMask,
            storefronts: wall.storefronts,
            styleIdx: wall.styleIdx,
            glassTower: wall.glassTower,
        }).filter(opening => opening.kind !== 'entrance')
            .map(opening => ({ ...opening, y0: baseY + opening.y0, y1: baseY + opening.y1 }));
        walls.push({ ax, az, bx, bz, openings });
        const width = surface.maxU - surface.minU;
        if (!widest || width > widest.width) widest = { width, floors: wall.floors, headM: wall.headM };
    }
    let levelsM;
    if (widest) {
        levelsM = facadeStoreyLevelsM(widest.floors, widest.headM);
    } else if (finite(source.topY) && source.topY - baseY > MIN_STOREY_M) {
        const headM = source.topY - baseY;
        levelsM = facadeStoreyLevelsM(floorsForHeight(headM), headM);
    } else {
        return null;
    }

    let floorY = baseY;
    if (entrance && finite(entrance.y)) floorY = Math.max(floorY, entrance.y);
    if (typeof terrainYAt === 'function') {
        const xs = rings[0].map(point => point[0]);
        const zs = rings[0].map(point => point[1]);
        const minX = Math.min(...xs), maxX = Math.max(...xs);
        const minZ = Math.min(...zs), maxZ = Math.max(...zs);
        const samples = [...rings[0]];
        for (let i = 0; i <= GROUND_SAMPLES_PER_SIDE; i++) {
            for (let j = 0; j <= GROUND_SAMPLES_PER_SIDE; j++) {
                samples.push([
                    minX + ((maxX - minX) * i) / GROUND_SAMPLES_PER_SIDE,
                    minZ + ((maxZ - minZ) * j) / GROUND_SAMPLES_PER_SIDE,
                ]);
            }
        }
        for (const [x, z] of samples) {
            if (!insideRing(rings[0], x, z) && distanceToRing(rings[0], x, z) > 1e-6) continue;
            const y = terrainYAt(x, z);
            if (typeof y === 'number' && Number.isFinite(y)) floorY = Math.max(floorY, y + FLOOR_CLEARANCE_M);
        }
    }
    const headY = baseY + levelsM[levelsM.length - 1];
    const levels = [floorY];
    for (const m of levelsM.slice(1)) {
        const y = baseY + m;
        if (y - levels[levels.length - 1] >= MIN_STOREY_M) levels.push(y);
    }
    if (levels.length < 2) levels.push(Math.max(headY, floorY + MIN_STOREY_M + 0.4));
    else if (levels[levels.length - 1] < headY) levels[levels.length - 1] = headY;
    return { rings, levels, walls, door };
}
