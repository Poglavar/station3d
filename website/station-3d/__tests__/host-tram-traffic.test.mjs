import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as THREE from 'three';

const nop = () => {};
globalThis.window ??= globalThis;
globalThis.addEventListener ??= nop;
globalThis.removeEventListener ??= nop;

const { HostTramTraffic } = await import('../core/host-tram-traffic.js');
const { tramSectionBodies, STRAIGHT } = await import('../core/tram-bend.js');
const { vehicleObbOverlaps } = await import('../core/vehicle-obb-collision.js');
const { createBakedCityLife } = await import('../world/baked-city-life.js');

// The host's poses are in metres here: lon is x, lat is -z.
const flat = { toLocal: (lon, lat) => ({ x: lon, z: -lat }), toGeo: (x, z) => ({ lon: x, lat: -z }) };
const DT = 1 / 20;
const LENGTH_M = 20.8;

// A tram on a straight track, by distance: east on z = 1.4, or north on x = 1.4.
const east = (id, x, rest) => ({ id, lon: x, lat: -1.4, y: 0, headingDeg: 90, trackType: 'g1000', ...rest });
const north = (id, distM, rest) => ({ id, lon: 1.4, lat: distM, y: 0, headingDeg: 0, trackType: 'g1000', ...rest });
const straightOn = (pose, distanceM, stepM) => {
    const [fx, fz] = [Math.sin(pose.headingDeg * Math.PI / 180), -Math.cos(pose.headingDeg * Math.PI / 180)];
    return Array.from({ length: Math.ceil(distanceM / stepM) }, (_, i) => ({
        x: pose.lon + fx * stepM * (i + 1), z: -pose.lat + fz * stepM * (i + 1),
    }));
};
const newTraffic = options => new HostTramTraffic({ ...flat, trackAhead: straightOn, ...options });
const bodiesOf = pose => tramSectionBodies(
    { x: pose.lon, y: 0, z: -pose.lat }, pose.headingDeg * Math.PI / 180, pose.bend || STRAIGHT, { widthM: 2.42, heightM: 3.3 },
);
const overlap = (a, b) => bodiesOf(a).some(p => bodiesOf(b).some(q => vehicleObbOverlaps(p, q, 0)));

test('a tram with a clear way is exactly where its host has it', () => {
    const traffic = newTraffic();
    for (let s = 0; s < 40; s += DT) {
        const pose = east('a', s * 12);
        const [shown] = traffic.step([pose], { dt: DT });
        assert.equal(shown.lon, pose.lon);
        assert.equal(shown.lat, pose.lat);
        if (s > 1) assert.ok(Math.abs(shown.speedMps - 12) < 0.2, `${shown.speedMps}`);
    }
});

test('a tram whose timetable runs through the one ahead stops behind it and catches up later', () => {
    const traffic = newTraffic();
    let worst = 0, last = null, smallest = Infinity;
    for (let s = 0; s < 220; s += DT) {
        // The first stands at 300 m for a minute; the host drives the second straight through it.
        const first = s < 25 ? s * 12 : s < 85 ? 300 : 300 + (s - 85) * 12;
        const second = Math.max(-60, s * 12 - 60 - (s > 110 ? (s - 110) * 4 : 0));
        const shown = traffic.step([east('a', first), east('b', second)], { dt: DT, playerX: 900 });
        const [a, b] = ['a', 'b'].map(id => shown.find(pose => pose.id === id));
        assert.ok(!overlap(a, b), `through each other at ${s.toFixed(1)} s`);
        if (b.lon < a.lon) smallest = Math.min(smallest, a.lon - b.lon - LENGTH_M);
        if (last) assert.ok(b.lon - last.lon < 12 * 1.3 * DT + 0.02, 'no leaps');
        worst = Math.max(worst, b.behindS);
        last = b;
    }
    assert.ok(smallest > 0.5 && smallest < 6, `stands ${smallest} m behind`);
    assert.ok(worst > 30, 'it really had to wait');
});

test('where two lines cross the first in the list goes first and neither stays there for good', () => {
    const traffic = newTraffic();
    const done = {};
    for (let s = 0; s < 90; s += DT) {
        const shown = traffic.step([east('a', s * 10 - 200), north('b', s * 10 - 200)], { dt: DT });
        const [a, b] = shown;
        assert.ok(!overlap(a, b), `through each other at ${s.toFixed(1)} s`);
        if (a.lon > 60) done.a ??= s;
        if (b.lat > 60) done.b ??= s;
    }
    assert.ok(done.a < done.b && done.b < 60, JSON.stringify(done));
});

// The planner's heights are metres above sea level: 113 m there is the street in Zagreb.
test('a host that gives heights above sea level still waits for the city tram in front of it', () => {
    const city = { id: 'city:1', headX: 160.4, headZ: 1.4, fwdX: 1, fwdZ: 0, curSpeed: 0, roofSections: [{ cx: 150, cz: 1.4, fx: 1, fz: 0, halfLen: 10.4 }] };
    const endOf = (levelOf) => {
        const traffic = newTraffic({ levelOf });
        let shown;
        for (let s = 0; s < 25; s += DT) [shown] = traffic.step([east('a', s * 10, { y: 113 })], { dt: DT, cityTrams: [city] });
        return shown.lon;
    };
    assert.ok(endOf(pose => pose.y - 113) < 150 - LENGTH_M, 'it stands behind the tram on its street');
    assert.ok(endOf(pose => pose.y - 100) > 240, 'and passes over one when it is on a viaduct');
});

