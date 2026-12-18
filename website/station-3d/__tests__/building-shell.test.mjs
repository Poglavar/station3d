// The empty interior of an entered building (core/building-shell.js) and the
// facade grid it shares with the painter (core/facade-opening-layout.js):
// windows are holes to look through but not to walk through, the door is the
// way in and out, and the storey floors carry the walker.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
    SHELL_WALL_INSET_M,
    buildBuildingShell,
    distanceToShellWalls,
    planBuildingShell,
    pointInsideShell,
} from '../core/building-shell.js';
import {
    facadeOpeningsInMetres,
    facadeStoreyLevelsM,
    floorsForHeight,
    getFacadeOpeningLayout,
} from '../core/facade-opening-layout.js';
import { buildLandmarkWalkIndex, landmarkSupportY, landmarkWallFootprint } from '../core/landmark-walk-surfaces.js';
import { resolveWalkAgainstBuildingWalls } from '../core/walk-building-collision.js';

// A 12 x 8 m block, base at y = 100: south wall z = 0 carries a window,
// the west wall x = 0 the door.
const RING = [[0, 0], [12, 0], [12, 8], [0, 8]];
const LEVELS = [100, 104, 108];
const WINDOW = { u0: 5, u1: 6.5, y0: 100.9, y1: 102.9, kind: 'window' };
function shell(ring = RING) {
    return buildBuildingShell({
        rings: [ring],
        levels: LEVELS,
        walls: [{ ax: 0, az: 0, bx: 12, bz: 0, openings: [WINDOW] }],
        door: { x: 0, z: 4, widthM: 1.2, heightM: 2.4 },
    });
}

function wallTrianglesCovering(positions, x, y, z) {
    let hits = 0;
    for (let i = 0; i < positions.length; i += 9) {
        const xs = [positions[i], positions[i + 3], positions[i + 6]];
        const ys = [positions[i + 1], positions[i + 4], positions[i + 7]];
        const zs = [positions[i + 2], positions[i + 5], positions[i + 8]];
        if (Math.max(...ys) - Math.min(...ys) < 1e-6) continue; // a slab
        // The visible wall stands SHELL_WALL_INSET_M inside the outline.
        const near = (values, at) => values.every(v => Math.abs(Math.abs(v - at) - SHELL_WALL_INSET_M) < 1e-6);
        const onPlane = near(zs, z) || near(xs, x);
        if (!onPlane) continue;
        const along = near(zs, z) ? xs : zs;
        const target = near(zs, z) ? x : z;
        if (target > Math.min(...along) && target < Math.max(...along) && y > Math.min(...ys) && y < Math.max(...ys)) hits++;
    }
    return hits;
}

function walk(index, from, to, feetY) {
    const footprint = { objectId: 'shell', segments: [], landmarkWalk: index };
    const cut = landmarkWallFootprint(footprint, from[0], from[1], 12, { minY: feetY - 1, maxY: feetY + 3 });
    return resolveWalkAgainstBuildingWalls(from[0], from[1], to[0], to[1], feetY, cut ? [cut] : []);
}

test('a shell has a floor and a ceiling per storey and its walls up to the head', () => {
    const result = shell();
    assert.equal(result.storeys, 2);
    assert.equal(result.floorY, 100);
    assert.equal(result.topY, 108);
    const ys = new Set();
    for (let i = 1; i < result.render.positions.length; i += 3) ys.add(Math.round(result.render.positions[i] * 100) / 100);
    for (const y of [100, 104, 103.7, 108]) assert.ok(ys.has(y), `a face at ${y}`);
    assert.equal(result.render.positions.length, result.render.normals.length);
    assert.equal(result.render.positions.length, result.render.colors.length);
});

test('the painted window is a hole in the wall the player sees', () => {
    const result = shell();
    assert.equal(wallTrianglesCovering(result.render.positions, 5.75, 101.9, 0), 0, 'nothing covers the window');
    assert.ok(wallTrianglesCovering(result.render.positions, 3, 101.9, 0) > 0, 'the wall beside it is solid');
    assert.ok(wallTrianglesCovering(result.render.positions, 5.75, 100.5, 0) > 0, 'the wall under the sill is solid');
});

