// Trams in curves: a rigid one stands on two bogies that are both on the track, and an
// articulated one lies along the track it came over, however short its stretches are.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { geoToLocal, localToGeo } from '../core/math.js';
import { evenedHeight, followTramTrail, incomingEdges, sampleTramTrail } from '../core/tram-trail.js';
import { sampleGtaAmbientTramPath } from '../core/gta-ambient-trams.js';
import { reversedBend, STRAIGHT, tramBend, tramSectionBodies, TRAM_BOGIE_BASE_M } from '../core/tram-bend.js';

globalThis.window ??= globalThis; // buildDriverGraph reads window.TramSwitchUtils
const { buildDriverGraph, computeDriverPose, driverStep, createDriverState } = await import('../modes/driver.js');

const [LAT, LON] = [45.81, 15.98];
const R = 20;
// 40 m straight east, a quarter turn of 20 m radius to the south, 40 m straight south.
const curve = [[0, 0]];
for (let i = 0; i <= 18; i++) curve.push([40 + R * Math.sin(i * Math.PI / 36), R - R * Math.cos(i * Math.PI / 36)]);
curve.push([40 + R, R + 40]);
// Bogies are measured along the track, so on a 20 m curve they end up a few cm outside it.
const offTrack = ([x, z]) => Math.min(...curve.slice(1).map((b, i) => {
    const a = curve[i];
    const [dx, dz] = [b[0] - a[0], b[1] - a[1]];
    const t = Math.max(0, Math.min(1, ((x - a[0]) * dx + (z - a[1]) * dz) / (dx * dx + dz * dz)));
    return Math.hypot(x - a[0] - dx * t, z - a[1] - dz * t);
}));
const bogies = ({ x, z, headingDeg }) => [1, -1].map((end) => {
    const h = headingDeg * Math.PI / 180;
    return [x + Math.sin(h) * end * TRAM_BOGIE_BASE_M / 2, z - Math.cos(h) * end * TRAM_BOGIE_BASE_M / 2];
});
const geo = curve.map(([x, z]) => { const g = localToGeo(x, z, LON, LAT); return [g.lon, g.lat]; });

test('a driven rigid tram keeps both bogies on the track, and stands straight on at its end', () => {
    const graph = buildDriverGraph([{ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: geo } }]);
    const driver = createDriverState({ edgeId: graph.edges[0].id, t: 0, direction: 1 }, 0);
    const pose = (opts) => {
        const p = computeDriverPose(driver, graph, opts);
        return { ...geoToLocal(p.lon, p.lat, LON, LAT), headingDeg: p.headingDeg };
    };
    const start = pose({ bogieBaseM: TRAM_BOGIE_BASE_M });
    assert.ok(Math.hypot(start.x, start.z) < 0.05, `centre stays where the track starts, got ${start.x}`);
    let [worst, worstChord] = [0, 0];
    for (let i = 0; i < 60 * 13; i++) {
        driver.speed = 8;
        driverStep(driver, graph, null, 1 / 60);
        const now = pose({ bogieBaseM: TRAM_BOGIE_BASE_M });
        if (now.x < 8 || now.z > R + 32) continue;
        worst = Math.max(worst, ...bogies(now).map(offTrack));
        worstChord = Math.max(worstChord, ...bogies(pose({ chordHeadingM: 8 })).map(offTrack));
    }
    assert.ok(worst < 0.1, `bogies at most ${worst} m off`);
    assert.ok(worstChord > 1, `the old placement was ${worstChord} m off`);
});

test('the three sections of a driven tram follow the curve where a rigid one cuts it', () => {
    const graph = buildDriverGraph([{ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: geo } }]);
    const driver = createDriverState({ edgeId: graph.edges[0].id, t: 0, direction: 1 }, 0);
    let [worst, worstRigid, sharpest] = [0, 0, 0];
    for (let i = 0; i < 60 * 13; i++) {
        driver.speed = 8;
        driverStep(driver, graph, null, 1 / 60);
        const pose = computeDriverPose(driver, graph, { bogieBaseM: TRAM_BOGIE_BASE_M });
        const at = geoToLocal(pose.lon, pose.lat, LON, LAT);
        if (at.x < 12 || at.z > R + 28) continue;
        const bodies = bend => tramSectionBodies(at, pose.headingDeg * Math.PI / 180, bend, { widthM: 2.4, heightM: 3.3 });
        const middleOff = bend => Math.max(...bodies(bend).map(body => offTrack([body.x, body.z])));
        worst = Math.max(worst, middleOff(pose.bend));
        worstRigid = Math.max(worstRigid, middleOff(STRAIGHT));
        sharpest = Math.max(sharpest, Math.abs(pose.bend.frontDeg));
        const [front, middle, rear] = bodies(pose.bend);
        for (const [a, b] of [[front, middle], [middle, rear]]) {
            const joint = Math.hypot(a.x - a.fwdX * a.lengthM / 2 - b.x - b.fwdX * b.lengthM / 2, a.z - a.fwdZ * a.lengthM / 2 - b.z - b.fwdZ * b.lengthM / 2);
            assert.ok(joint < 0.08, `the joint opens ${joint} m`);
        }
    }
    assert.ok(worst < 0.35 && worstRigid > 1.2, `${worst} m off, a rigid one ${worstRigid} m`);
    assert.ok(sharpest > 18 && sharpest < 25, `${sharpest} degrees`);
});

