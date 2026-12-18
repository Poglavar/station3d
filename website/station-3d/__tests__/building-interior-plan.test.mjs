// A building entered by its floor plans (core/building-interior-plan.js) and the
// provider contract that brings them (core/building-interior-request.js): the
// request is made only when a world offers plans, only a full answer is drawn,
// the storeys drawn are the planned run around the door's storey, and in a
// drawn storey the walls and panes stop the walker, the floor and the steps
// carry them, railings are not stepped over and the doors swing open.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
    buildingInteriorByIdUrl, buildingInteriorUrl, interiorRetryDelayMs, interiorStoreysFromAnswer,
} from '../core/building-interior-request.js';
import {
    DOOR_REACH_M,
    buildPlanStorey,
    nextDoorOpening,
    planFrame,
    planSpawn,
    planOutsideDoor,
    pointInsideOutline,
    storeyFloorYs,
} from '../core/building-interior-plan.js';
import { buildLandmarkWalkIndex, landmarkSupportY, landmarkWallFootprint } from '../core/landmark-walk-surfaces.js';
import { resolveWalkAgainstBuildingWalls } from '../core/walk-building-collision.js';

// A 10 x 8 m storey whose plan frame is the scene's own (the corners name
// scene x, z directly through an identity toScene). The street wall y = 0 has
// a 1 m door gap at x 4..5 with its leaf hinged at x = 4 swinging inwards; the
// back wall y = 8 has a window pane at x 3..5; a stair step stands at x 7..8,
// and a railing runs along y = 5 from x 1 to 3.
const toScene = (lon, lat) => ({ x: lon, z: lat });
const OUTLINE = [[0, 0], [10, 0], [10, 8], [0, 8]];
const box = (x0, y0, x1, y1) => [[[x0, y0], [x1, y0], [x1, y1], [x0, y1]]];
function storeyPlan(key = 'ground') {
    return {
        key,
        widthM: 10,
        depthM: 8,
        registration: { corners: [[0, 0], [10, 0], [10, 8], [0, 8]] },
        outline: OUTLINE,
        openings: [
            { kind: 'door', a: [4, 0.1], b: [5, 0.1], hinge: [4, 0.1], openTip: [4, 1.0] },
            { kind: 'window', a: [3, 7.9], b: [5, 7.9], sillM: 0.9, heightM: 1.4 },
        ],
        parts3d: [
            { kind: 'slab', baseM: -0.2, heightM: 0.2, rings: [OUTLINE] },
            { kind: 'wall', baseM: 0, heightM: 3, rings: box(0, 0, 4, 0.2) },
            { kind: 'wall', baseM: 0, heightM: 3, rings: box(5, 0, 10, 0.2) },
            { kind: 'wall', baseM: 2.05, heightM: 0.95, rings: box(4, 0, 5, 0.2) },
            { kind: 'door', baseM: 0.015, heightM: 1.98, rings: box(4, 0.08, 4.95, 0.12) },
            { kind: 'wall', baseM: 0, heightM: 0.9, rings: box(3, 7.8, 5, 8) },
            { kind: 'glass', baseM: 0.9, heightM: 1.4, rings: box(3, 7.88, 5, 7.92) },
            { kind: 'wall', baseM: 2.3, heightM: 0.7, rings: box(3, 7.8, 5, 8) },
            { kind: 'wall', baseM: 0, heightM: 3, rings: box(0, 7.8, 3, 8) },
            { kind: 'wall', baseM: 0, heightM: 3, rings: box(5, 7.8, 10, 8) },
            { kind: 'stair', baseM: 0, heightM: 0.18, rings: box(7, 3, 8, 4) },
            { kind: 'railing', baseM: 0.945, heightM: 0.055, rings: box(1, 5, 3, 5.05) },
            // A lift's sliding door in the wall x = 9.8 at y 2..3, which has no hinge.
            { kind: 'door', baseM: 0, heightM: 2.04, rings: box(9.8, 2, 9.84, 3) },
        ],
    };
}
const FLOOR_Y = 100;
const frame = planFrame(storeyPlan(), toScene);
const built = buildPlanStorey({ plan: storeyPlan(), frame, floorY: FLOOR_Y, heightM: 3, top: true });
const index = buildLandmarkWalkIndex(built.collision);

