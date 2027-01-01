// Invented lamps, signs and bins must not stand in a road or on a tram track.
import test from 'node:test';
import assert from 'node:assert/strict';
import { hasRoomForPost, standLampsBesideRoads, withTramTracks } from '../core/baked-roadside.js';

// Two carriageways side by side (x 0-6 and 6-12), pavement from 12 to 15, a house from 15 on.
const street = {
    groundAt: x => (x < 0 || x > 12 ? { kind: 'sidewalk', y: 0.12 } : { kind: 'asphalt', y: 0 }),
    roofYAt: x => (x > 15 ? 9 : null),
};
const arm = Math.PI; // points to -x, over the lamp's own road

test('a lamp in the neighbouring carriageway moves back to the pavement', () => {
    const [x, y, z] = standLampsBesideRoads(Float32Array.from([9, 0.12, 5, arm]), street);
    assert.ok(x > 12 && x < 13, `stands at ${x}`);
    assert.ok(Math.abs(y - 0.12) < 1e-6 && Math.abs(z - 5) < 1e-3);
});

test('a lamp with no pavement within reach is left out, one at the kerb stays', () => {
    assert.equal(standLampsBesideRoads(Float32Array.from([6.5, 0, 5, arm]), street).length, 0);
    const kerb = Float32Array.from([11.8, 0.12, 5, arm]);
    assert.deepEqual([...standLampsBesideRoads(kerb, street)], [...kerb]);
});

test('a lamp is not pushed into a house', () => {
    const narrow = { ...street, roofYAt: x => (x > 12 ? 9 : null) };
    assert.equal(standLampsBesideRoads(Float32Array.from([10, 0, 5, arm]), narrow).length, 0);
});

test('signs and bins keep off the road and the edge of a track', () => {
    assert.equal(hasRoomForPost(street, 5, 0), false);
    assert.equal(hasRoomForPost(street, 13, 0), true);
    const track = { groundAt: x => ({ kind: x < 0 ? 'rail' : 'sidewalk', y: 0 }) };
    assert.equal(hasRoomForPost(track, 0.5, 0), false);
    assert.equal(hasRoomForPost(track, 1.5, 0), true);
});

test('a track laid over pavement counts as track', () => {
    const paved = { groundAt: () => ({ kind: 'sidewalk', y: 0 }), roofYAt: () => null };
    const decoded = {
        spanX: 20, spanZ: 20,
        surfaces: [{ kind: 'tramBed', positions: [8, 0, 0, 11, 0, 0, 11, 0, 20, 8, 0, 20], indices: [0, 1, 2, 0, 2, 3] }],
    };
    const roadside = withTramTracks(decoded, paved, 100, 200);
    assert.equal(hasRoomForPost(roadside, 109.5, 210), false);
    assert.equal(hasRoomForPost(roadside, 111.5, 210), false, 'a tram is wider than its rails');
    assert.equal(hasRoomForPost(roadside, 112.5, 210), true);
    const [x] = standLampsBesideRoads(Float32Array.from([9.5, 0, 10, Math.PI]), roadside, 100, 200);
    assert.ok(x > 11.7 && x < 12.5, `clear of a passing tram, at ${x}`);
});
