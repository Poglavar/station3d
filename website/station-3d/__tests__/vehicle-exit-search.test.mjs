// No vehicle may hold its driver: the closest standing place wins, however far or low.
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { beginExit, completeExit, createOccupantState, OCCUPANT_STATES, placeWalkerAtVehicleExit, selectSafeExitCandidate } from '../core/occupant.js';
import { isVehicleExitSupportHeightSafe, vehicleExitCandidates } from '../core/gta-collider-bubble.js';
import { EXIT_SEARCH_OFFSETS_M, findNearestVehicleExit, vehicleExitRing } from '../core/vehicle-exit-search.js';
import { GTA_PHYSICS } from '../core/gta-config.js';

const plane = { x: 100, y: 8, z: -40, heading: 0.7, halfWidthM: 4.3, halfLengthM: 3.85 };

function distanceToOutline(point, vehicle) {
    const dx = point.x - vehicle.x;
    const dz = point.z - vehicle.z;
    const forward = Math.abs(dx * Math.sin(vehicle.heading) + dz * Math.cos(vehicle.heading));
    const right = Math.abs(dx * Math.cos(vehicle.heading) - dz * Math.sin(vehicle.heading));
    return Math.hypot(Math.max(0, right - vehicle.halfWidthM), Math.max(0, forward - vehicle.halfLengthM));
}

test('every ring point stands exactly its offset off the bodywork, on all four sides', () => {
    for (const offsetM of [1, 5, 60]) {
        const points = [...vehicleExitRing(plane, offsetM)];
        assert.ok(points.length >= 12);
        for (const point of points) assert.ok(Math.abs(distanceToOutline(point, plane) - offsetM) < 1e-9);
        const quadrants = new Set(points.map(p => `${p.x > plane.x}:${p.z > plane.z}`));
        assert.equal(quadrants.size, 4);
    }
});

test('a roof beside the vehicle beats a street far below, and a lone street is still taken', () => {
    const roofOnly = p => (p.x > plane.x + 5 ? 8 : 0);
    assert.equal(findNearestVehicleExit(plane, roofOnly).y, 8);
    const street = findNearestVehicleExit(plane, () => 0);
    assert.equal(street.y, 0);
    assert.ok(distanceToOutline(street, plane) < 1.01);
});

test('it reaches past a wide blocked area and gives up only when nothing stands', () => {
    const farShore = p => (Math.hypot(p.x - plane.x, p.z - plane.z) > 300 ? 1 : null);
    const found = findNearestVehicleExit(plane, farShore);
    assert.ok(distanceToOutline(found, plane) <= 360 + 1e-9);
    assert.equal(findNearestVehicleExit(plane, () => null), null);
    assert.equal(findNearestVehicleExit({ x: NaN, z: 0 }, () => 0), null);
    assert.equal(EXIT_SEARCH_OFFSETS_M.at(-1), 1000);
});

const gta = await readFile(new URL('../modes/gta.js', import.meta.url), 'utf8');
const slice = (from, to) => gta.slice(gta.indexOf(from), gta.indexOf(to));

// The real exit path of modes/gta.js in a small hand-made world.
function session({ kind = 'airplane', y = 8, ground = () => 0, water = () => false, blocked = () => false,
    speedMps = 0, campaign = false, berth = null, quaternion = { x: 0, y: 0, z: 0, w: 1 } } = {}) {
    const occupant = Object.assign(createOccupantState(), { state: OCCUPANT_STATES.CONTROLLING, vehicleId: 'v' });
    const toasts = [];
    const released = [];
    const sandbox = {
        Math, Number, GTA_PHYSICS, occupant, beginExit, completeExit, selectSafeExitCandidate, placeWalkerAtVehicleExit,
        vehicleExitCandidates, isVehicleExitSupportHeightSafe, findNearestVehicleExit,
        finiteOrNull: v => (Number.isFinite(v) ? v : null),
        controlled: { id: 'v', kind, halfWidthM: 4.3, halfLengthM: 3.85 }, specialVehicleState: {},
        currentVehiclePose: () => ({ x: 0, y, z: 0, heading: 0, grounded: true, speedMps, quaternion }),
        exitSpeedMps: pose => pose.speedMps, supportY: (x, z) => ground(x, z),
        blockedExitCandidate: point => blocked(point.x, point.z),
        specialVehicles: { isWaterAt: water, waterYAt: () => 0.08, release: (id, pose) => released.push([id, pose]) },
        releaseControlledParkedCar: (id, pose) => released.push([id, pose]),
        boatExitBerth: berth, boatExitAllowedAt: (_x, _z, zone) => !zone, isCampaignScene: () => campaign,
        isGtaControlling: () => !!sandbox.controlled, localToGeo: (x, z) => ({ lon: x, lat: z }), anchorLon: 0, anchorLat: 0,
        removeControlledPhysics() {}, groundMotion: { reset() {} }, controls: { clear() {} }, exitPreview: { reset() {} },
        lastPose: null, stopRequested: false, pendingExitWalkState: null, entryProbe: null,
        requestStop: () => true, resolveEntryCandidate: () => null, toast: key => toasts.push(key),
    };
    runInNewContext(slice('    function* evaluatedExitCandidates(', '    function resetRoadVehiclePose(')
        + slice('    function tryExit(', '    // Recovery in the live world uses'), sandbox);
    const walker = { lat: 9, lon: 9, y: 9 };
    return { sandbox, walker, occupant, toasts, released, exit: () => sandbox.tryExit(walker) };
}

