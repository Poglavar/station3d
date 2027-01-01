import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as THREE from 'three';

const nop = () => {};
globalThis.window ??= globalThis;
globalThis.addEventListener ??= nop;
globalThis.removeEventListener ??= nop;

const { joinPaths } = await import('../core/traffic-network-growth.js');
const {
    buildLocalTrafficNetwork, leavesTrafficArea, putTogether, takeApart, trafficAreaBbox, trafficAreaNear,
} = await import('../core/local-traffic-network.js');
const { createBakedCityLife } = await import('../world/baked-city-life.js');

const tramModels = JSON.parse(readFileSync(new URL('../models/vehicles/trams.json', import.meta.url)));
const LAT = 45.8, LON = 16;
const lonLat = ([x, z]) => [LON + x / (111320 * Math.cos(LAT * Math.PI / 180)), LAT - z / 111320];
const line = (...points) => points.map(lonLat);

test('a path keeps its index when an area joins, and leads on into it', () => {
    const before = [{ key: 'a', next: [1] }, { key: 'b', next: [] }, null];
    const added = [{ key: 'c', next: [] }, { key: 'b', next: [[0, 2.5]], nextMeta: { 0: { points: 'curve' } } }];
    const joined = joinPaths(before, added);
    assert.deepEqual(joined.map(path => path?.key), ['a', 'b', undefined, 'c']);
    assert.deepEqual(joined[1].next, [[3, 2.5]]);
    assert.deepEqual(joined[1].nextMeta, { 3: { points: 'curve' } });
    assert.deepEqual(before[1].next, [], 'the paths in use stay as they are until the new ones replace them');
});

test('paths left behind are dropped, and nothing leads to them or to replaced ones', () => {
    const before = [{ key: 'far', next: [1] }, { key: 'near', next: [0, 2] }, { key: 'plain', next: [1] }];
    const joined = joinPaths(before, [{ key: 'new', next: [] }], {
        keeps: path => path.key !== 'far',
        retires: path => path.key === 'plain',
    });
    assert.deepEqual(joined.map(path => path?.key), [undefined, 'near', 'plain', 'new']);
    assert.deepEqual(joined[1].next, []);
    assert.equal(joined[2].retired, true);
    assert.deepEqual(joined[2].next, [1], 'a car on a replaced street can still leave it');
});

test('areas lie on a grid and the next is due before the player sees the edge of one', () => {
    const area = trafficAreaNear(15.9772, 45.81305);
    assert.deepEqual(trafficAreaNear(15.9768, 45.8129), area);
    assert.equal(leavesTrafficArea(area, 15.9772, 45.81305), false);
    const [west, , east] = trafficAreaBbox(area).split(',').map(Number);
    for (let lon = area.lon; lon < east; lon += 0.0001) {
        if (!leavesTrafficArea(area, lon, area.lat)) assert.ok((east - lon) * 77600 > 440, `${lon}`);
    }
    assert.ok(east - west > 0.0199);
});

const feature = (id, tags, points) => ({ properties: { osm_id: id, ...tags }, geometry: { type: 'LineString', coordinates: line(...points) } });
const areaAt = (features, x) => buildLocalTrafficNetwork({
    roads: { features }, topology: null, anchorLon: LON, anchorLat: LAT,
    centre: { lon: lonLat([x, 0])[0], lat: LAT },
});

test('a network taken apart for the worker comes back whole', () => {
    const features = Array.from({ length: 900 }, (_, i) => feature(i, { highway_type: 'residential' }, [[i * 9, 0], [i * 9 + 9, 0]]));
    const whole = areaAt(features, 0);
    const copy = structuredClone(whole);
    const { frame, portions } = takeApart(copy);
    assert.ok(portions.length > 2 && portions.every(({ items }) => items.length <= 400));
    assert.deepEqual(putTogether(structuredClone({ frame, portions })), whole);
});

