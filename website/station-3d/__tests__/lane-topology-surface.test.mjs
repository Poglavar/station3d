import assert from 'node:assert/strict';
import test from 'node:test';
import {
    compileBakedCityTile,
} from '../core/baked-city-builder.js';
import {
    decodeBakedCityTile,
    PROP_KINDS,
    tileBoundsGeo,
} from '../core/baked-city-tile.js';
import {
    buildTopologyCurbFeatures,
    buildTopologyRoadSurfaceFeatures,
    compileLaneTopologyGeometry,
    decodeLaneTopologyTileBody,
    getLaneTopologyEndpoint,
} from '../core/lane-topology-surface.js';
import { localToGeo } from '../core/math.js';

function meterPoint(eastM, northM, centerLon = 10.0, centerLat = 48.0) {
    const geo = localToGeo(eastM, -northM, centerLon, centerLat);
    return [geo.lon, geo.lat];
}

test('getLaneTopologyEndpoint normalizes optional worldProfile.laneTopology config and provider wrappers', () => {
    assert.equal(getLaneTopologyEndpoint(null), null);
    assert.equal(getLaneTopologyEndpoint({ laneTopology: false }), null);
    assert.equal(getLaneTopologyEndpoint({ laneTopology: true }), 'roads/lane-topology');
    assert.equal(getLaneTopologyEndpoint({ laneTopology: '/custom/tile/' }), 'custom/tile');
    assert.equal(getLaneTopologyEndpoint({ laneTopology: { endpoint: '/sim/tile/' } }), 'sim/tile');
    assert.equal(
        getLaneTopologyEndpoint({ id: 'croatia-driving', worldProfile: { laneTopology: { endpoint: 'promet/simulator/tile' } } }),
        'promet/simulator/tile',
    );
});

test('decodeLaneTopologyTileBody returns SharedTileSession-compatible { features: [tile] } envelope', () => {
    const sample = { coveredWayIds: [42], lanes: [{ id: 'l1' }], surfaceLanes: [] };
    const bytes = new TextEncoder().encode(JSON.stringify(sample));
    const fromBytes = decodeLaneTopologyTileBody(bytes.buffer);
    assert.equal(Array.isArray(fromBytes.features), true);
    assert.equal(fromBytes.features.length, 1);
    assert.deepEqual(fromBytes.features[0], sample);

    const fromObj = decodeLaneTopologyTileBody(sample);
    assert.equal(Array.isArray(fromObj.features), true);
    assert.deepEqual(fromObj.features[0], sample);
});

