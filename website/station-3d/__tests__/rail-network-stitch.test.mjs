// Verifies planned/imported tracks stitch onto existing OSM rail networks ONLY
// where a surface-level, gauge-compatible endpoint actually connects, and stay
// isolated when unconnected.
import assert from 'node:assert/strict';
import test from 'node:test';

import { stitchConnectedNetworkTracks } from '../core/rail-network-stitch.js';

globalThis.window ??= globalThis;
const {
    buildDriverGraph,
    createDriverState,
    driverStep,
    isAtForwardDeadEnd,
} = await import('../modes/driver.js');

function line(coordinates, properties = {}) {
    return {
        type: 'Feature',
        properties,
        geometry: { type: 'LineString', coordinates },
    };
}

// East-west OSM tram line at lat 45.77000 from lon 15.98000 to 15.98400 (~310 m).
const osmTram = line(
    [[15.98000, 45.77000], [15.98200, 45.77000], [15.98400, 45.77000]],
    { railway: 'tram', gauge: '1000', osmId: '1001' },
);

test('a planned tram track snapped mid-segment onto OSM splits and drives seamlessly onto OSM', () => {
    // Planned track runs east into the midpoint of osmTram's first segment (15.98100, 45.77000).
    const planned = line(
        [[15.97900, 45.76990, 0], [15.98050, 45.76998, 0], [15.98100, 45.77000, 0]],
        { source: 'user-line', trackId: 123, trackType: 'g1000', trackCount: 2 },
    );
    const stitched = stitchConnectedNetworkTracks([planned], [osmTram]);
    assert.equal(stitched.connected, true);
    assert.equal(stitched.networkFeatureCount, 1);
    assert.equal(stitched.junctionKeys.size, 1);

    const graph = buildDriverGraph(stitched.features, { freeSwitchNodeKeys: stitched.junctionKeys });
    const startEdge = graph.edges.find(e => e.lineIdx === 0);
    const ds = createDriverState({ edgeId: startEdge.id, direction: 1, t: 0 }, 10);
    ds.throttle = 0.4;
    ds.throttleTarget = 0.4;

    // Drive east across the planned track and onto the OSM tram track past lon 15.9815.
    let crossedIntoOsm = false;
    for (let i = 0; i < 60 * 30; i += 1) {
        driverStep(ds, graph, null, 1 / 60);
        const edge = graph.edges[ds.edgeId];
        if (edge.lineIdx === 1 && Math.max(edge.lng1, edge.lng2) > 15.9815) {
            crossedIntoOsm = true;
            break;
        }
    }
    assert.equal(crossedIntoOsm, true, 'expected driver to continue from planned track onto OSM');
});

test('an unconnected planned track ending nearby or parallel does NOT stitch onto OSM', () => {
    // Ends ~2.5 m south of osmTram (parallel track spacing, not snapped).
    const parallel = line(
        [[15.97900, 45.769977, 0], [15.98100, 45.769977, 0]],
        { source: 'user-line', trackId: 161, trackType: 'g1000', trackCount: 2 },
    );
    const resParallel = stitchConnectedNetworkTracks([parallel], [osmTram]);
    assert.equal(resParallel.connected, false);
    assert.equal(resParallel.networkFeatureCount, 0);
    assert.equal(resParallel.features.length, 1);

    // Ends ~3 m west of osmTram's start vertex (short of the network).
    const shortEnd = line(
        [[15.97800, 45.77000, 0], [15.97996, 45.77000, 0]],
        { source: 'user-line', trackId: 162, trackType: 'g1000' },
    );
    const resShort = stitchConnectedNetworkTracks([shortEnd], [osmTram]);
    assert.equal(resShort.connected, false);

    // Crosses osmTram perpendicularly (90 deg) without a turnout.
    const perp = line(
        [[15.98100, 45.76900, 0], [15.98100, 45.77000, 0]],
        { source: 'user-line', trackId: 163, trackType: 'g1000' },
    );
    const resPerp = stitchConnectedNetworkTracks([perp], [osmTram]);
    assert.equal(resPerp.connected, false);
});