// A double track of 400 m pieces along the x axis.
const TRACK = [-600, -200, 200, 600, 1000, 1400].flatMap((x, i, all) => (i + 1 < all.length ? [
    feature(100 + i, { railway_type: 'tram', oneway: 'yes' }, [[x, 1.6], [all[i + 1], 1.6]]),
    feature(200 + i, { railway_type: 'tram', oneway: 'yes' }, [[all[i + 1], -1.6], [x, -1.6]]),
] : []));

function drive(life, seconds, at, input = null, dt = 0.05) {
    if (input) life.setTramDriveInput(input);
    for (let s = 0; s < seconds; s += dt) {
        clockMs += dt * 1000;
        life.update(at.x, at.z, dt, 0);
        const pose = life.getDrivenTramPose();
        if (pose) Object.assign(at, { x: pose.x, z: pose.z });
    }
    return life.getDrivenTramPose();
}
let clockMs = 0;
performance.now = () => clockMs;

const lifeWith = (features, sampleGroundY = () => 0) => createBakedCityLife({
    network: areaAt(features, 0), tramModels, anchorLon: LON, anchorLat: LAT,
    root: new THREE.Group(), facadeUniforms: {}, sampleGroundY,
});

test('the player drives out of the first area on the tracks of the next', () => {
    const life = lifeWith(TRACK.slice(0, 6));
    const at = { x: 0, z: 1.6 };
    drive(life, 1, at);
    assert.ok(life.spawnAndClaimTramNear(0, 1.6, 90, 300));
    const stuck = drive(life, 70, at, { throttle: true });
    assert.ok(Math.abs(stuck.x - 600) < 3 && stuck.speedMps === 0, `x ${stuck.x}`);
    assert.equal(stuck.atEndOfTrack, true);
    life.joinArea(areaAt(TRACK.slice(4), 800));
    const on = drive(life, 30, at);
    assert.ok(on.x > 900 && on.speedMps > 10, `x ${on.x}`);
    assert.equal(on.atEndOfTrack, false);
    assert.ok(life.stats().trams > 3, 'the city trams came along');
});

test('a start without streets gets its traffic when an area joins', () => {
    const life = lifeWith([feature(1, { highway_type: 'footway' }, [[-300, 300], [300, 300]])]);
    const at = { x: 0, z: 0 };
    drive(life, 1, at);
    assert.equal(life.stats().trams, 0);
    life.joinArea(areaAt(TRACK, 0));
    drive(life, 3, at);
    assert.ok(life.stats().trams > 0);
});

test('the brake stops the tram, and only braking again from a standstill backs it up', () => {
    const life = lifeWith(TRACK);
    const at = { x: 300, z: 1.6 };
    drive(life, 1, at);
    life.spawnAndClaimTramNear(300, 1.6, 90, 300);
    assert.ok(drive(life, 5, at, { throttle: true }).speedMps > 10);
    life.setTramDriveInput({ throttle: false });
    assert.equal(drive(life, 8, at, { brake: true }).speedMps, 0);
    const stoodAt = at.x;
    drive(life, 1, at, { brake: false });
    // Further back than the piece of track it stands on and the tram's own length.
    const back = drive(life, 250, at, { brake: true });
    assert.ok(back.speedMps < -3 || back.x < -500, `${back.speedMps} at ${back.x}`);
    assert.ok(back.x < stoodAt - 500, `${back.x} from ${stoodAt}`);
});

test('doors open at a standstill only, and keep the power off', () => {
    const life = lifeWith(TRACK);
    const at = { x: 0, z: 1.6 };
    drive(life, 1, at);
    life.spawnAndClaimTramNear(0, 1.6, 90, 300);
    drive(life, 5, at, { throttle: true });
    assert.deepEqual(life.setTramDriveInput({ toggleDoors: true }), { doorsOpen: false, refused: 'moving' });
    life.setTramDriveInput({ throttle: false });
    drive(life, 8, at, { brake: true });
    life.setTramDriveInput({ brake: false });
    assert.deepEqual(life.setTramDriveInput({ toggleDoors: true }), { doorsOpen: true });
    assert.equal(life.setTramDriveInput({ throttle: true }).refused, 'doors');
    assert.equal(drive(life, 2, at).speedMps, 0);
});