test('asymmetric 2->3 lane expansion builds diagonal quintic taper without oval bulging and emits clipped dividers, stop lines and turn arrows', () => {
    const centerLon = 10.0;
    const centerLat = 48.0;
    // Eastbound avenue: 2 lanes (y = +1.5, -1.5) from x = -80..0 expanding to 3 lanes
    // (y = +1.5, -1.5, -4.5 — adding a right-hand turn pocket on the south edge) from x = 0..80.
    const makeLane = (id, sectionId, wayId, fromNode, toNode, ordinal, stripIndex, yM, x0, x1, extra = {}) => ({
        id,
        sectionId,
        sourceWayId: wayId,
        fromNode,
        toNode,
        direction: 'forward',
        type: 'driving',
        ordinal,
        stripIndex,
        width: 3.0,
        highway: 'secondary',
        tags: { highway: 'secondary', oneway: 'yes' },
        points: [meterPoint(x0, yM, centerLon, centerLat), meterPoint(x1, yM, centerLon, centerLat)],
        ...extra,
    });

    const beforeLanes = [
        makeLane('l-in-0', 'sec-1', 101, 'n0', 'n1', 0, 0, 1.5, -80, 0),
        makeLane('l-in-1', 'sec-1', 101, 'n0', 'n1', 1, 1, -1.5, -80, 0),
    ];
    const afterLanes = [
        makeLane('l-out-0', 'sec-2', 102, 'n1', 'n2', 0, 0, 1.5, 0, 80, { turn: 'through' }),
        makeLane('l-out-1', 'sec-2', 102, 'n1', 'n2', 1, 1, -1.5, 0, 80, { turn: 'through' }),
        makeLane('l-out-2', 'sec-2', 102, 'n1', 'n2', 2, 2, -4.5, 0, 80, { turn: 'right' }),
    ];
    const connections = [
        {
            id: 'c-0-0',
            fromLaneId: 'l-in-0',
            toLaneId: 'l-out-0',
            nodeId: 'n1',
            type: 'continue',
            points: [meterPoint(0, 1.5, centerLon, centerLat), meterPoint(0.05, 1.5, centerLon, centerLat)],
        },
        {
            id: 'c-1-1',
            fromLaneId: 'l-in-1',
            toLaneId: 'l-out-1',
            nodeId: 'n1',
            type: 'split',
            points: [meterPoint(0, -1.5, centerLon, centerLat), meterPoint(0.05, -1.5, centerLon, centerLat)],
        },
        {
            id: 'c-1-2',
            fromLaneId: 'l-in-1',
            toLaneId: 'l-out-2',
            nodeId: 'n1',
            type: 'split',
            points: [meterPoint(0, -1.5, centerLon, centerLat), meterPoint(0.05, -4.5, centerLon, centerLat)],
        },
    ];
    const nodes = [
        { id: 'n0', point: meterPoint(-80, 0, centerLon, centerLat), degree: 1 },
        { id: 'n1', point: meterPoint(0, 0, centerLon, centerLat), degree: 2 },
        { id: 'n2', point: meterPoint(80, -1.5, centerLon, centerLat), degree: 4 },
    ];
    const signals = [
        {
            id: 'sig-n2',
            point: meterPoint(78, -1.5, centerLon, centerLat),
            direction: 'forward',
            kind: 'traffic_signals',
            sourceWayIds: ['102'],
            controls: [
                { laneId: 'l-out-0', fraction: 0.96 },
                { laneId: 'l-out-1', fraction: 0.96 },
                { laneId: 'l-out-2', fraction: 0.96 },
            ],
        },
    ];

    const tile = {
        surfaceLanes: [...beforeLanes, ...afterLanes],
        lanes: [...beforeLanes, ...afterLanes],
        connections,
        nodes,
        signals,
    };

    const compiled = compileLaneTopologyGeometry(tile, { centerLon, centerLat });
    assert.ok(compiled.coveredWayIds.has('101') && compiled.coveredWayIds.has('102'), 'derives coveredWayIds from lane sourceWayId');

    // Degree-2 split connections must become a quintic taper borrowing from both sections.
    assert.equal(compiled.network.connections.get('c-1-2')?.geometryKind, 'taper');
    assert.ok(compiled.network.lanes.get('l-in-1').endTrim >= 12);
    assert.ok(compiled.network.lanes.get('l-out-2').startTrim >= 12);

    const layer0 = compiled.unionedByLayer.get(0);
    assert.ok(layer0 && layer0.polygons.length === 1);
    const outer = layer0.polygons[0].outer;

    // North curb stays straight along y ≈ +3.0 m (zero symmetric oval bulge above +3.05 m),
    // while the south curb tapers smoothly from y ≈ -3.0 m down to y ≈ -6.0 m across the transition.
    const maxNorthY = Math.max(...outer.map(p => p[1]));
    const minSouthWest = Math.min(...outer.filter(p => p[0] < -30).map(p => p[1]));
    const minSouthMid = Math.min(...outer.filter(p => p[0] > -2 && p[0] < 2).map(p => p[1]));
    const minSouthEast = Math.min(...outer.filter(p => p[0] > 30).map(p => p[1]));

    assert.ok(maxNorthY <= 3.05 && maxNorthY >= 2.98, `north curb stayed straight: ${maxNorthY}`);
    assert.ok(Math.abs(minSouthWest - (-3.015)) < 0.06, `west south curb at -3m: ${minSouthWest}`);
    assert.ok(minSouthMid < -3.8 && minSouthMid > -5.2, `diagonal mid-taper south curb: ${minSouthMid}`);
    assert.ok(Math.abs(minSouthEast - (-6.015)) < 0.06, `east south curb at -6m: ${minSouthEast}`);

    // Markings include dashed lane dividers, 3 stop lines, and filled solid-head turn arrows.
    const dividers = compiled.markingPaths.filter(m => m.kind === 'divider' && m.dashed === true);
    assert.ok(dividers.length >= 5, `expected continuous + split dividers across 2->3 taper, got ${dividers.length}`);
    // Verify the incoming 0|1 divider flows continuously across x=0 into the outgoing 0|1 divider
    // with zero lateral step discontinuity.
    const midSpanDividers = dividers.filter((m) => {
        const xs = m.points.map(p => (Array.isArray(p) ? p[0] : p.x));
        return Math.min(...xs) < -2 && Math.max(...xs) > 2;
    });
    assert.ok(midSpanDividers.length >= 1, 'expected smooth continuous divider bridging the 2->3 taper');
    assert.equal(compiled.markingPaths.filter(m => m.kind === 'stop-line').length, 3);
    const turnArrows = compiled.markingPaths.filter(m => m.kind === 'turn-arrow');
    assert.ok(turnArrows.length >= 6 && turnArrows.every(m => m.filled === true));

    // Road-surface replacement swaps covered at-grade round-buffered polygons while preserving uncovered features.
    const fallbackCab = [
        {
            type: 'Feature',
            geometry: {
                type: 'Polygon',
                coordinates: [[
                    meterPoint(-85, -5, centerLon, centerLat),
                    meterPoint(5, -5, centerLon, centerLat),
                    meterPoint(5, 5, centerLon, centerLat),
                    meterPoint(-85, 5, centerLon, centerLat),
                    meterPoint(-85, -5, centerLon, centerLat),
                ]],
            },
            properties: { osm_id: 101, highway_type: 'secondary', tags: { highway: 'secondary' } },
        },
        {
            type: 'Feature',
            geometry: {
                type: 'Polygon',
                coordinates: [[
                    meterPoint(-10, 10, centerLon, centerLat),
                    meterPoint(10, 10, centerLon, centerLat),
                    meterPoint(10, 12, centerLon, centerLat),
                    meterPoint(-10, 12, centerLon, centerLat),
                    meterPoint(-10, 10, centerLon, centerLat),
                ]],
            },
            properties: { osm_id: 999, highway_type: 'footway', tags: { highway: 'footway' } },
        },
    ];
    const replaced = buildTopologyRoadSurfaceFeatures(compiled, fallbackCab);
    assert.equal(replaced.filter(f => f.properties.osm_id === 999).length, 1);
    assert.equal(replaced.filter(f => f.properties.osm_id === 101 && f.properties.topologySurface).length, 1);
    const curbs = buildTopologyCurbFeatures(compiled, fallbackCab);
    assert.equal(curbs.length, 1);
    assert.deepEqual(curbs[0].properties.osm_ids, [101, 102]);
});

