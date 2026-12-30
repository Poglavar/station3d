import test from 'node:test';
import assert from 'node:assert/strict';

import { TramCrossings, tramStopSpeedLimitMps } from '../core/tram-crossings.js';

// Straight 200 m tracks: three lines that cross each other in a small triangle.
const line = (x, z, headingDeg) => {
    const a = headingDeg * Math.PI / 180;
    const tx = Math.cos(a), tz = Math.sin(a);
    return { total: 200, x: x - tx * 100, z: z - tz * 100, tx, tz };
};
const at = (edge, s) => ({ x: edge.x + edge.tx * s, z: edge.z + edge.tz * s, tx: edge.tx, tz: edge.tz });
const LENGTH_M = 32;

function place(tram, edges) {
    const head = at(edges[tram.edge], tram.dist);
    const tail = at(edges[tram.edge], tram.dist - LENGTH_M);
    Object.assign(tram, { headX: head.x, headZ: head.z, tailX: tail.x, tailZ: tail.z });
}
const makeTram = (id, edge, dist, edges, curSpeed = 8) => {
    const tram = { id, edge, dist, travelledM: 0, curSpeed, totalLength: LENGTH_M, placed: true };
    place(tram, edges);
    return tram;
};

test('trams on three mutually crossing lines all get through without touching', () => {
    const edges = [line(0, 0, 0), line(6, 6, 60), line(-6, 6, 120)];
    const crossings = new TramCrossings(edges, at);
    const trams = edges.map((_, i) => makeTram(i, i, 55, edges));
    for (let step = 0; step < 2400; step += 1) {
        for (const tram of trams) {
            const holdM = crossings.distanceToHold(tram, [tram.edge], trams, step * 0.05);
            const target = Math.min(8, tramStopSpeedLimitMps(holdM));
            tram.curSpeed = target < tram.curSpeed ? Math.max(target, tram.curSpeed - 0.13) : Math.min(target, tram.curSpeed + 0.07);
            const moved = Math.min(tram.curSpeed * 0.05, 200 - tram.dist);
            tram.dist += moved; tram.travelledM += moved;
            place(tram, edges);
        }
        for (const a of trams) for (const b of trams) {
            if (a.id >= b.id) continue;
            for (let s = 0; s <= LENGTH_M; s += 1) for (let q = 0; q <= LENGTH_M; q += 1) {
                const p = at(edges[a.edge], a.dist - s), o = at(edges[b.edge], b.dist - q);
                assert.ok(Math.hypot(p.x - o.x, p.z - o.z) > 2.4, `trams ${a.id} and ${b.id} met`);
            }
        }
    }
    assert.deepEqual(trams.map(tram => tram.dist > 199), [true, true, true]);
});

test('a tram waits when its full length would not fit beyond the crossing', () => {
    const edges = [line(0, 0, 0), line(0, 0, 90)];
    const crossings = new TramCrossings(edges, at);
    const ego = makeTram(0, 0, 90, edges);
    const standing = makeTram(1, 0, 145, edges, 0);
    assert.ok(crossings.distanceToHold(ego, [0], [ego, standing], 0) < 10);
    standing.dist = 190; place(standing, edges);
    assert.equal(crossings.distanceToHold(ego, [0], [ego, standing], 0), Infinity);
});

test('parallel tracks are no crossing and a claim ends once the tail is clear', () => {
    const parallel = [line(0, 0, 0), line(0, 3.1, 180)];
    assert.equal(new TramCrossings(parallel, at).standsOnCrossing([0], 100, LENGTH_M), false);
    const edges = [line(0, 0, 0), line(0, 0, 90)];
    const crossings = new TramCrossings(edges, at);
    assert.equal(crossings.standsOnCrossing([0], 110, LENGTH_M), true);
    const first = makeTram(0, 0, 92, edges), second = makeTram(1, 1, 92, edges);
    const both = [first, second];
    assert.equal(crossings.distanceToHold(first, [0], both, 0), Infinity);
    assert.ok(crossings.distanceToHold(second, [1], both, 0) < 8);
    first.dist = 140; first.travelledM = 48; place(first, edges);
    crossings.distanceToHold(first, [0], both, 0);
    assert.equal(crossings.distanceToHold(second, [1], both, 0), Infinity);
});

