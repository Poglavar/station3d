// Verifies the common Station3D smoothing policy distinguishes mainline rail
// from tram/light-rail geometry instead of keying off the active vehicle.

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import { runInNewContext } from 'node:vm';
import { smoothRailTrackFeatures } from '../world/rail-track-smoothing.js';
import { junctionEndpointSteps, applyJunctionEndpointLifts } from '../world/junction-lifts.js';

const cabSource = await readFile(new URL('../modes/cab.js', import.meta.url), 'utf8');
const railsSource = await readFile(new URL('../world/rails.js', import.meta.url), 'utf8');
const scenarioRunnerSource = await readFile(
    new URL('../debug/scenario-runner.js', import.meta.url),
    'utf8',
);

function gentleBend(properties) {
    return {
        type: 'Feature',
        properties,
        geometry: {
            type: 'LineString',
            coordinates: [
                [15.00000, 44.00000, 500],
                [15.00025, 44.00000, 500],
                [15.00050, 44.00000, 500],
                [15.00075, 44.00000, 500],
                [15.00100, 44.00001, 500],
                [15.00125, 44.00002, 500],
                [15.00150, 44.00003, 500],
            ],
        },
    };
}

test('continuations, forks and terminal endpoints share one resumable rail index', () => {
    const make = (startKey, endKey, sortKey, px, angle) => ({
        startKey, endKey, sortKey, px, pz: 0, angle, yStart: 2, yEnd: 2,
    });
    const input = [
        make('terminal', 'pair', '1', 1, 0), make('fork', 'pair', '2', -1, 0),
        make('fork', 'other', '3', 1, 0), make('end', 'fork', '4', 1, 0),
    ];
    let clock = 0;
    const context = {
        performance: { now: () => (clock += .7) }, junctionEndpointSteps: (segments, step, options) => (
            junctionEndpointSteps(segments, step, { ...options, now: () => (clock += .7) })
        ),
        TRACKBED_JUNCTION_Y_STEP: .001,
        canonicalizeStructuralTramCorridors: segments => segments,
        recordLayerFrameMs() {},
        markTerrainEvidenceIncomplete(segments, evidence) { segments.missing = evidence.missingChordCount; return segments; },
    };
    runInNewContext(railsSource.slice(railsSource.indexOf('const TRACK_JOIN_MITER_LIMIT ='),
        railsSource.indexOf('function getUncoveredSwitchMarkerGeo('))
        + railsSource.slice(railsSource.indexOf('function setRailEndpointJoin('),
            railsSource.indexOf('export function computeRailTrackbedSegments(')), context);
    const options = { terrainEvidenceMissingChordCount: 3 };
    const streamed = context.finalizeRailTrackbedSteps(structuredClone(input), options);
    const stages = [];
    let item;
    while (!(item = streamed.next()).done) stages.push(item.value.phase);
    assert.deepEqual([...new Set(stages)], ['corridors', 'endpoint-index', 'junctions']);
    const result = item.value;
    assert.deepEqual(result, context.finalizeComputedRailTrackbedSegments(structuredClone(input), options));
    assert.equal(result.missing, 3);
    assert.equal(result[0].endJoinX, 1);
    assert.equal(result[1].endJoinX, -1, 'reversed way keeps its own normal');
    assert.equal(result[0].startJoinX, undefined, 'terminal');
    assert.equal(result[1].startJoinX, undefined, 'fork');
    assert.deepEqual(result.map(s => [s.yStart, s.yEnd]), [[2, 2], [2, 2], [2.001, 2], [2, 1.999]]);
    const lifted = applyJunctionEndpointLifts(structuredClone(input), .001);
    for (const [i, segment] of result.entries()) {
        assert.equal(segment._railBaseYStart, 2);
        assert.equal(segment._railBaseYEnd, 2);
        assert.equal(segment.yStart, lifted[i].yStart);
        assert.equal(segment.yEnd, lifted[i].yEnd);
    }
});

test('gentle heavy-rail survey chords are rounded throughout Station3D', () => {
    const feature = gentleBend({ railway: 'rail', gauge: 1435 });
    const [smoothed] = smoothRailTrackFeatures([feature]);
    assert.ok(smoothed.geometry.coordinates.length > feature.geometry.coordinates.length);
});

test('the same gentle bend remains untouched for tram and light rail', () => {
    for (const properties of [
        { railway: 'tram', gauge: 1435 },
        { railway: 'light_rail', gauge: 1435 },
        { railMode: 'tram', trackType: 'g1000' },
    ]) {
        const feature = gentleBend(properties);
        const [smoothed] = smoothRailTrackFeatures([feature]);
        assert.equal(smoothed, feature);
    }
});

test('the shared policy covers streamed rails, supplied rides and scenarios', () => {
    assert.match(cabSource, /smoothRailTrackFeatures\(\(options && options\.otherTracks\)/);
    assert.match(cabSource, /smoothRailTrackFeatures\(options\.driverTracks\)/);
    assert.match(railsSource, /smoothRailTrackFeatures\(streamed\)/);
    assert.match(scenarioRunnerSource, /smoothRailTrackFeatures\(/);
});