test('a bend is measured from the heading of the tram, across north too, and turns round with it', () => {
    assert.deepEqual(tramBend(355, 10, 340), { frontDeg: 15, rearDeg: -15 });
    assert.equal(tramBend(0, 90, 0).frontDeg, 26, 'no further than the bellows fold');
    assert.deepEqual(reversedBend({ frontDeg: 15, rearDeg: -15 }), { frontDeg: -15, rearDeg: 15 });
});

test('an ambient rigid tram does the same along its path', () => {
    const cumulativeM = [0];
    for (let i = 1; i < curve.length; i++) cumulativeM.push(cumulativeM[i - 1] + Math.hypot(curve[i][0] - curve[i - 1][0], curve[i][1] - curve[i - 1][1]));
    const path = { points: curve.map(([x, z], i) => ({ x, z, lon: geo[i][0], lat: geo[i][1] })), cumulativeM, lengthM: cumulativeM.at(-1) };
    for (let d = 10; d < path.lengthM - 10; d += 1) {
        for (const at of bogies(sampleGtaAmbientTramPath(path, d, TRAM_BOGIE_BASE_M))) assert.ok(offTrack(at) < 0.1);
    }
    const end = sampleGtaAmbientTramPath(path, path.lengthM, TRAM_BOGIE_BASE_M);
    assert.ok(Math.hypot(end.x - 60, end.z - 60) < 0.01 && Math.abs(end.headingDeg - 180) < 0.01, JSON.stringify(end));
    const plain = sampleGtaAmbientTramPath(path, 20);
    assert.deepEqual([plain.x, plain.z, plain.headingDeg], [20, 0, 90]);
});

const straight = (x0, x1, next) => ({ pts: Float32Array.from([x0, 0, x1, 0]), cum: Float32Array.from([0, x1 - x0]), total: x1 - x0, next });
// 0 → 1 → 2 → 3 along x, with 4 joining 2 at a right angle.
const edges = [straight(0, 40, [1]), straight(40, 46, [2]), straight(46, 52, [3]), straight(52, 90, []),
    { pts: Float32Array.from([46, -30, 46, 0]), cum: Float32Array.from([0, 30]), total: 30, next: [2] }];
const incoming = incomingEdges(edges);
const xs = (trail, distM, lengthM) => {
    const out = { x: 0, z: 0, tx: 1, tz: 0 };
    return Array.from({ length: lengthM / 4 + 1 }, (_, i) => (sampleTramTrail(edges, trail, distM - i * 4, out), [out.x, out.z]));
};

test('the rear sections lie along several short stretches instead of piling up', () => {
    const trail = followTramTrail(null, { edges, incoming, edgeIdx: 3, prevEdgeIdx: 2, distM: 2, lengthM: 32 });
    assert.deepEqual(trail, [3, 2, 1, 0]);
    assert.deepEqual(xs(trail, 2, 32), Array.from({ length: 9 }, (_, i) => [54 - i * 4, 0]));
});

test('the trail remembers the branch the tram came over', () => {
    let trail = followTramTrail(null, { edges, incoming, edgeIdx: 4, distM: 29, lengthM: 20 });
    trail = followTramTrail(trail, { edges, incoming, edgeIdx: 2, prevEdgeIdx: 4, distM: 5, lengthM: 20 });
    trail = followTramTrail(trail, { edges, incoming, edgeIdx: 3, prevEdgeIdx: 2, distM: 2, lengthM: 20 });
    assert.deepEqual(trail, [3, 2, 4]);
    assert.deepEqual(followTramTrail(trail, { edges, incoming, edgeIdx: 2, distM: 5, lengthM: 20 }), [2, 4], 'backing up');
    assert.deepEqual(followTramTrail(trail, { edges, incoming, edgeIdx: 0, distM: 30, lengthM: 20 }), [0], 'placed elsewhere');
});

test('a tram longer than the network behind it stands straight on', () => {
    const trail = followTramTrail(null, { edges, incoming, edgeIdx: 0, distM: 8, lengthM: 32 });
    assert.deepEqual(xs(trail, 8, 32).at(-1), [-24, 0]);
});

test('a gap in the ground at the end of a bridge does not drop the tram', () => {
    const rising = [-4, -3, -2, -1, 0, 1, 2, 3, 4].map(m => [m, 100 + m * 0.05]);
    assert.ok(Math.abs(evenedHeight(rising, 4) - 100) < 1e-9);
    const gap = rising.map(([m, y]) => [m, m >= 2 ? y - 5 : y]);
    assert.ok(Math.abs(evenedHeight(gap, 4) - 100) < 0.05);
    assert.equal(evenedHeight([[0, null]], 0), null);
});