test('stops the host made are made again by a tram that is late', () => {
    const traffic = newTraffic();
    let stoodS = 0;
    const blocker = { id: 'x', headX: 60.4, headZ: 1.4, fwdX: 1, fwdZ: 0, curSpeed: 0,
        roofSections: [{ cx: 50, cz: 1.4, fx: 1, fz: 0, halfLen: 10.4 }] };
    for (let s = 0; s < 160; s += DT) {
        const at = s < 20 ? s * 10 : s < 40 ? 200 : 200 + (s - 40) * 10;
        const [shown] = traffic.step([east('a', at - 60)], { dt: DT, cityTrams: s < 60 ? [blocker] : [] });
        if (Math.abs(shown.lon - 140) < 1 && shown.speedMps < 0.2) stoodS += DT;
    }
    assert.ok(stoodS > 14, `stood ${stoodS} s at the stop`);
});

test('at the end of the line it changes tracks only when the other one is free', () => {
    const traffic = newTraffic();
    const back = (id, x) => ({ id, lon: x, lat: 1.4, y: 0, headingDeg: 270, trackType: 'g1000' });
    let turnedAt = null;
    for (let s = 0; s < 60; s += DT) {
        // The other tram stands on the departing track until 40 s.
        const other = back('b', s < 40 ? 200 : 200 - (s - 40) * 8);
        const mine = s < 20 ? east('a', s * 10) : back('a', 200);
        const [b, a] = traffic.step([other, mine], { dt: DT });
        if (a.headingDeg > 200) turnedAt ??= s;
        assert.ok(!overlap(a, b), `through each other at ${s.toFixed(1)} s`);
    }
    assert.ok(turnedAt > 40, `turned at ${turnedAt}`);
});

test('it waits for the player, who may drive through it, but not for a tram on another level', () => {
    const ridden = { x: 100, z: 1.4, fwdX: 1, fwdZ: 0, speedMps: 0, levelM: 0, bodies: bodiesOf(east('p', 100)) };
    for (const [levelM, passes] of [[0, false], [-12, true]]) {
        const traffic = newTraffic();
        let shown;
        for (let s = 0; s < 30; s += DT) [shown] = traffic.step([east('a', s * 10)], { dt: DT, ridden: { ...ridden, levelM } });
        assert.equal(shown.lon > 200, passes);
    }
    const traffic = newTraffic();
    let shown;
    for (let s = 0; s < 30; s += DT) {
        const p = east('p', 100 + s * 14);
        [shown] = traffic.step([east('a', 100 + s * 10)], { dt: DT, ridden: { ...ridden, x: p.lon, bodies: bodiesOf(p) } });
    }
    assert.ok(!shown || shown.lon > 100, 'it goes on once the player has passed through');
});

test('nothing moves while the simulation is paused, and trains keep to the host', () => {
    const traffic = newTraffic({ followsRules: pose => pose.trackType !== 'g1435' });
    traffic.step([east('a', 0), east('t', 5, { trackType: 'g1435' })], { dt: DT });
    const [before] = traffic.shown;
    const [after, train] = traffic.step([east('a', 0), east('t', 40, { trackType: 'g1435' })], { dt: 0 });
    assert.equal(after.lon, before.lon);
    assert.equal(train.lon, 40);
});

// The host's trams and the city's on the same streets, each side seeing the other.
test('scheduled trams and city trams never go through each other', () => {
    const LAT = 45.8, LON = 16;
    const lonLat = ([x, z]) => [LON + x / (111320 * Math.cos(LAT * Math.PI / 180)), LAT - z / 111320];
    const tracks = [[[-400, 1.4], [400, 1.4]], [[400, -1.4], [-400, -1.4]], [[-1.4, -400], [-1.4, 400]], [[1.4, 400], [1.4, -400]]];
    const life = createBakedCityLife({
        network: { tramGraph: { edges: tracks.map(at => ({ coords: at.map(lonLat), next: [] })) } },
        tramModels: JSON.parse(readFileSync(new URL('../models/vehicles/trams.json', import.meta.url))),
        anchorLon: LON, anchorLat: LAT, root: new THREE.Group(), facadeUniforms: {}, sampleGroundY: () => 0,
    });
    const traffic = newTraffic();
    const realNow = performance.now;
    let nowMs = 0, passes = 0, waited = 0;
    performance.now = () => nowMs;
    try {
        for (let step = 0; step < 2 * 60 * 20; step += 1) {
            nowMs += 50;
            const s = step * DT;
            const run = (offset, speed) => ((s * speed + offset) % 760) - 380;
            const host = [east('a', run(0, 11)), east('b', run(300, 11)), north('c', run(150, 9))];
            const shown = traffic.step(host, { dt: DT, cityTrams: life.getTramTraffic() });
            const vehicles = shown.map(pose => {
                const bodies = bodiesOf(pose);
                const fwd = { x: Math.sin(pose.headingDeg * Math.PI / 180), z: -Math.cos(pose.headingDeg * Math.PI / 180) };
                return { id: pose.id, x: pose.lon, z: -pose.lat, fwdX: fwd.x, fwdZ: fwd.z, lengthM: LENGTH_M, speedMps: pose.speedMps, bodies };
            });
            life.update(0, 0, DT, 0, null, vehicles);
            waited = Math.max(waited, ...shown.map(pose => pose.behindS));
            const city = life.getTrafficObstaclesNear(0, 0, 2000).filter(body => /^baked:tram:/.test(body.id));
            for (const pose of shown) {
                if (Math.hypot(pose.lon, pose.lat) > 380) continue;
                for (const body of bodiesOf(pose)) {
                    for (const other of city) {
                        const o = { ...other, fwdX: Math.sin(other.heading), fwdZ: Math.cos(other.heading) };
                        if (vehicleObbOverlaps(body, o, -0.02)) passes += 1;
                    }
                }
            }
        }
    } finally {
        performance.now = realNow;
        life.dispose();
    }
    assert.equal(passes, 0);
    assert.ok(waited > 2, 'they did meet');
});