function walk(from, to, feetY = FLOOR_Y) {
    const footprint = { objectId: 'plan', segments: [], landmarkWalk: index };
    const cut = landmarkWallFootprint(footprint, from[0], from[1], 12, { minY: feetY - 1, maxY: feetY + 3 });
    return resolveWalkAgainstBuildingWalls(from[0], from[1], to[0], to[1], feetY, cut ? [cut] : []);
}

test('the plans are asked for only where the world offers them, with the door and its storey', () => {
    const provider = { apiBaseUrl: 'https://world.example/api/', worldProfile: { buildingInteriors: { endpoint: '/building-by-object/{objectId}/interior' } } };
    assert.equal(buildingInteriorUrl(provider, { objectId: 1234, lon: 1.25, lat: 51.5, floor: 0 }),
        'https://world.example/api/building-by-object/1234/interior?lon=1.2500000&lat=51.5000000&floor=0');
    assert.equal(buildingInteriorUrl({ apiBaseUrl: 'https://world.example/api', worldProfile: {} }, { objectId: 1, lon: 1, lat: 1 }), null);
    assert.equal(buildingInteriorUrl({ ...provider, worldProfile: { buildingInteriors: { endpoint: 'interior' } } }, { objectId: 1, lon: 1, lat: 1 }), null,
        'an endpoint must say where the building goes');
    assert.equal(buildingInteriorUrl(provider, { objectId: 1, lon: null, lat: 1 }), null);
    assert.ok(buildingInteriorUrl(provider, { objectId: 'a/b', lon: 1, lat: 1 }).includes('/a%2Fb/'));
});

test('only a full answer is drawn, the planned storeys around the door, a repeated floor taken from the plan it names', () => {
    const ground = storeyPlan('ground'), upper = storeyPlan('upper');
    const level = (key, elevationM, planKey) => ({ key, elevationM, heightM: 3, planKey, planSource: 'estimated' });
    assert.deepEqual(interiorStoreysFromAnswer({ status: 'floor', retry_after_s: 3 }), { reason: 'status-floor', retryAfterS: 3 });
    assert.equal(interiorStoreysFromAnswer({ status: 'none' }).reason, 'status-none');
    const answer = {
        status: 'full',
        storeys: { levels: [level(2, 6, 'twin'), level(0, 0, 'ground'), level(1, 3, 'upper'), level(3, 9, null), level(4, 12, 'upper'), level(-1, -3, 'none-drawn')] },
        published: [{ key: 'twin', sameAs: 'upper', published: true }],
        estimate: { choices: [{ key: 'ground', plan: ground }, { key: 'upper', plan: upper }, { key: 'none-drawn', plan: { key: 'none-drawn', parts3d: [] } }] },
    };
    const { storeys, entry } = interiorStoreysFromAnswer(answer);
    assert.deepEqual(storeys.map(storey => storey.key), [0, 1, 2], 'the basement has no 3D parts and storey 3 no plan, so the run is 0..2');
    assert.equal(entry, 0);
    assert.equal(storeys[2].plan, upper, 'the repeated floor draws the plan it names');
    assert.deepEqual(storeyFloorYs(storeys, entry, 100), [100, 103, 106]);
    const noEntry = interiorStoreysFromAnswer({ ...answer, storeys: { levels: [level(0, 0, null), level(1, 3, 'upper')] } });
    assert.equal(noEntry.reason, 'entry-storey-without-plan');
});

