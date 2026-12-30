import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as THREE from 'three';

const nop = () => {};
globalThis.window ??= globalThis;
globalThis.addEventListener ??= nop;
globalThis.removeEventListener ??= nop;

const { createBakedCityLife } = await import('../world/baked-city-life.js');
const { vehicleObbOverlaps } = await import('../core/vehicle-obb-collision.js');

const tramModels = JSON.parse(readFileSync(new URL('../models/vehicles/trams.json', import.meta.url)));
const LAT = 45.8, LON = 16;
const lonLat = ([x, z]) => [LON + x / (111320 * Math.cos(LAT * Math.PI / 180)), LAT - z / 111320];

// Two double-track lines that cross, with a curve from one into the other each way.
function junctionNetwork() {
    const tracks = {
        eastIn: [[-400, 1.6], [-30, 1.6]], eastOut: [[30, 1.6], [400, 1.6]], east: [[-30, 1.6], [30, 1.6]],
        westIn: [[400, -1.6], [30, -1.6]], westOut: [[-30, -1.6], [-400, -1.6]], west: [[30, -1.6], [-30, -1.6]],
        southIn: [[-1.6, -400], [-1.6, -30]], southOut: [[-1.6, 30], [-1.6, 400]], south: [[-1.6, -30], [-1.6, 30]],
        northIn: [[1.6, 400], [1.6, 30]], northOut: [[1.6, -30], [1.6, -400]], north: [[1.6, 30], [1.6, -30]],
        eastToSouth: [[-30, 1.6], [-18, 3.4], [-8, 9], [-3, 18], [-1.6, 30]],
        northToWest: [[1.6, 30], [-1.5, 14], [-9, 4], [-18, 0], [-30, -1.6]],
    };
    const names = Object.keys(tracks);
    const same = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]) < 0.1;
    return {
        tramGraph: {
            edges: names.map(name => ({
                coords: tracks[name].map(lonLat),
                next: names.flatMap((other, i) => (same(tracks[name].at(-1), tracks[other][0]) ? [i] : [])),
            })),
        },
    };
}

test('city trams of every length wait for each other and none of them gets stuck', () => {
    const life = createBakedCityLife({
        network: junctionNetwork(), tramModels, anchorLon: LON, anchorLat: LAT,
        root: new THREE.Group(), facadeUniforms: {}, sampleGroundY: () => 0,
    });
    const stoodS = new Map(), last = new Map(), lengths = new Set();
    const realNow = performance.now;
    let nowMs = 0;
    performance.now = () => nowMs;
    try {
        for (let step = 0; step < 6 * 60 * 20; step += 1) {
            nowMs += 50;
            life.update(0, 0, 0.05, 0);
            if (step % 10) continue;
            const trams = new Map();
            for (const body of life.getTrafficObstaclesNear(0, 0, 2000)) {
                const id = /^baked:tram:(\d+):/.exec(body.id)?.[1];
                if (id) trams.set(id, [...(trams.get(id) || []), body]);
            }
            for (const [id, bodies] of trams) {
                lengths.add(Math.round(bodies.reduce((sum, body) => sum + body.lengthM, 0)));
                const [{ x, z }] = bodies;
                const moved = !last.has(id) || Math.hypot(last.get(id).x - x, last.get(id).z - z) > 0.05;
                last.set(id, { x, z });
                stoodS.set(id, moved ? 0 : stoodS.get(id) + 0.5);
                assert.ok(stoodS.get(id) < 150, `tram ${id} stands at ${x.toFixed(0)}, ${z.toFixed(0)}`);
                for (const [otherId, others] of trams) {
                    if (otherId <= id) continue;
                    assert.ok(!bodies.some(a => others.some(b => vehicleObbOverlaps(a, b, -0.05))),
                        `trams ${id} and ${otherId} touch at ${x.toFixed(0)}, ${z.toFixed(0)} after ${step / 20} s`);
                }
            }
        }
    } finally {
        performance.now = realNow;
    }
    assert.ok(last.size > 8 && lengths.size > 2, `${last.size} trams of ${lengths.size} lengths`);
});

test('city trams wait for a timetable tram on the street, not for one in a tunnel below', () => {
    const touchedS = (y) => {
        const life = createBakedCityLife({
            network: junctionNetwork(), tramModels, anchorLon: LON, anchorLat: LAT,
            root: new THREE.Group(), facadeUniforms: {}, sampleGroundY: () => 0,
        });
        const body = { x: 100, y, z: 1.6, fwdX: 1, fwdZ: 0, lengthM: 20.8, widthM: 2.4, heightM: 3.3 };
        const standing = { ...body, id: 'scheduled:1', speedMps: 0, bodies: [body] };
        const realNow = performance.now;
        let nowMs = 0, touched = 0;
        performance.now = () => nowMs;
        try {
            for (let step = 0; step < 90 * 20; step += 1) {
                nowMs += 50;
                life.update(0, 0, 0.05, 0, null, [standing]);
                if (step % 10) continue;
                if (life.getTrafficObstaclesNear(0, 0, 2000).some(other => /^baked:tram:/.test(other.id)
                    && Math.abs(other.z - body.z) < 1 && Math.abs(other.x - body.x) < (body.lengthM + other.lengthM) / 2)) touched += 0.5;
            }
        } finally {
            performance.now = realNow;
        }
        return touched;
    };
    assert.equal(touchedS(0), 0);
    assert.ok(touchedS(-9) > 2, 'they run on over the tunnel');
});
