// A height the payload does not carry must stay unknown: it is never a measured 0 m.
import test from 'node:test';
import assert from 'node:assert/strict';

import { buildingFootprintVerticalExtent } from '../core/walk-building-collision.js';
import { buildPlannerStationClearanceVolumes } from '../world/planner-station-layout.js';

// A terrain reference anchored 120 m above the vertical datum.
const absoluteToSceneY = heightM => heightM - 120;

test('a far building without a surveyed ground keeps an unknown base', () => {
    const extent = buildingFootprintVerticalExtent(
        { ground_z_m: null, ridge_height_m: 30 },
        absoluteToSceneY,
    );
    assert.deepEqual(extent, { baseY: null, heightM: 30, topY: null },
        'a null ground is not 0 m above the datum, which would bury the walls 120 m down');
});

test('a far building with a surveyed ground stands on it', () => {
    assert.deepEqual(
        buildingFootprintVerticalExtent({ ground_z_m: 125.5, height: 12 }, absoluteToSceneY),
        { baseY: 5.5, heightM: 12, topY: 17.5 },
    );
    assert.deepEqual(
        buildingFootprintVerticalExtent({ ground_z_m: '125.5', eave_height_m: 9 }, absoluteToSceneY),
        { baseY: 5.5, heightM: 9, topY: 14.5 },
    );
});

test('without a terrain reference the world is flat and every base is 0', () => {
    assert.deepEqual(
        buildingFootprintVerticalExtent({ ground_z_m: null, height: 12 }),
        { baseY: 0, heightM: 12, topY: 12 },
    );
    assert.deepEqual(
        buildingFootprintVerticalExtent({}),
        { baseY: 0, heightM: null, topY: null },
    );
});

test('a planner stop with a null elevation is placed by its level, like one with none', () => {
    const lat0 = 45.8;
    const lon0 = 16.0;
    const degPerMetre = 1 / (111320 * Math.cos(lat0 * Math.PI / 180));
    // One track: at grade for 100 m, a short ramp, then 10 m below from 104 m on.
    const features = [{
        type: 'Feature',
        properties: { trackId: 't1' },
        geometry: {
            type: 'LineString',
            coordinates: [
                [lon0, lat0, 0],
                [lon0 + 100 * degPerMetre, lat0, 0],
                [lon0 + 104 * degPerMetre, lat0, -10],
                [lon0 + 300 * degPerMetre, lat0, -10],
            ],
        },
    }];
    const volumesFor = elevM => buildPlannerStationClearanceVolumes(
        [{ stopId: 's', trackId: 't1', level: -1, elevM, lng: lon0 + 100.5 * degPerMetre, lat: lat0 }],
        features,
        lat0,
        lon0,
    );
    const absent = volumesFor(undefined);
    assert.ok(absent.length > 0, 'the stop produces a clearance volume at all');
    assert.deepEqual(volumesFor(null), absent);
});
