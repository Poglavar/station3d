import test from 'node:test';
import assert from 'node:assert/strict';

import { placeOnBogies, vehicleSweptByTram } from '../core/tram-placement.js';

const LENGTH_M = 20.8;

// 40 m straight along +x, then a curve of radius 25 m to the right (+z).
const RADIUS_M = 25;
function track(distM, out) {
    if (distM <= 40) return Object.assign(out, { x: distM, z: 0, tx: 1, tz: 0 });
    const a = (distM - 40) / RADIUS_M;
    return Object.assign(out, {
        x: 40 + RADIUS_M * Math.sin(a), z: RADIUS_M * (1 - Math.cos(a)), tx: Math.cos(a), tz: Math.sin(a),
    });
}

function offTrackM(point) {
    let best = Infinity;
    for (let d = 0; d < 90; d += 0.1) {
        const at = track(d, {});
        best = Math.min(best, Math.hypot(at.x - point.x, at.z - point.z));
    }
    return best;
}

const ends = at => [1, -1].map(side => ({
    x: at.x + at.fwdX * side * LENGTH_M * 0.5, z: at.z + at.fwdZ * side * LENGTH_M * 0.5,
}));

test('on straight track a tram reaches from its nose back to its tail', () => {
    const [nose, tail] = ends(placeOnBogies(LENGTH_M, 30 - LENGTH_M * 0.5, track));
    assert.ok(Math.abs(nose.x - 30) < 1e-9 && Math.abs(tail.x - (30 - LENGTH_M)) < 1e-9);
});

test('in a curve no part of a tram leaves the track by more than about a metre', () => {
    for (let nose = 40; nose <= 80; nose += 2) {
        const at = placeOnBogies(LENGTH_M, nose - LENGTH_M * 0.5, track);
        for (const point of [...ends(at), at]) assert.ok(offTrackM(point) < 1.6, `nose at ${nose} m`);
    }
});

test('a tram whose track behind is unknown keeps its length and its nose in place', () => {
    const at = placeOnBogies(LENGTH_M, 0, (distM, out) => track(Math.max(-3, distM), out));
    assert.ok(Math.abs(ends(at)[0].x - LENGTH_M * 0.5) < 1e-9);
});

test('a tram sees a vehicle that a section behind its nose would hit in a curve', () => {
    // The nose is well into the curve; the last section is still on the straight.
    const tram = {
        noseM: 62, aheadM: 9.6, widthM: 2.42, couplingGapM: 0.4, y: 0, sampleTrack: track,
        sections: [{ lengthM: 7.5 }, { lengthM: 9 }, { lengthM: 7.5 }],
    };
    const at = (id, x, z) => ({ id, x, y: 0, z, fwdX: 0, fwdZ: 1, lengthM: 4.5, widthM: 1.8, heightM: 1.5 });
    const swept = vehicles => vehicleSweptByTram(tram, vehicles)?.id ?? null;
    assert.equal(swept([at('inside', 44, 4.2)]), 'inside', 'its nose reaches over the inner edge of the curve');
    assert.equal(swept([at('clear', 46, 7)]), null);
    assert.equal(swept([at('behind', 20, 0)]), null, 'the tail has passed it');
    assert.equal(swept([at('touching', 46, 1)]), null, 'standing still would not undo a touch');
});