test('the walker cannot leave through a window, only through the door', () => {
    const result = shell();
    const index = buildLandmarkWalkIndex(result.collision);
    // At the window, standing on the floor: the collision wall is whole there.
    const atWindow = walk(index, [5.75, 1], [5.75, -2], 100);
    assert.ok(atWindow.z > 0, `held inside at the window, z = ${atWindow.z}`);
    // A walker standing on the window sill's height is still held.
    const high = walk(index, [5.75, 1], [5.75, -2], 101.2);
    assert.ok(high.z > 0, 'held at sill height too');
    // Through the door in the west wall.
    const out = walk(index, [1.5, 4], [-2, 4], 100);
    assert.ok(out.x < 0, `walked out of the door, x = ${out.x}`);
    const into = walk(index, [-2, 4], [1.5, 4], 100);
    assert.ok(into.x > 0, `walked in by the door, x = ${into.x}`);
    // And not through the same wall beside the door.
    const beside = walk(index, [1.5, 1.5], [-2, 1.5], 100);
    assert.ok(beside.x > 0, 'the wall beside the door holds');
});

test('the ground floor carries the walker and the upper floor stays out of reach without stairs', () => {
    const index = buildLandmarkWalkIndex(shell().collision);
    assert.equal(landmarkSupportY(index, 6, 4, 100 + 1.75), 100);
    assert.equal(landmarkSupportY(index, 6, 4, 104 + 1.75), 104, 'a walker who is up there stands on it');
    assert.equal(landmarkSupportY(index, 20, 4, 110), null, 'nothing outside the outline');
});

test('the doorway points into the building whichever way the outline is wound', () => {
    for (const ring of [RING, [...RING].reverse()]) {
        const { doorway } = shell(ring);
        assert.ok(doorway, 'a doorway');
        assert.equal(doorway.x, 0);
        assert.equal(doorway.z, 4);
        assert.ok(pointInsideShell([ring], doorway.x + doorway.inwardX * 0.8, doorway.z + doorway.inwardZ * 0.8));
        assert.ok(!pointInsideShell([ring], doorway.x - doorway.inwardX * 0.8, doorway.z - doorway.inwardZ * 0.8));
    }
});

test('a courtyard is neither floored nor walked into', () => {
    const courtyard = [[4, 3], [8, 3], [8, 5], [4, 5]];
    const result = buildBuildingShell({ rings: [RING, courtyard], levels: LEVELS, door: { x: 0, z: 4 } });
    const index = buildLandmarkWalkIndex(result.collision);
    assert.equal(landmarkSupportY(index, 6, 4, 101), null, 'no floor over the courtyard');
    assert.equal(landmarkSupportY(index, 2, 4, 101), 100);
    assert.ok(!pointInsideShell([RING, courtyard], 6, 4));
    assert.ok(pointInsideShell([RING, courtyard], 2, 4));
});

test('a shell refuses what it cannot build', () => {
    assert.equal(buildBuildingShell({ rings: [[[0, 0], [1, 0]]], levels: LEVELS }), null);
    assert.equal(buildBuildingShell({ rings: [RING], levels: [100] }), null);
    assert.equal(buildBuildingShell({ rings: [RING], levels: [100, 99] }), null);
});

test('the facade grid gives the same openings the painter lays out, in metres', () => {
    const floors = floorsForHeight(13.4);
    assert.equal(floors, 3);
    const bays = 3;
    const all = facadeOpeningsInMetres({ floors, bays, headM: 13.4, minU: 10, maxU: 23.8, storefronts: false });
    assert.equal(all.length, getFacadeOpeningLayout(floors, bays).openings.length);
    for (const opening of all) {
        assert.ok(opening.u0 >= 10 && opening.u1 <= 23.8 && opening.u0 < opening.u1);
        assert.ok(opening.y0 >= 0 && opening.y1 <= 13.4 && opening.y0 < opening.y1);
    }
    // The mask hides what the painter hides: here the whole top storey.
    const mask = '111000111';
    assert.equal(facadeOpeningsInMetres({ floors, bays, headM: 13.4, minU: 10, maxU: 23.8, openingMask: mask, storefronts: false }).length, 6);
    // Storey lines follow the painted bands, stretched to the head.
    assert.deepEqual(facadeStoreyLevelsM(3, 13.4).map(v => Math.round(v * 100) / 100), [0, 5, 9.2, 13.4]);
    assert.deepEqual(facadeStoreyLevelsM(3, 26.8).map(v => Math.round(v * 100) / 100), [0, 10, 18.4, 26.8]);
    // Upper windows sit inside their own storey band.
    const levels = facadeStoreyLevelsM(3, 13.4);
    const upper = all.filter(opening => opening.y0 > levels[1]);
    for (const opening of upper) {
        const band = levels.findIndex((level, i) => opening.y0 >= level && opening.y1 <= levels[i + 1]);
        assert.ok(band >= 1, `window ${opening.y0}-${opening.y1} inside one storey`);
    }
});