test('the view from the cab follows bends, steps and gradients of the track smoothly', () => {
    const bend = Array.from({ length: 13 }, (_, i) => {
        const a = (i / 12) * Math.PI / 2;
        return [200 + 60 * Math.sin(a), 60 - 60 * Math.cos(a)];
    });
    const climb = 0.05;
    const life = lifeWith(
        [feature(1, { railway_type: 'tram', oneway: 'yes' }, [[-200, 0], [0, 0], ...bend, [260, 400]])],
        // A hand's breadth between road and trackbed, then a climb.
        (x, z) => (x > 50 ? 0.12 : 0) + Math.max(0, z - 100) * climb,
    );
    const at = { x: -100, z: 0 };
    drive(life, 1, at);
    life.spawnAndClaimTramNear(-100, 0, 90, 200);
    life.setTramDriveInput({ throttle: true });
    let last = null;
    let steepest = 0;
    for (let i = 0; i < 2400 && at.z < 300; i += 1) {
        const pose = drive(life, 1 / 60, at, null, 1 / 60);
        if (last) {
            const turnDeg = Math.abs(Math.asin(pose.fwdX * last.fwdZ - pose.fwdZ * last.fwdX)) * 180 / Math.PI;
            assert.ok(turnDeg < 1, `turned ${turnDeg.toFixed(1)}° in a frame at ${pose.x.toFixed(0)}, ${pose.z.toFixed(0)}`);
            assert.ok(Math.abs(pose.y - last.y) < 0.03, `rose ${(pose.y - last.y).toFixed(3)} m in a frame`);
        }
        last = pose;
        steepest = Math.max(steepest, pose.pitch);
    }
    assert.ok(at.z > 250, `got to ${at.x}, ${at.z}`);
    assert.ok(Math.abs(Math.tan(steepest) - climb) < 0.015, `gradient ${Math.tan(steepest)}`);
});

test('the player starts on the track that leads the requested way, on a long straight too', () => {
    const tracks = [
        feature(1, { railway_type: 'tram', oneway: 'yes' }, [[-500, 0], [500, 0]]),
        feature(2, { railway_type: 'tram', oneway: 'yes' }, [[500, -10], [-500, -10]]),
        feature(3, { railway_type: 'tram', oneway: 'yes' }, [[500, 0], [540, 0]]),
        feature(4, { railway_type: 'tram', oneway: 'yes' }, [[-500, -10], [-540, -10]]),
    ];
    for (const [headingDeg, fwdX] of [[90, 1], [270, -1]]) {
        const life = lifeWith(tracks);
        const at = { x: 30, z: 8 };
        drive(life, 1, at);
        life.spawnAndClaimTramNear(30, 8, headingDeg, 300);
        const pose = drive(life, 1, at);
        assert.ok(pose.fwdX * fwdX > 0.9, `${headingDeg}: ${pose.fwdX}`);
        assert.ok(Math.abs(pose.x - 30) < 25, `${headingDeg}: starts at ${pose.x}`);
    }
});

test('people who talked on a path that is gone are not listened for', () => {
    const walks = x => [1, 2, 3].map(i => feature(`${x}${i}`, { highway_type: 'footway' }, [[x, i * 9], [x + 60, i * 9]]));
    const life = createBakedCityLife({
        network: areaAt(walks(0), 0), tramModels, anchorLon: LON, anchorLat: LAT, conversationCityId: 'zagreb',
        root: new THREE.Group(), facadeUniforms: {}, sampleGroundY: () => 0,
    });
    drive(life, 1, { x: 0, z: 0 });
    life.joinArea(areaAt(walks(6000), 6000));
    assert.doesNotThrow(() => drive(life, 60, { x: 3000, z: 0 }));
});
