// A tram driven by hand along a planner line rides its running track, not the
// line's axis between the two tracks.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { geoToLocal } from '../core/math.js';
import { ridingTrackCenterOffsetM } from '../core/planner-station-flare.js';
import { getTrackCenterSpacingMeters } from '../world/tram-trackbed-dimensions.js';

globalThis.window ??= globalThis; // buildDriverGraph reads window.TramSwitchUtils
const { buildDriverGraph, computeDriverPose, driverStep, createDriverState } = await import('../modes/driver.js');

const LAT = 45.73;
const LON = 16.0;
const features = (properties) => [{ type: 'Feature', properties, geometry: { type: 'LineString',
    coordinates: [[LON, LAT], [LON + 0.001, LAT], [LON + 0.002, LAT + 0.0003]] } }];
const ride = (properties) => {
    const tracks = features(properties);
    const graph = buildDriverGraph(tracks);
    return { graph, ridingOffsetM: (edge) => ridingTrackCenterOffsetM(tracks[edge.lineIdx].properties, 0, 0, []) };
};
const local = (pose) => geoToLocal(pose.lon, pose.lat, LON, LAT);
const at = (graph, direction) => ({ edgeId: graph.edges[0].id, t: 0.5, direction, speed: 0 });

test('on a double track each direction rides its own right-hand track', () => {
    const properties = { trackType: 'g1000', trackCount: 2 };
    const { graph, ridingOffsetM } = ride(properties);
    const half = getTrackCenterSpacingMeters(properties) / 2;
    // Scene z grows southwards: right of an eastbound heading is south.
    const east = local(computeDriverPose(at(graph, 1), graph, { ridingOffsetM, chordHeadingM: 8 })).z;
    const west = local(computeDriverPose(at(graph, -1), graph, { ridingOffsetM, chordHeadingM: 8 })).z;
    assert.ok(half > 1);
    assert.ok(Math.abs(east - half) < 0.02, `eastbound ${east}, expected ${half}`);
    assert.ok(Math.abs(west + half) < 0.02, `westbound ${west}, expected ${-half}`);
});

test('a single track is ridden on its line', () => {
    const { graph, ridingOffsetM } = ride({ trackType: 'g1000', trackCount: 1 });
    assert.ok(Math.abs(local(computeDriverPose(at(graph, 1), graph, { ridingOffsetM })).z) < 1e-6);
});

test('the ride stays continuous through a bend, and backing up does not change tracks', () => {
    const { graph, ridingOffsetM } = ride({ trackType: 'g1000', trackCount: 2 });
    const options = { ridingOffsetM, chordHeadingM: 8 };
    const driver = createDriverState({ edgeId: graph.edges[0].id, t: 0.9, direction: 1 }, 0);
    for (const [speed, seconds] of [[8, 3], [-3, 6]]) {
        let last = local(computeDriverPose(driver, graph, options));
        for (let i = 0; i < seconds * 60; i++) {
            driver.speed = speed;
            driverStep(driver, graph, null, 1 / 60);
            const now = local(computeDriverPose(driver, graph, options));
            const moved = Math.hypot(now.x - last.x, now.z - last.z);
            assert.ok(moved < 0.3, `jumped ${moved} m in one frame at ${speed} m/s`);
            last = now;
        }
    }
});