// A painted surface as world/facade-surfaces.js describes it: the plane
// nx·x + nz·z = d, with u = x·tx + z·tz along it, where (tx, tz) = (nz, -nx).
function southSurface() {
    // The wall z = 0, from x = 0 to x = 12: normal (0, 1) gives t = (1, 0).
    return { nx: 0, nz: 1, d: 0, minU: 0, maxU: 12 };
}

function source(overrides = {}) {
    return {
        objectId: '7',
        rings: [RING],
        baseY: 100,
        topY: 113.4,
        entrance: { wallX: 0, wallZ: 4, y: 100, doorWidthM: 1.25, doorHeightM: 2.6 },
        walls: [{ surface: southSurface(), floors: 3, bays: 3, headM: 13.4, storefronts: true, styleIdx: 2, openingMask: null }],
        ...overrides,
    };
}

test('the plan puts the painted wall along its outline edge and its storeys on the painted grid', () => {
    const plan = planBuildingShell(source());
    assert.deepEqual(plan.levels, [100, 105, 109.2, 113.4]);
    assert.equal(plan.walls.length, 1);
    const [wall] = plan.walls;
    assert.deepEqual([wall.ax, wall.az, wall.bx, wall.bz].map(v => Math.round(v * 1000) / 1000), [0, 0, 12, 0]);
    assert.ok(wall.openings.length > 0);
    assert.ok(wall.openings.every(opening => opening.kind !== 'entrance'), 'a painted entrance is not a way in');
    assert.ok(wall.openings.every(opening => opening.y0 >= 100 && opening.y1 <= 113.4), 'openings in scene Y');
    assert.deepEqual(plan.door, { x: 0, z: 4, widthM: 1.25, heightM: 2.6 });
    const shell = buildBuildingShell(plan);
    assert.equal(shell.storeys, 3);
    assert.ok(shell.openings > wall.openings.length - 1, 'the openings reach the shell');
});

test('without paint the storeys come from the building height', () => {
    const plan = planBuildingShell(source({ walls: [] }));
    assert.deepEqual(plan.levels, [100, 105, 109.2, 113.4]);
    assert.equal(planBuildingShell(source({ walls: [], topY: null })), null, 'no height, no shell');
});

test('the ground floor rises above sloping ground inside the outline and drops a storey it buries', () => {
    // Ground rising 0.5 m per metre eastwards: 6 m higher at the east wall.
    const plan = planBuildingShell(source(), { terrainYAt: (x) => 100 + x * 0.5 });
    assert.equal(Math.round(plan.levels[0] * 100) / 100, 106.05);
    assert.deepEqual(plan.levels.slice(1), [109.2, 113.4], 'the storey line at 105 is under the floor');
    // Unknown ground leaves the floor at the base.
    assert.equal(planBuildingShell(source(), { terrainYAt: () => null }).levels[0], 100);
});

test('of an outline in several parts the shell takes the part with the door', () => {
    const far = [[30, 0], [50, 0], [50, 20], [30, 20]];
    const plan = planBuildingShell(source({ rings: [far, RING] }));
    assert.deepEqual(plan.rings[0], RING);
    assert.ok(pointInsideShell(plan.rings, 6, 4, plan.door));
    assert.ok(!pointInsideShell(plan.rings, 40, 10, plan.door));
    assert.equal(Math.round(distanceToShellWalls(plan.rings, -1.5, 4) * 100) / 100, 1.5);
});

test('the visible walls stand inside the outline, in front of a neighbour on the same line', () => {
    const result = shell();
    const positions = result.render.positions;
    let southWall = 0;
    for (let i = 0; i < positions.length; i += 3) {
        assert.ok(positions[i] >= -1e-6 && positions[i] <= 12 + 1e-6 && positions[i + 2] >= -1e-6 && positions[i + 2] <= 8 + 1e-6,
            'nothing outside the outline');
        if (Math.abs(positions[i + 2] - SHELL_WALL_INSET_M) < 1e-6) southWall++;
    }
    assert.ok(southWall > 0, 'the south wall is drawn 12 cm in');
});