test('a tram that has waited long goes before a newcomer', () => {
    const edges = [line(0, 0, 0), line(0, 0, 90)];
    const crossings = new TramCrossings(edges, at);
    const first = makeTram(0, 0, 92, edges), patient = makeTram(1, 1, 92, edges, 0);
    const newcomer = makeTram(2, 0, 60, edges);
    crossings.distanceToHold(first, [0], [first, patient], 0);
    assert.ok(crossings.distanceToHold(patient, [1], [first, patient], 0) < 8);
    crossings.release(first.id);
    newcomer.dist = 92; place(newcomer, edges);
    assert.ok(crossings.distanceToHold(newcomer, [0], [patient, newcomer], 30) < 8);
    assert.equal(crossings.distanceToHold(patient, [1], [patient, newcomer], 30), Infinity);
});

test('a tram that has been given a crossing has it while it stands, and not before', () => {
    const edges = [line(0, 0, 0), line(0, 0, 90)];
    const crossings = new TramCrossings(edges, at);
    const tram = makeTram(0, 0, 60, edges, 0);
    crossings.distanceToHold(tram, [0], [tram], 0);
    assert.equal(crossings.claimedAheadM(tram), 0, 'still far from the crossing');
    tram.dist = 92;
    crossings.distanceToHold(tram, [0], [tram], 0);
    const aheadM = crossings.claimedAheadM(tram);
    assert.ok(aheadM > 5 && aheadM < 20, `${aheadM} m`);
    tram.travelledM += aheadM + 1;
    assert.equal(crossings.claimedAheadM(tram), 0, 'the nose is past it');
});

test('trams on tracks that join take turns, and the length of the first decides when the next may go', () => {
    // Two tracks side by side that run into the same one.
    const edges = [
        { ...line(0, 0, 0), next: [2] },
        { ...line(0, 24, -14), next: [2] },
        { ...line(200, 0, 0), next: [] },
    ];
    const goAheadAtM = lengthM => {
        const crossings = new TramCrossings(edges, at);
        const first = { ...makeTram(0, 0, 170, edges), totalLength: lengthM };
        const second = makeTram(1, 1, 180, edges, 4);
        const both = [first, second];
        for (let movedM = 0; movedM < 80; movedM += 1) {
            first.travelledM = movedM;
            const route = first.dist + movedM < 200 ? [0, 2] : [2];
            const tram = { ...first, dist: route[0] ? first.dist + movedM - 200 : first.dist + movedM };
            tram.headX = 70 + movedM; tram.tailX = tram.headX - lengthM; tram.headZ = tram.tailZ = 0;
            crossings.distanceToHold(tram, route, [tram, second], 0);
            if (crossings.distanceToHold(second, [1, 2], [tram, second], 0) === Infinity) return movedM;
        }
        return Infinity;
    };
    const short = goAheadAtM(20), long = goAheadAtM(33);
    assert.ok(short > 10, `the second one waits: ${short}`);
    assert.ok(long >= short + 12, `a longer one holds it longer: ${short} and ${long}`);
    assert.ok(long < 80);
});

test('a tram stays before a crossing that one on a timetable is about to take', () => {
    const edges = [line(0, 0, 0), line(0, 0, 90)];
    const holdM = (noseM, curSpeed) => {
        const crossings = new TramCrossings(edges, at);
        const ego = makeTram(0, 0, 92, edges);
        const scheduled = { ...makeTram('scheduled', 1, noseM, edges, curSpeed), takesNoTurns: true };
        return crossings.distanceToHold(ego, [0], [ego, scheduled], 0);
    };
    assert.ok(holdM(70, 9) < 8, 'it comes');
    assert.equal(holdM(70, 0), Infinity, 'it stands well before the crossing');
    assert.equal(holdM(145, 9), Infinity, 'it has passed');
});