test('a planned building is asked for by its building id, only where the world offers that', () => {
    const provider = { apiBaseUrl: 'https://world.example/api/', worldProfile: { buildingInteriors: { endpoint: 'by-object/{objectId}/interior', buildingEndpoint: '/building/{buildingId}/interior' } } };
    assert.equal(buildingInteriorByIdUrl(provider, { buildingId: 'b42' }), 'https://world.example/api/building/b42/interior');
    assert.equal(buildingInteriorByIdUrl(provider, { buildingId: '' }), null);
    assert.equal(buildingInteriorByIdUrl({ ...provider, worldProfile: { buildingInteriors: { endpoint: 'by-object/{objectId}/interior' } } }, { buildingId: 'b42' }), null,
        'a world without the field offers no way into planned buildings');
});

test('from a balcony the walker comes in on the storey at their height, and the planned run is drawn around it', () => {
    const upper = storeyPlan('upper');
    const level = (key, elevationM, planKey) => ({ key, elevationM, heightM: 3, planKey, planSource: 'published' });
    const answer = {
        status: 'full',
        // A tower whose two lowest storeys have no plan, as a building not yet built may have.
        storeys: { levels: [level(0, 0, null), level(1, 3, null), level(2, 6, 'upper'), level(3, 9, 'upper'), level(4, 12, 'upper')] },
        published: [upper],
    };
    assert.equal(interiorStoreysFromAnswer(answer).reason, 'entry-storey-without-plan', 'the street door opens on a storey with no plan');
    const balcony = interiorStoreysFromAnswer(answer, { entryElevationM: 9.1 });
    assert.deepEqual(balcony.storeys.map(storey => storey.key), [2, 3, 4]);
    assert.equal(balcony.entry, 1, 'storey 3, whose floor is 9 m up');
    assert.equal(interiorStoreysFromAnswer(answer, { entryElevationM: 3.2 }).reason, 'entry-storey-without-plan');
    assert.equal(interiorStoreysFromAnswer(answer, { entryElevationM: 30 }).reason, 'no-storey-at-height', 'a walker above the roof is on no storey');
    const noOutline = { ...upper, key: 'no-outline', outline: [] };
    assert.equal(interiorStoreysFromAnswer({ ...answer, published: [noOutline], storeys: { levels: answer.storeys.levels.map(l => ({ ...l, planKey: l.planKey && 'no-outline' })) } },
        { entryElevationM: 9 }).reason, 'entry-storey-without-plan', 'a plan without an outline has no way in or out');
});

test('a provider still estimating is asked again when it says, while the door has time', () => {
    assert.equal(interiorRetryDelayMs({ reason: 'status-floor', retryAfterS: 3 }, 1000, 10000), 3000);
    assert.equal(interiorRetryDelayMs({ reason: 'status-estimating', retryAfterS: 3 }, 8000, 10000), null, 'no answer could come in time');
    assert.equal(interiorRetryDelayMs({ reason: 'status-none', retryAfterS: null }, 0, 10000), null, 'a final answer');
});

test('the plan frame lands each registration corner where it says', () => {
    const plan = { widthM: 20, depthM: 10, registration: { corners: [[0, 0], [20, 0], [20, -10], [0, -10]] } };
    const flipped = planFrame(plan, toScene);
    assert.deepEqual(flipped.at(0, 0), [0, 0]);
    assert.deepEqual(flipped.at(20, 10), [20, -10]);
    assert.deepEqual(flipped.at(10, 5), [10, -5]);
    assert.equal(planFrame({ ...plan, widthM: 0 }, toScene), null);
});

test('the floor and the steps carry the walker; the roof over the top storey does not', () => {
    assert.ok(Math.abs(landmarkSupportY(index, 2, 2, FLOOR_Y + 1.5) - FLOOR_Y) < 1e-4, 'the slab top is the floor');
    assert.ok(Math.abs(landmarkSupportY(index, 7.5, 3.5, FLOOR_Y + 1.5) - (FLOOR_Y + 0.18)) < 1e-4, 'the step top is a floor');
    assert.ok(Math.abs(landmarkSupportY(index, 2, 2, FLOOR_Y + 3.5) - (FLOOR_Y + 3)) < 1e-4, 'the top storey has a roof');
});