test('underground, elevated, and incompatible-gauge endpoints never connect to surface OSM trams', () => {
    const underground = line(
        [[15.98000, 45.77000, -10], [15.98100, 45.77000, -10]],
        { source: 'user-line', trackId: 10, trackType: 'g1000' },
    );
    assert.equal(stitchConnectedNetworkTracks([underground], [osmTram]).connected, false);

    const explicitNonSurface = line(
        [[15.98000, 45.77000, 120], [15.98100, 45.77000, 120]],
        {
            source: 'user-line',
            trackId: 11,
            trackType: 'g1000',
            elevationMode: 'absolute',
            elevationDatum: 'EVRF2000',
            connectableEndpoints: { start: false, end: false },
        },
    );
    assert.equal(stitchConnectedNetworkTracks([explicitNonSurface], [osmTram]).connected, false);

    const heavyRail = line(
        [[15.98000, 45.77000, 0], [15.98100, 45.77000, 0]],
        { source: 'user-line', trackId: 12, trackType: 'g1435' },
    );
    assert.equal(stitchConnectedNetworkTracks([heavyRail], [osmTram]).connected, false);

    const monorail = line(
        [[15.98000, 45.77000, 0], [15.98100, 45.77000, 0]],
        { source: 'user-line', trackId: 13, trackType: 'monorail' },
    );
    assert.equal(stitchConnectedNetworkTracks([monorail], [osmTram]).connected, false);
});

test('splitting an OSM segment remaps adjacent switch rules and allows manual turns at the new junction', () => {
    // Existing OSM switch at (45.77000, 15.98200) branching east and northeast.
    const osmMain = line(
        [[15.98000, 45.77000], [15.98200, 45.77000], [15.98400, 45.77000]],
        { railway: 'tram', gauge: '1000' },
    );
    const osmBranch = line(
        [[15.98200, 45.77000], [15.98350, 45.77060]],
        { railway: 'tram', gauge: '1000' },
    );
    const key = (lat, lng) => `${lat.toFixed(7)},${lng.toFixed(7)}`;
    const switchKey = key(45.77000, 15.98200);
    const oldWestKey = key(45.77000, 15.98000);
    const eastKey = key(45.77000, 15.98400);
    const neKey = key(45.77060, 15.98350);
    const rules = {
        version: 1,
        switches: {
            [switchKey]: {
                [oldWestKey]: [eastKey, neKey],
            },
        },
    };

    const planned = line(
        [[15.97950, 45.76990, 0], [15.98100, 45.77000, 0]],
        { source: 'user-line', trackId: 55, trackType: 'g1000' },
    );
    const stitched = stitchConnectedNetworkTracks([planned], [osmMain, osmBranch], {
        switchRules: rules,
    });
    assert.equal(stitched.connected, true);
    const newSplitKey = key(45.77000, 15.98100);
    assert.deepEqual(stitched.switchRules.switches[switchKey][newSplitKey], [eastKey, neKey]);
    // Input rules object must not be mutated.
    assert.ok(Object.hasOwn(rules.switches[switchKey], oldWestKey));

    // Driving from planned track through the remapped OSM switch with 'left' armed takes the NE branch.
    const graph = buildDriverGraph(stitched.features, { freeSwitchNodeKeys: stitched.junctionKeys });
    const startEdge = graph.edges.find(e => e.lineIdx === 0);
    const ds = createDriverState({ edgeId: startEdge.id, direction: 1, t: 0.5 }, 10);
    ds.throttle = 0.4;
    ds.throttleTarget = 0.4;
    ds.armedTurn = 'left';

    let reachedBranch = false;
    for (let i = 0; i < 60 * 35; i += 1) {
        driverStep(ds, graph, stitched.switchRules, 1 / 60);
        if (graph.edges[ds.edgeId].lineIdx === 2) {
            reachedBranch = true;
            break;
        }
    }
    assert.equal(reachedBranch, true, 'expected remapped OSM switch rule to allow left turn onto NE branch');
    assert.equal(isAtForwardDeadEnd(ds, graph, stitched.switchRules), false);
});