test('degree-3 dual-carriageway 2->4 split tapers smoothly without square shoulders and emits solidLines + roadbedSpace metadata', () => {
    const centerLon = 10.0;
    const centerLat = 48.0;
    const makeLane = (id, sectionId, wayId, direction, ordinal, stripIndex, yM, x0, x1, extra = {}) => ({
        id,
        sectionId,
        sourceWayId: wayId,
        fromNode: 'nA',
        toNode: 'nB',
        direction,
        type: 'driving',
        ordinal,
        stripIndex,
        width: 3.0,
        highway: 'primary',
        tags: { highway: 'primary', maxspeed: '60', ...(extra.tags || {}) },
        points: [meterPoint(x0, yM, centerLon, centerLat), meterPoint(x1, yM, centerLon, centerLat)],
        ...extra,
    });
    const surfaceLanes = [
        makeLane('in-0', 's-in', 201, 'forward', 0, 0, 1.5, -100, 0),
        makeLane('in-1', 's-in', 201, 'forward', 1, 1, -1.5, -100, 0),
        makeLane('out-0', 's-out', 202, 'forward', 0, 0, 4.5, 0, 120),
        makeLane('out-1', 's-out', 202, 'forward', 1, 1, 1.5, 0, 120),
        makeLane('out-2', 's-out', 202, 'forward', 2, 2, -1.5, 0, 120),
        makeLane('out-3', 's-out', 202, 'forward', 3, 3, -4.5, 0, 120),
        makeLane('bw-0', 's-out', 202, 'backward', 0, -1, 7.5, 120, 0),
        makeLane('bw-1', 's-out', 202, 'backward', 1, -2, 10.5, 120, 0),
        makeLane('bw-out-0', 's-bw', 203, 'forward', 0, 0, 9.0, 0, -100),
        makeLane('bw-out-1', 's-bw', 203, 'forward', 1, 1, 12.0, 0, -100),
    ];
    const routedLanes = [
        makeLane('in-0', 's-in', 201, 'forward', 0, 0, 1.5, -100, -10),
        makeLane('in-1', 's-in', 201, 'forward', 1, 1, -1.5, -100, -10),
        makeLane('out-0', 's-out', 202, 'forward', 0, 0, 4.5, 10, 120),
        makeLane('out-1', 's-out', 202, 'forward', 1, 1, 1.5, 10, 120),
        makeLane('out-2', 's-out', 202, 'forward', 2, 2, -1.5, 10, 120),
        makeLane('out-3', 's-out', 202, 'forward', 3, 3, -4.5, 10, 120),
        makeLane('bw-0', 's-out', 202, 'backward', 0, -1, 7.5, 120, 10),
        makeLane('bw-1', 's-out', 202, 'backward', 1, -2, 10.5, 120, 10),
        makeLane('bw-out-0', 's-bw', 203, 'forward', 0, 0, 9.0, -10, -100),
        makeLane('bw-out-1', 's-bw', 203, 'forward', 1, 1, 12.0, -10, -100),
    ];
    const movePairs = [
        ['in-0', 'out-0', 'split'], ['in-0', 'out-1', 'split'],
        ['in-1', 'out-2', 'split'], ['in-1', 'out-3', 'split'],
        ['bw-0', 'bw-out-0', 'continue'], ['bw-1', 'bw-out-1', 'continue'],
    ];
    const connections = movePairs.map(([fromId, toId, type], i) => {
        const from = routedLanes.find(l => l.id === fromId);
        const to = routedLanes.find(l => l.id === toId);
        return {
            id: `deg3-${i}`,
            fromLaneId: fromId,
            toLaneId: toId,
            nodeId: 'n-split',
            type,
            points: [from.points[from.points.length - 1], to.points[0]],
        };
    });
    const nodes = [{ id: 'n-split', point: meterPoint(0, 0, centerLon, centerLat), degree: 3 }];
    const compiled = compileLaneTopologyGeometry(
        { coveredWayIds: [201, 202, 203], surfaceLanes, lanes: routedLanes, connections, nodes, signals: [] },
        { centerLon, centerLat },
    );

    assert.equal(compiled.network.connections.get('deg3-0')?.geometryKind, 'taper');
    assert.equal(compiled.network.connections.get('deg3-3')?.geometryKind, 'taper');
    // At x ≈ 0 (middle of the 2->4 taper), the south curb must be sloped inward (not already at -6.0 m square shoulder)
    const outer = compiled.unionedByLayer.get(0).polygons[0].outer;
    const southAtMid = Math.min(...outer.filter(p => p[0] > -2 && p[0] < 2).map(p => p[1]));
    assert.ok(southAtMid > -5.5 && southAtMid < -3.5, `expected sloped taper curb at x=0, got ${southAtMid}`);

    // Enriched runtime lane metadata: speedKph, leftClearM, rightClearM, solidLines
    const out1 = compiled.lanes.find(l => l.id === 'out-1');
    assert.equal(out1.speedKph, 60);
    assert.equal(out1.leftClearM, 3);
    assert.equal(out1.rightClearM, 6);
    assert.ok(compiled.solidLines.length >= 1, 'expected solid centreline between opposing directions');
});