test('a plane wrecked on a ledge among walls lets its pilot down to the nearest free ground', () => {
    const s = session({ blocked: (x, z) => Math.hypot(x, z) < 14 });
    assert.equal(s.exit(), true);
    assert.equal(s.occupant.state, OCCUPANT_STATES.ON_FOOT);
    assert.equal(s.walker.y, 0);
    const distance = Math.hypot(s.walker.lon, s.walker.lat);
    assert.ok(distance >= 14 && distance < 20, `landed ${distance} m away`);
});

test('a car on its roof is left where it lies and its driver steps out beside it', () => {
    const s = session({ kind: 'road', y: 1.5, quaternion: { x: 0, y: 0, z: 1, w: 0 } });
    assert.equal(s.exit(), true);
    assert.ok(Math.hypot(s.walker.lon, s.walker.lat) < 8);
    assert.equal(s.released[0][1].x, 0);
});

test('a boat at sea and a ditched plane put the player on the nearest shore', () => {
    for (const kind of ['boat', 'airplane']) {
        const s = session({ kind, y: 0, water: x => x < 120, ground: () => 1.2 });
        assert.equal(s.exit(), true);
        assert.ok(s.walker.lon >= 120 && s.walker.lon < 160, `${kind} landed at ${s.walker.lon}`);
    }
});

test('with nothing to stand on anywhere the player still gets out, on the spot', () => {
    const boxedIn = session({ kind: 'road', blocked: () => true, ground: () => 3 });
    assert.equal(boxedIn.exit(), true);
    assert.deepEqual([boxedIn.walker.lon, boxedIn.walker.lat, boxedIn.walker.y], [0, 0, 3]);
    const ocean = session({ kind: 'boat', water: () => true });
    assert.equal(ocean.exit(), true);
    assert.equal(ocean.walker.y, 0.08);
    const noGround = session({ kind: 'road', ground: () => null, y: 5 });
    assert.equal(noGround.exit(), true);
    assert.equal(noGround.walker.y, 5);
});

test('a moving vehicle brakes first, and a story keeps its boat until land or its berth', () => {
    const moving = session({ kind: 'road', speedMps: 12 });
    assert.equal(moving.exit(), true);
    assert.equal(moving.occupant.state, OCCUPANT_STATES.CONTROLLING);
    assert.deepEqual(moving.toasts, ['gta.stoppingToExit']);
    const story = session({ kind: 'boat', campaign: true, water: () => true });
    assert.equal(story.exit(), false);
    assert.deepEqual(story.toasts, ['gta.boatMoveCloserPrompt']);
    const berth = session({ kind: 'boat', campaign: true, berth: {}, water: () => false, y: 0 });
    assert.equal(berth.exit(), false);
    assert.deepEqual(berth.toasts, ['gta.boatBerthPrompt']);
});

test('an ambient tram or train falls back to the same search instead of refusing', async () => {
    const cab = await readFile(new URL('../modes/cab.js', import.meta.url), 'utf8');
    const body = cab.slice(cab.indexOf('function exitAmbientTram('), cab.indexOf('function abandonDestroyedAmbientTram('));
    assert.match(body, /ambientTramExitCandidate\(cabState, standing, local\)\s*\|\| ambientTramFallbackExit/);
    assert.doesNotMatch(body, /noSafeExit/);
});