test('walls and panes stop the walker, the door gap lets them through, a railing is not stepped over', () => {
    const atWall = walk([2, 1], [2, -1]);
    assert.ok(atWall.z > 0.2, `held by the street wall, z = ${atWall.z}`);
    const atPane = walk([4, 7], [4, 9]);
    assert.ok(atPane.z < 7.88, `held by the window pane, z = ${atPane.z}`);
    const atDoor = walk([4.5, 1], [4.5, -1]);
    assert.ok(Math.abs(atDoor.z + 1) < 1e-6, `out through the door, whose leaf is no wall, z = ${atDoor.z}`);
    const atRailing = walk([2, 4], [2, 6]);
    assert.ok(atRailing.z < 5, `held by the railing, z = ${atRailing.z}`);
    const atLift = walk([9, 2.5], [10.5, 2.5]);
    assert.ok(atLift.x < 9.8, `held by the shut lift door, x = ${atLift.x}`);
});

test('a door leaf turns on its hinge to the side the plan opens it to, and opens for someone in reach', () => {
    assert.equal(built.doors.length, 1);
    const [leaf] = built.doors;
    assert.deepEqual(leaf.hinge, [4, 0.1]);
    assert.ok(Math.abs(leaf.openYaw + Math.PI / 2) < 0.05, `a quarter turn, yaw ${leaf.openYaw}`);
    // Its far end, turned by openYaw about the hinge as THREE turns about Y, lies at the opening's open tip.
    let farX = 0, farZ = 0;
    for (let i = 0; i < leaf.positions.length; i += 3) {
        if (Math.hypot(leaf.positions[i], leaf.positions[i + 2]) > Math.hypot(farX, farZ)) { farX = leaf.positions[i]; farZ = leaf.positions[i + 2]; }
    }
    const c = Math.cos(leaf.openYaw), s = Math.sin(leaf.openYaw);
    const turned = [4 + c * farX + s * farZ, 0.1 - s * farX + c * farZ];
    assert.ok(Math.hypot(turned[0] - 4, turned[1] - 0.95) < 0.15, `open towards the inside, tip at ${turned}`);
    let opening = 0;
    for (let i = 0; i < 10; i++) opening = nextDoorOpening(opening, { distanceM: DOOR_REACH_M - 0.5, sameStorey: true, dtS: 0.1 });
    assert.equal(opening, 1);
    assert.ok(nextDoorOpening(1, { distanceM: 0.5, sameStorey: false, dtS: 0.1 }) < 1, 'a door on another storey closes');
});

test('panes are drawn apart from the walls, and the street door is where the walker comes in', () => {
    assert.ok(built.glass.positions.length > 0);
    assert.equal(built.render.positions.length, built.render.colors.length);
    const door = planOutsideDoor(storeyPlan(), frame, { x: 4.6, z: -1 });
    assert.ok(door, 'the door in the street wall');
    assert.ok(Math.abs(door.x - 4.5) < 1e-6 && door.inwardZ > 0.99, 'facing into the building');
    const spawn = planSpawn(door, FLOOR_Y);
    assert.ok(pointInsideOutline(built.outline, spawn.x, spawn.z));
    assert.equal(spawn.y, FLOOR_Y);
    const noDoor = { ...storeyPlan(), openings: [] };
    assert.equal(planOutsideDoor(noDoor, frame, { x: 0, z: 0 }), null);
});