test('compileBakedCityTile consumes laneTopology and faces snapped traffic-light poles toward oncoming traffic', () => {
    const tile = { z: 16, x: 35675, y: 23090 };
    const bounds = tileBoundsGeo(tile.z, tile.x, tile.y);
    const midLon = (bounds.west + bounds.east) * 0.5;
    const midLat = (bounds.south + bounds.north) * 0.5;
    const elevationGrid = {
        bounds,
        width: 4,
        height: 4,
        heights: new Float32Array(16).fill(120),
    };
    const pSouth = [midLon, midLat - 0.0005];
    const pNorth = [midLon, midLat + 0.0005];
    const roads = [{
        type: 'Feature',
        geometry: {
            type: 'Polygon',
            coordinates: [[
                [midLon - 0.00008, midLat - 0.0005],
                [midLon + 0.00008, midLat - 0.0005],
                [midLon + 0.00008, midLat + 0.0005],
                [midLon - 0.00008, midLat + 0.0005],
                [midLon - 0.00008, midLat - 0.0005],
            ]],
        },
        properties: {
            osm_id: 500,
            highway_type: 'primary',
            tags: { highway: 'primary', oneway: 'yes', lanes: '2' },
            centerline_geometry: { type: 'LineString', coordinates: [pSouth, pNorth] },
        },
    }];
    const laneTopology = {
        coveredWayIds: [500],
        surfaceLanes: [
            {
                id: 'lane-500-0',
                sectionId: 'sec-500',
                sourceWayId: 500,
                fromNode: 'a',
                toNode: 'b',
                direction: 'forward',
                ordinal: 0,
                stripIndex: 0,
                width: 3.25,
                type: 'driving',
                highway: 'primary',
                tags: { highway: 'primary', oneway: 'yes' },
                points: [[midLon - 0.00002, pSouth[1]], [midLon - 0.00002, pNorth[1]]],
            },
            {
                id: 'lane-500-1',
                sectionId: 'sec-500',
                sourceWayId: 500,
                fromNode: 'a',
                toNode: 'b',
                direction: 'forward',
                ordinal: 1,
                stripIndex: 1,
                width: 3.25,
                type: 'driving',
                highway: 'primary',
                tags: { highway: 'primary', oneway: 'yes' },
                points: [[midLon + 0.00002, pSouth[1]], [midLon + 0.00002, pNorth[1]]],
            },
        ],
        lanes: [
            {
                id: 'lane-500-0',
                sectionId: 'sec-500',
                sourceWayId: 500,
                fromNode: 'a',
                toNode: 'b',
                direction: 'forward',
                ordinal: 0,
                stripIndex: 0,
                width: 3.25,
                type: 'driving',
                highway: 'primary',
                tags: { highway: 'primary', oneway: 'yes' },
                points: [[midLon - 0.00002, pSouth[1]], [midLon - 0.00002, pNorth[1]]],
            },
            {
                id: 'lane-500-1',
                sectionId: 'sec-500',
                sourceWayId: 500,
                fromNode: 'a',
                toNode: 'b',
                direction: 'forward',
                ordinal: 1,
                stripIndex: 1,
                width: 3.25,
                type: 'driving',
                highway: 'primary',
                tags: { highway: 'primary', oneway: 'yes' },
                points: [[midLon + 0.00002, pSouth[1]], [midLon + 0.00002, pNorth[1]]],
            },
        ],
        connections: [],
        nodes: [
            { id: 'a', point: pSouth, degree: 1 },
            { id: 'b', point: pNorth, degree: 1 },
        ],
        signals: [],
    };

    const baked = compileBakedCityTile({
        tile,
        elevationGrid,
        roads,
        laneTopology,
        trafficLights: [[midLat, midLon, 0, 'sig-500']],
        gridSize: 17,
    });
    const decoded = decodeBakedCityTile(baked.bytes);
    assert.ok(decoded.surfaces.some(s => s.kind === 'asphalt'), 'expected topology asphalt surface');
    assert.ok(decoded.surfaces.some(s => s.kind === 'curb'), 'expected curb surface around topology asphalt');
    assert.ok(decoded.surfaces.some(s => s.kind === 'roadMarking'), 'expected topology road markings');
    assert.ok(decoded.props.length >= 6);
    let foundSignal = false;
    for (let i = 0; i + 5 < decoded.props.length; i += 6) {
        if (Math.round(decoded.props[i]) !== PROP_KINDS.TRAFFIC_LIGHT) continue;
        foundSignal = true;
        const yaw = decoded.props[i + 4];
        // Northbound road has forward = (0, -1). Snapped right-curb pole must face south (0, +1):
        // sigFace = (cos(yaw), -sin(yaw)) -> dot(forward, sigFace) < -0.95.
        const faceX = Math.cos(yaw);
        const faceZ = -Math.sin(yaw);
        const dotNorthbound = 0 * faceX + (-1) * faceZ;
        assert.ok(dotNorthbound < -0.95, `expected snapped signal to face oncoming northbound traffic, got (${faceX}, ${faceZ})`);
    }
    assert.equal(foundSignal, true);
});

test('compileLaneTopologyGeometry consumes pre-solved surfaceGeometryVersion=1 payloads directly without duplicating solver math', () => {
    const centerLon = 10.0;
    const centerLat = 48.0;
    const p = (x, y) => meterPoint(x, y, centerLon, centerLat);
    const tile = {
        surfaceGeometryVersion: 1,
        coveredWayIds: ['777'],
        nodes: [{ id: 'n1', point: p(0, 0), degree: 2 }],
        surfaceLanes: [{
            id: 'l1', sectionId: 's1', sourceWayId: '777', fromNode: 'n0', toNode: 'n1',
            direction: 'forward', ordinal: 0, stripIndex: 0, width: 3.2, highway: 'primary',
            points: [p(-40, 0), p(0, 0)],
            solvedPoints: [p(-40, 0), p(-12, 0)],
        }],
        lanes: [{
            id: 'l1', sectionId: 's1', sourceWayId: '777', fromNode: 'n0', toNode: 'n1',
            direction: 'forward', ordinal: 0, stripIndex: 0, width: 3.2, highway: 'primary',
            points: [p(-40, 0), p(0, 0)],
            solvedPoints: [p(-40, 0), p(-12, 0)],
            startTrim: 0, endTrim: 12, startTaper: false, endTaper: true,
        }, {
            id: 'l2', sectionId: 's2', sourceWayId: '777', fromNode: 'n1', toNode: 'n2',
            direction: 'forward', ordinal: 0, stripIndex: 0, width: 3.2, highway: 'primary',
            points: [p(0, 1.5), p(40, 1.5)],
            solvedPoints: [p(12, 1.5), p(40, 1.5)],
            startTrim: 12, endTrim: 0, startTaper: true, endTaper: false,
        }],
        connections: [{
            id: 'c1', fromLaneId: 'l1', toLaneId: 'l2', nodeId: 'n1', type: 'continue',
            geometryKind: 'taper', portalGap: 0,
            points: [p(0, 0), p(0, 1.5)],
            solvedPoints: [p(-12, 0), p(0, 0.75), p(12, 1.5)],
        }],
        markings: [{
            points: [p(-12, 1.6), p(0, 2.35), p(12, 3.1)],
            dashed: true,
            filled: false,
            widthM: 0.14,
            kind: 'divider',
            sourceWayId: '777',
            laneId: null,
        }],
        signals: [],
    };
    const compiled = compileLaneTopologyGeometry(tile, { centerLon, centerLat });
    assert.equal(compiled.merged.surfaceGeometryVersion, 1);
    assert.equal(compiled.connections.length, 1);
    assert.equal(compiled.connections[0].geometryKind, 'taper');
    assert.equal(compiled.markingPaths.length, 1);
    assert.equal(compiled.markingPaths[0].dashed, true);
    assert.equal(compiled.markingPaths[0].points.length, 3);
    assert.ok(compiled.polygonsByWayId.has('777'));
});