test('the glass of a glazed door, a balcony\'s, lets the walker through; a window\'s does not', () => {
    // The back wall's window turned into a glazed door: no sill below its pane.
    const plan = storeyPlan();
    plan.openings[1] = { kind: 'glazedDoor', a: [3, 7.9], b: [5, 7.9], sillM: 0, heightM: 2.3 };
    plan.parts3d = plan.parts3d.filter(part => !(part.kind === 'wall' && part.baseM === 0 && part.heightM === 0.9))
        .map(part => (part.kind === 'glass' ? { ...part, baseM: 0.05, heightM: 2.2 } : part));
    const glazed = buildPlanStorey({ plan, frame, floorY: FLOOR_Y, heightM: 3, top: true });
    assert.ok(glazed.glass.positions.length > 0, 'the pane is still drawn');
    const throughGlazed = (() => {
        const footprint = { objectId: 'plan', segments: [], landmarkWalk: buildLandmarkWalkIndex(glazed.collision) };
        const cut = landmarkWallFootprint(footprint, 4, 7, 12, { minY: FLOOR_Y - 1, maxY: FLOOR_Y + 3 });
        return resolveWalkAgainstBuildingWalls(4, 7, 4, 8.6, FLOOR_Y, cut ? [cut] : []);
    })();
    assert.equal(throughGlazed.blocked, false, 'out through the balcony door');
    assert.equal(walk([4, 7], [4, 8.6]).blocked, true, 'a window pane holds');
});

test('a walker on a balcony deeper than the leave distance is still in the building', async () => {
    const { walkerLeftPlan } = await import('../core/building-interior-plan.js');
    const outline = [[0, 0], [10, 0], [10, 8], [0, 8]];
    const balcony = [[2, 8], [6, 8], [6, 10.5], [2, 10.5]];   // 2.5 m deep
    assert.equal(walkerLeftPlan({ outline, balconies: [balcony] }, 4, 10.2, 1.2), false, 'at the railing');
    assert.equal(walkerLeftPlan({ outline, balconies: [] }, 4, 10.2, 1.2), true, 'without the balcony that is outside');
    assert.equal(walkerLeftPlan({ outline, balconies: [balcony] }, 4, 12, 1.2), true, 'beyond the balcony');
    assert.equal(walkerLeftPlan({ outline, balconies: [balcony] }, 8.5, 9.5, 1.2), true, 'beside it, past the facade');
});

test('a storey hands out its balconies in scene metres', () => {
    const plan = storeyPlan();
    plan.balconies = [[[2, 8], [6, 8], [6, 10], [2, 10]]];
    const storey = buildPlanStorey({ plan, frame, floorY: FLOOR_Y, heightM: 3 });
    assert.equal(storey.balconies.length, 1);
    assert.equal(storey.balconies[0].length, 4);
});

test('inside, the plans\' floors carry the walker even where the terrain rises above them', async () => {
    const { planSupportY, outlineCutoutPositions } = await import('../core/building-interior-plan.js');
    const storey = buildPlanStorey({ plan: storeyPlan(), frame, floorY: FLOOR_Y, heightM: 3 });
    const index = buildLandmarkWalkIndex(storey.collision);
    const footprint = { outline: storey.outline, balconies: [] };
    const [x, z] = [storey.outline[0][0] + 2, storey.outline[0][1] + 2];
    const inside = planSupportY(footprint, [index], x, z, FLOOR_Y + 0.5);
    assert.ok(Math.abs(inside - FLOOR_Y) < 0.06, `the ground storey's floor (${inside})`);
    assert.equal(planSupportY(footprint, [index], x - 50, z, FLOOR_Y + 0.5), undefined, 'outside, the world\'s ground applies');
    // The cut under the ground storey covers its outline at the floor.
    const cut = outlineCutoutPositions(storey.outline, FLOOR_Y);
    assert.equal(cut.length % 9, 0);
    assert.ok(cut.length >= 9 * (storey.outline.length - 2));
    for (let i = 1; i < cut.length; i += 3) assert.equal(cut[i], FLOOR_Y);
});
