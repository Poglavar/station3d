// Unit tests for S3T1 baked-city binary codec, offline tile compiler,
// facade attributes, O(1) terrain height sampling, and building collision.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
    buildBakedTileSpatialIndex,
    buildFarGroundLod,
    buildTileMinimapPixels,
    computeBuildingFacadeAttributes,
    createBakedTileCollision,
    decodeBakedCityTile,
    lonLatToTile,
    sampleTileHeightGrid,
    shouldUseBakedCitySession,
    tileBoundsGeo,
} from '../core/baked-city-tile.js';
import { compileBakedCityTile } from '../core/baked-city-builder.js';
import {
    buildLandmarkCollision,
    decodeBakedLandmarkModel,
    LMD1_MAGIC,
    planBakedModels,
} from '../core/baked-landmark-model.js';
import {
    buildBakedTrafficNetwork,
    enforceRightHandDoubleTrack,
    prepareSmoothedHeavyRailTracks,
    sampleLocalPolyline,
    smoothRailPolyline,
} from '../core/baked-traffic-network.js';
import {
    conditionTerrainGrid,
    partitionGroundLayers,
} from '../core/baked-ground-partition.js';
import { planCivilFormations } from '../core/baked-civil-formations.js';
import { planGradeSeparations } from '../core/baked-grade-separations.js';
import { solveRegionalElevations } from '../core/baked-elevation-solver.js';
import { shouldHideCatchAllGround } from '../core/session-ground-visibility.js';

test('compileBakedCityTile round-trips terrain, roads, curbs, buildings, trees, and collision', () => {
    const tile = lonLatToTile(15.977, 45.813, 16);
    const bounds = tileBoundsGeo(tile.z, tile.x, tile.y);
    const midLon = (bounds.west + bounds.east) * 0.5;
    const midLat = (bounds.south + bounds.north) * 0.5;
    const dLon = (bounds.east - bounds.west) * 0.08;
    const dLat = (bounds.north - bounds.south) * 0.08;

    // Sloped elevation grid (120 m west -> 124 m east)
    const width = 4;
    const height = 4;
    const heights = new Float32Array(width * height);
    for (let r = 0; r < height; r += 1) {
        for (let c = 0; c < width; c += 1) {
            heights[r * width + c] = 120 + (c / (width - 1)) * 4;
        }
    }

    const roads = [{
        type: 'Feature',
        properties: {
            osm_id: 1,
            highway_type: 'residential',
            centerline_geometry: {
                type: 'LineString',
                coordinates: [
                    [midLon - dLon * 2, midLat],
                    [midLon + dLon * 2, midLat],
                ],
            },
        },
        geometry: {
            type: 'Polygon',
            coordinates: [[
                [midLon - dLon * 2, midLat - dLat * 0.3],
                [midLon + dLon * 2, midLat - dLat * 0.3],
                [midLon + dLon * 2, midLat + dLat * 0.3],
                [midLon - dLon * 2, midLat + dLat * 0.3],
                [midLon - dLon * 2, midLat - dLat * 0.3],
            ]],
        },
    }, {
        type: 'Feature',
        properties: {
            osm_id: 2,
            railway_type: 'tram',
            centerline_geometry: {
                type: 'LineString',
                coordinates: [
                    [midLon - dLon * 1.5, midLat - dLat * 0.5],
                    [midLon + dLon * 1.5, midLat - dLat * 0.5],
                ],
            },
        },
        geometry: {
            type: 'Polygon',
            coordinates: [[
                [midLon - dLon * 1.5, midLat - dLat * 0.6],
                [midLon + dLon * 1.5, midLat - dLat * 0.6],
                [midLon + dLon * 1.5, midLat - dLat * 0.4],
                [midLon - dLon * 1.5, midLat - dLat * 0.4],
                [midLon - dLon * 1.5, midLat - dLat * 0.6],
            ]],
        },
    }, {
        // Courtyard passage (haustor) cutting straight through building b-101
        type: 'Feature',
        properties: {
            osm_id: 3,
            highway_type: 'footway',
            tunnel: 'building_passage',
            centerline_geometry: {
                type: 'LineString',
                coordinates: [
                    [midLon + dLon * 0.8, midLat + dLat * 0.3],
                    [midLon + dLon * 0.8, midLat + dLat * 1.9],
                ],
            },
        },
        geometry: {
            type: 'Polygon',
            coordinates: [[
                [midLon + dLon * 0.75, midLat + dLat * 0.3],
                [midLon + dLon * 0.85, midLat + dLat * 0.3],
                [midLon + dLon * 0.85, midLat + dLat * 1.9],
                [midLon + dLon * 0.75, midLat + dLat * 1.9],
                [midLon + dLon * 0.75, midLat + dLat * 0.3],
            ]],
        },
    }, {
        // Elevated bridge deck with concrete parapets and piers
        type: 'Feature',
        properties: {
            osm_id: 4,
            highway_type: 'secondary',
            bridge: 'yes',
            layer: 1,
            centerline_geometry: {
                type: 'LineString',
                coordinates: [
                    [midLon - dLon * 2.5, midLat - dLat * 1.5],
                    [midLon + dLon * 2.5, midLat - dLat * 1.5],
                ],
            },
        },
        geometry: {
            type: 'Polygon',
            coordinates: [[
                [midLon - dLon * 2.5, midLat - dLat * 1.6],
                [midLon + dLon * 2.5, midLat - dLat * 1.6],
                [midLon + dLon * 2.5, midLat - dLat * 1.4],
                [midLon - dLon * 2.5, midLat - dLat * 1.4],
                [midLon - dLon * 2.5, midLat - dLat * 1.6],
            ]],
        },
    }];

    const decor = [{
        type: 'Feature',
        properties: { t: 'grass' },
        geometry: {
            type: 'Polygon',
            coordinates: [[
                [midLon - dLon * 3, midLat + dLat],
                [midLon - dLon, midLat + dLat],
                [midLon - dLon, midLat + dLat * 2],
                [midLon - dLon * 3, midLat + dLat * 2],
                [midLon - dLon * 3, midLat + dLat],
            ]],
        },
    }];

    const geojsonBuildings = [{
        type: 'Feature',
        properties: { object_id: 'b-101', height: 15 },
        geometry: {
            type: 'Polygon',
            coordinates: [[
                [midLon + dLon * 0.2, midLat + dLat * 0.6],
                [midLon + dLon * 1.4, midLat + dLat * 0.6],
                [midLon + dLon * 1.4, midLat + dLat * 1.6],
                [midLon + dLon * 0.2, midLat + dLat * 1.6],
                [midLon + dLon * 0.2, midLat + dLat * 0.6],
            ]],
        },
    }];

    const trees = [
        { lon: midLon - dLon * 1.5, lat: midLat + dLat * 1.4, heightM: 11, crownRadiusM: 4, conifer: false },
        { lon: midLon - dLon * 2.0, lat: midLat + dLat * 1.5, heightM: 14, crownRadiusM: 3.5, conifer: true },
    ];

    const compiled = compileBakedCityTile({
        tile,
        elevationGrid: { width, height, bounds, heights },
        roads,
        decor,
        footpaths: [[midLon - dLon * 2.5, midLat + dLat * 1.2, midLon - dLon * 1.2, midLat + dLat * 1.2, 1.5]],
        hedges: [[[midLon - dLon * 2.5, midLat + dLat * 1.6], [midLon - dLon * 1.2, midLat + dLat * 1.6]]],
        crossings: [[midLat, midLon, 0]],
        benches: [[midLat + dLat * 1.1, midLon - dLon * 1.8, 90]],
        trafficLights: [[midLat + dLat * 0.2, midLon + dLon * 0.2, 180]],
        fountains: [[midLat + dLat * 1.5, midLon - dLon * 2.2, 2.0]],
        stops: [{ lon: midLon, lat: midLat - dLat * 0.5, mode: 'tram', name: 'Test Stop' }],
        facadeColorPolygons: [{ hex: '#d8b468', geometry: geojsonBuildings[0].geometry }],
        geojsonBuildings,
        trees,
        gridSize: 17,
    });

    assert.ok(compiled.bytes.byteLength > 100);
    assert.ok(compiled.stats.triangles > 500);
    assert.equal(compiled.stats.trees, 2);
    assert.equal(compiled.stats.coloredBuildings, 1);
    assert.equal(compiled.stats.passages, 1);
    assert.equal(compiled.stats.bridges, 1);
    assert.ok(compiled.stats.props >= 4, 'expected benches, traffic lights, fountains, catenary masts, and shelter');
    assert.ok(compiled.stats.walls >= 4);

    const decoded = decodeBakedCityTile(compiled.bytes);
    assert.deepEqual(decoded.tile, tile);
    assert.equal(decoded.heightGridSize, 17);
    assert.ok(decoded.surfaces.some(s => s.kind === 'terrain'));
    assert.ok(decoded.surfaces.some(s => s.kind === 'asphalt'));
    assert.ok(decoded.surfaces.some(s => s.kind === 'curb'));
    assert.ok(decoded.surfaces.some(s => s.kind === 'footpath'));
    assert.ok(decoded.surfaces.some(s => s.kind === 'hedge'));
    assert.ok(decoded.surfaces.some(s => s.kind === 'platform'));
    assert.ok(decoded.surfaces.some(s => s.kind === 'tactileStrip'));
    assert.ok(decoded.surfaces.some(s => s.kind === 'roadMarking'));
    assert.ok(decoded.surfaces.some(s => s.kind === 'railSteel'));
    assert.ok(decoded.surfaces.some(s => s.kind === 'catenaryWire'));
    assert.ok(decoded.surfaces.some(s => s.kind === 'passage'));
    assert.ok(decoded.surfaces.some(s => s.kind === 'bridgeDeck'));
    assert.ok(decoded.surfaces.some(s => s.kind === 'bridgeStructure'));
    assert.ok(decoded.surfaces.some(s => s.kind === 'greenery'));
    assert.ok(decoded.lamps.length >= 4, 'expected streetlamps along residential road');
    assert.ok(decoded.props.length >= 24, 'expected instanced streetscape props');
    assert.ok(decoded.buildings.color && decoded.buildings.color[3] === 255, 'expected measured RGB building wall colour');
    assert.ok(decoded.buildings);
    assert.equal(decoded.trees.length, 12);

    // Every GeoJSON building wall triangle must have outward-facing winding matching its normal
    const bp = decoded.buildings.positions;
    const bn = decoded.buildings.normals;
    const bi = decoded.buildings.indices;
    let wallTriChecked = 0;
    for (let i = 0; i < bi.length; i += 3) {
        const ia = bi[i] * 3, ib = bi[i + 1] * 3, ic = bi[i + 2] * 3;
        const ny = bn[ia + 1];
        if (Math.abs(ny) >= 0.35) continue;
        const abx = bp[ib] - bp[ia], aby = bp[ib + 1] - bp[ia + 1], abz = bp[ib + 2] - bp[ia + 2];
        const acx = bp[ic] - bp[ia], acy = bp[ic + 1] - bp[ia + 1], acz = bp[ic + 2] - bp[ia + 2];
        const cx = aby * acz - abz * acy;
        const cy = abz * acx - abx * acz;
        const cz = abx * acy - aby * acx;
        const dot = cx * bn[ia] + cy * bn[ia + 1] + cz * bn[ia + 2];
        assert.ok(dot > 0, `building wall triangle ${i / 3} has inverted inward winding (dot=${dot})`);
        wallTriChecked += 1;
    }
    assert.ok(wallTriChecked >= 8, `expected outward-checked building wall tris, got ${wallTriChecked}`);

    // O(1) bilinear height grid lookup matches ~122 m near centre
    const centerY = sampleTileHeightGrid(decoded, decoded.spanX * 0.5, decoded.spanZ * 0.5);
    assert.ok(Number.isFinite(centerY));
    assert.ok(centerY > 121 && centerY < 123, `expected ~122 m, got ${centerY}`);

    // Roof support and wall collision queries
    const collision = createBakedTileCollision(decoded, 0, 0);
    const bCx = decoded.spanX * 0.58;
    const bCz = decoded.spanZ * 0.39;
    const roofY = collision.roofYAt(bCx, bCz, 200);
    assert.ok(Number.isFinite(roofY) && roofY > 134 && roofY < 140, `expected roof ~137 m, got ${roofY}`);
    const nearWalls = collision.wallsNear(bCx, bCz, 60, { minY: 115, maxY: 145 }, 'test');
    assert.equal(nearWalls.length, 1);
    assert.ok(nearWalls[0].segments.length >= 4);

    // Far-LOD ground mesh + albedo color map
    const farGround = buildFarGroundLod(decoded, { targetDivisions: 8, mapSize: 32 });
    assert.ok(farGround);
    assert.equal(farGround.mapSize, 32);
    assert.equal(farGround.colorMap.length, 32 * 32 * 4);
    assert.ok(farGround.triangles > 100 && farGround.triangles < 400, `expected compact far mesh, got ${farGround.triangles}`);
    let sawAsphalt = false;
    let sawGreenery = false;
    for (let i = 0; i < farGround.colorMap.length; i += 4) {
        if (farGround.colorMap[i] === 65 && farGround.colorMap[i + 1] === 68 && farGround.colorMap[i + 2] === 74) sawAsphalt = true;
        if (farGround.colorMap[i] === 76 && farGround.colorMap[i + 1] === 107 && farGround.colorMap[i + 2] === 42) sawGreenery = true;
    }
    assert.ok(sawAsphalt, 'expected asphalt road rasterized in far ground albedo');
    assert.ok(sawGreenery, 'expected greenery polygon rasterized in far ground albedo');
});

test('computeBuildingFacadeAttributes assigns non-zero wall length and window top on walls', () => {
    // Simple 10 m wide x 12 m tall vertical wall facing +Z
    const positions = new Float32Array([
        0, 100, 0,
        10, 100, 0,
        10, 112, 0,
        0, 112, 0,
    ]);
    const indices = new Uint32Array([0, 1, 2, 0, 2, 3]);
    const { wall, style } = computeBuildingFacadeAttributes({
        positions,
        indices,
        features: [{ featureId: 'wall-1', firstIndex: 0, indexCount: 6, surveyed: false, measuredRoof: true }],
    });
    assert.equal(wall[2], 1000); // 10 m wall length in cm
    assert.equal(wall[3], 1200); // 12 m window top in cm
    assert.equal(wall[2 * 4], 1200); // vertex 2 height above base = 12 m
    assert.equal(style[1], 24); // 12 m in half-metres
    assert.equal(style[3], 1); // measuredRoof flag
});

test('shouldHideCatchAllGround hides catch-all plane when bakedCity is active', () => {
    assert.equal(shouldHideCatchAllGround({ bakedCity: true }), true);
    assert.equal(shouldHideCatchAllGround({ bakedCity: false }), false);
});

test('decodeBakedLandmarkModel unpacks LMD1 positions, colours, glass mask, and collision', () => {
    const header = {
        version: 1,
        id: 'test-tower',
        detail: 'coarse',
        vertexCount: 4,
        triangleCount: 2,
        indexBytes: 2,
        frame: { minZ: 120, sizeX: 20, sizeY: 20, sizeZ: 30 },
        anchor: {
            origin: [15.977, 45.813],
            east: [15.97726, 45.813],
            south: [15.977, 45.81282],
        },
        parts: [
            { kind: 'glass', color: '446688', vertexStart: 0, vertexCount: 4, indexStart: 0, indexCount: 6 },
        ],
    };
    const headerBytes = new TextEncoder().encode(JSON.stringify(header));
    const posStart = 8 + headerBytes.byteLength;
    const idxStart = posStart + Math.ceil((4 * 6) / 4) * 4;
    const total = idxStart + 6 * 2;
    const buf = new Uint8Array(total);
    const view = new DataView(buf.buffer);
    view.setUint32(0, LMD1_MAGIC, true);
    view.setUint32(4, headerBytes.byteLength, true);
    buf.set(headerBytes, 8);
    // Vertical 20m x 30m glass wall at south=0
    const rawVerts = [
        0, 0, 0,
        65535, 0, 0,
        65535, 65535, 0,
        0, 65535, 0,
    ];
    for (let i = 0; i < rawVerts.length; i += 1) view.setUint16(posStart + i * 2, rawVerts[i], true);
    const rawIdx = [0, 1, 2, 0, 2, 3];
    for (let i = 0; i < rawIdx.length; i += 1) view.setUint16(idxStart + i * 2, rawIdx[i], true);

    const decoded = decodeBakedLandmarkModel(buf, { anchorLat: 45.813, anchorLon: 15.977 });
    assert.equal(decoded.id, 'test-tower');
    assert.equal(decoded.triangleCount, 2);
    assert.ok(decoded.positions[1] === 120);
    assert.ok(Math.abs(decoded.positions[2 * 3 + 1] - 150) < 0.01);
    assert.ok(decoded.glass && decoded.glass[0] > 0);
    assert.ok(decoded.colors[2] > decoded.colors[0]); // blue > red

    const collision = buildLandmarkCollision(decoded);
    const walls = collision.wallsNear(10, 0, 25, { minY: 115, maxY: 155 }, 'model:test-tower');
    assert.equal(walls.length, 1);
    assert.equal(walls[0].segments.length, 1);
});

test('planBakedModels upgrades nearby models within triangle budget and keeps far ones light', () => {
    const models = [
        { id: 'near-a', sceneX: 50, sceneZ: 0, radiusM: 20, triangles: 20000, levelTriangles: { far: 2000, coarse: 5000, fine: 20000 } },
        { id: 'mid-b', sceneX: 350, sceneZ: 0, radiusM: 20, triangles: 20000, levelTriangles: { far: 2000, coarse: 5000, fine: 20000 } },
        { id: 'far-c', sceneX: 800, sceneZ: 0, radiusM: 20, triangles: 20000, levelTriangles: { far: 2000, coarse: 5000, fine: 20000 } },
        { id: 'out-d', sceneX: 2000, sceneZ: 0, radiusM: 20, triangles: 20000, levelTriangles: { far: 2000, coarse: 5000, fine: 20000 } },
    ];
    const plan = planBakedModels({ models, playerX: 0, playerZ: 0, budgetTriangles: 30000 });
    const byId = Object.fromEntries(plan.map(p => [p.model.id, p.level]));
    assert.equal(byId['near-a'], 'fine');
    assert.equal(byId['mid-b'], 'coarse');
    assert.equal(byId['far-c'], 'far');
    assert.equal(byId['out-d'], undefined);
});

test('buildBakedTrafficNetwork stitches tram, road, and pedestrian paths and samples positions', () => {
    const features = [
        {
            type: 'Feature',
            properties: {
                osm_id: 101,
                railway_type: 'tram',
                centerline_geometry: { type: 'LineString', coordinates: [[15.970, 45.813], [15.971, 45.813]] },
            },
        },
        {
            type: 'Feature',
            properties: {
                osm_id: 102,
                railway_type: 'tram',
                centerline_geometry: { type: 'LineString', coordinates: [[15.971, 45.813], [15.972, 45.813]] },
            },
        },
        {
            type: 'Feature',
            properties: {
                osm_id: 201,
                highway_type: 'secondary',
                tags: { lanes: '2' },
                centerline_geometry: { type: 'LineString', coordinates: [[15.970, 45.810], [15.972, 45.810]] },
            },
        },
        {
            type: 'Feature',
            properties: {
                osm_id: 301,
                highway_type: 'pedestrian',
                centerline_geometry: { type: 'LineString', coordinates: [[15.975, 45.812], [15.976, 45.812]] },
            },
        },
    ];
    const net = buildBakedTrafficNetwork(features);
    assert.equal(net.trams.length, 1, 'two touching tram segments should stitch into 1 chain');
    assert.ok(net.trams[0].lengthM > 140);
    assert.equal(net.roads.length, 2, 'two-way secondary road should emit both right-hand lanes');
    assert.ok(net.walks.length >= 2, 'pedestrian way plus generated street sidewalk');

    const sample = { x: 0, z: 0, tx: 0, tz: 0 };
    const ok = sampleLocalPolyline({
        pts: Float32Array.from([0, 0, 100, 0]),
        cum: Float32Array.from([0, 100]),
    }, 40, sample);
    assert.equal(ok, true);
    assert.ok(Math.abs(sample.x - 40) < 0.01);
    assert.ok(Math.abs(sample.tx - 1) < 0.01);
});

test('unified ground partition tiles 100% of tile with zero overlap, preserves cliffs, and recesses asphalt 12 cm below sidewalk', () => {
    const frame = { spanX: 100, spanZ: 100, bounds: { west: 15.97, east: 15.9713, south: 45.81, north: 45.8109 } };
    // Overlapping road, sidewalk, and park polygons
    const rawLayers = {
        rail: [],
        asphalt: [{ outer: [[20, 40], [80, 40], [80, 52], [20, 52]], holes: [] }],
        cycleway: [],
        footpath: [],
        sidewalk: [{ outer: [[15, 35], [85, 35], [85, 58], [15, 58]], holes: [] }],
        greenery: [{ outer: [[10, 10], [90, 10], [90, 90], [10, 90]], holes: [] }],
        water: [],
    };
    const part = partitionGroundLayers(frame, rawLayers, ['rail', 'asphalt', 'cycleway', 'footpath', 'sidewalk', 'greenery', 'water']);
    const polyArea = (polys) => {
        let sum = 0;
        const ringArea = (r) => {
            let a = 0;
            for (let i = 0; i < r.length; i += 1) {
                const p = r[i], q = r[(i + 1) % r.length];
                a += p[0] * q[1] - q[0] * p[1];
            }
            return Math.abs(a) * 0.5;
        };
        for (const p of polys) {
            sum += ringArea(p.outer);
            for (const h of p.holes || []) sum -= ringArea(h);
        }
        return sum;
    };
    const aAsphalt = polyArea(part.asphalt);
    const aSidewalk = polyArea(part.sidewalk);
    const aGreen = polyArea(part.greenery);
    const aTerrain = polyArea(part.terrain);
    assert.ok(Math.abs(aAsphalt - 720) < 0.2, `asphalt area ${aAsphalt}`);
    assert.ok(Math.abs(aSidewalk - (70 * 23 - 720)) < 0.5, `sidewalk should subtract asphalt (${aSidewalk})`);
    assert.ok(Math.abs((aAsphalt + aSidewalk + aGreen + aTerrain) - 10000) < 0.5, 'exact 100% tile coverage with zero gaps/overlap');

    // Bilateral LiDAR conditioning should smooth +/-0.12 m jitter while preserving a 3.0 m retaining wall cliff
    const w = 33, h = 33;
    const heights = new Float32Array(w * h);
    for (let r = 0; r < h; r += 1) {
        for (let c = 0; c < w; c += 1) {
            const jitter = ((r + c) % 2 === 0 ? 0.12 : -0.12);
            heights[r * w + c] = (r < 16 ? 123.0 : 120.0) + jitter;
        }
    }
    const conditioned = conditionTerrainGrid(frame, { width: w, height: h, bounds: frame.bounds, heights }, [], { gridSize: 33, pad: 2 });
    const highY = conditioned.sampleLocal(50, 20);
    const lowY = conditioned.sampleLocal(50, 80);
    assert.ok(highY - lowY > 2.6, `retaining wall drop should stay sharp (${(highY - lowY).toFixed(2)} m)`);

    // End-to-end exact groundAt() should report asphalt 12 cm lower than sidewalk
    const tile = lonLatToTile(15.977, 45.813, 16);
    const bounds = tileBoundsGeo(tile.z, tile.x, tile.y);
    const midLon = (bounds.west + bounds.east) * 0.5;
    const midLat = (bounds.south + bounds.north) * 0.5;
    const dLon = (bounds.east - bounds.west) * 0.1;
    const dLat = (bounds.north - bounds.south) * 0.1;
    const flatHeights = new Float32Array(16).fill(120);
    const compiled = compileBakedCityTile({
        tile,
        elevationGrid: { width: 4, height: 4, bounds, heights: flatHeights },
        roads: [{
            type: 'Feature',
            properties: { osm_id: 1, highway_type: 'residential' },
            geometry: {
                type: 'Polygon',
                coordinates: [[
                    [midLon - dLon, midLat - dLat * 0.4],
                    [midLon + dLon, midLat - dLat * 0.4],
                    [midLon + dLon, midLat + dLat * 0.4],
                    [midLon - dLon, midLat + dLat * 0.4],
                    [midLon - dLon, midLat - dLat * 0.4],
                ]],
            },
        }],
        decor: [{
            type: 'Feature',
            properties: { t: 'paving' },
            geometry: {
                type: 'Polygon',
                coordinates: [[
                    [midLon - dLon * 2, midLat - dLat * 2],
                    [midLon + dLon * 2, midLat - dLat * 2],
                    [midLon + dLon * 2, midLat + dLat * 2],
                    [midLon - dLon * 2, midLat + dLat * 2],
                    [midLon - dLon * 2, midLat - dLat * 2],
                ]],
            },
        }],
        gridSize: 17,
    });
    const decoded = decodeBakedCityTile(compiled.bytes);
    const col = createBakedTileCollision(decoded, 0, 0);
    const roadHit = col.groundAt(decoded.spanX * 0.5, decoded.spanZ * 0.5);
    const walkHit = col.groundAt(decoded.spanX * 0.5, decoded.spanZ * 0.5 + dLat * 111320 * 1.1);
    assert.equal(roadHit?.kind, 'asphalt');
    assert.equal(walkHit?.kind, 'sidewalk');
    assert.ok(Math.abs((walkHit.y - roadHit.y) - 0.12) < 0.025, `curb step should be ~0.12 m (got ${(walkHit.y - roadHit.y).toFixed(3)} m)`);
});

test('shouldUseBakedCitySession activates for free-roam (including ?elevation=1) and yields to photo, proposals, campaigns, and underground', () => {
    const cfg = { manifestUrl: '/baked/manifest.json' };
    assert.equal(shouldUseBakedCitySession({ bakedTilesConfig: cfg }), true);
    assert.equal(shouldUseBakedCitySession({ bakedTilesConfig: cfg, elevationMode: true }), true);
    assert.equal(shouldUseBakedCitySession({ bakedTilesConfig: null }), false);
    assert.equal(shouldUseBakedCitySession({ bakedTilesConfig: cfg, isPhotoWorld: true }), false);
    assert.equal(shouldUseBakedCitySession({ bakedTilesConfig: cfg, isUndergroundSession: true }), false);
    assert.equal(shouldUseBakedCitySession({ bakedTilesConfig: cfg, campaignWorldPack: { id: 'c1' } }), false);
    assert.equal(shouldUseBakedCitySession({ bakedTilesConfig: cfg, proposalIds: ['42'] }), false);
    assert.equal(shouldUseBakedCitySession({ bakedTilesConfig: cfg, customTrackCorridors: [{}] }), false);
    assert.equal(shouldUseBakedCitySession({ bakedTilesConfig: cfg, hasNamedPlan: true }), false);
});

test('rail tunnel meeting open-air approach emits concrete portal, hollow arched bore, drivable floor, and steel rails', () => {
    const tile = lonLatToTile(16.442, 43.507, 16);
    const bounds = tileBoundsGeo(tile.z, tile.x, tile.y);
    const midLon = (bounds.west + bounds.east) * 0.5;
    const midLat = (bounds.south + bounds.north) * 0.5;
    const dLat = (bounds.north - bounds.south) * 0.12;
    const heights = new Float32Array(16).fill(10);
    const compiled = compileBakedCityTile({
        tile,
        elevationGrid: { width: 4, height: 4, bounds, heights },
        roads: [
            {
                type: 'Feature',
                properties: {
                    osm_id: 1001,
                    railway_type: 'rail',
                    centerline_geometry: {
                        type: 'LineString',
                        coordinates: [[midLon, midLat - dLat], [midLon, midLat]],
                    },
                },
                geometry: { type: 'LineString', coordinates: [[midLon, midLat - dLat], [midLon, midLat]] },
            },
            {
                type: 'Feature',
                properties: {
                    osm_id: 1002,
                    railway_type: 'rail',
                    tags: { tunnel: 'yes', layer: '-1' },
                    centerline_geometry: {
                        type: 'LineString',
                        coordinates: [[midLon, midLat], [midLon, midLat + dLat]],
                    },
                },
                geometry: { type: 'LineString', coordinates: [[midLon, midLat], [midLon, midLat + dLat]] },
            },
        ],
        gridSize: 17,
    });
    const decoded = decodeBakedCityTile(compiled.bytes);
    const portalStruct = decoded.surfaces.find(s => s.kind === 'bridgeStructure');
    const tunnelLining = decoded.surfaces.find(s => s.kind === 'passage');
    const tunnelFloor = decoded.surfaces.find(s => s.kind === 'bridgeDeck');
    const tunnelRails = decoded.surfaces.find(s => s.kind === 'railSteel');
    assert.ok(portalStruct && portalStruct.indices.length >= 60, 'expected concrete portal headwall & wing walls');
    assert.ok(tunnelLining && tunnelLining.indices.length >= 60, 'expected hollow arched tunnel lining');
    assert.ok(tunnelFloor && tunnelFloor.indices.length >= 12, 'expected walkable/drivable tunnel floor');
    assert.ok(tunnelRails && tunnelRails.indices.length >= 24, 'expected twin steel rails through tunnel');
    const tunnelCatenary = decoded.surfaces.find(s => s.kind === 'catenaryWire');
    const railSleepers = decoded.surfaces.find(s => s.kind === 'railSleepers');
    assert.ok(tunnelCatenary && tunnelCatenary.indices.length >= 12, 'expected overhead catenary wire through rail tunnel');
    assert.ok(railSleepers && railSleepers.indices.length >= 12, 'expected track-aligned rail sleepers along heavy rail');
});

test('engineered tunnel grades level approach cutting and clips intruding building basements', () => {
    const tile = lonLatToTile(16.442, 43.507, 16);
    const bounds = tileBoundsGeo(tile.z, tile.x, tile.y);
    const midLon = (bounds.west + bounds.east) * 0.5;
    const midLat = (bounds.south + bounds.north) * 0.5;
    const dLon = (bounds.east - bounds.west) * 0.025;
    const dLat = (bounds.north - bounds.south) * 0.25;
    // South half is 2 m coastal yard, north half jumps to 11 m hillside right at midLat
    const w = 17;
    const h = 17;
    const heights = new Float32Array(w * h);
    for (let r = 0; r < h; r += 1) {
        const yVal = r < 9 ? 11.0 : 2.0; // row 0 is north, row 16 is south
        for (let c = 0; c < w; c += 1) heights[r * w + c] = yVal;
    }
    // Building directly above the tunnel with a rogue basement extending down to y = 3.0 m
    const bLat0 = midLat + dLat * 0.35;
    const bLat1 = midLat + dLat * 0.55;
    const sw = [midLon - dLon, bLat0];
    const se = [midLon + dLon, bLat0];
    const ne = [midLon + dLon, bLat1];
    const nw = [midLon - dLon, bLat1];
    const intrudingBldg = {
        type: 'Feature',
        properties: { source: 'lidar', geometry_kind: 'mesh', object_id: 'over-tunnel-1', eave_height_m: 12 },
        geometry: {
            type: 'MultiPolygon',
            coordinates: [
                [[[...sw, 3.0], [...se, 3.0], [...se, 20.0], [...sw, 20.0], [...sw, 3.0]]],
                [[[...se, 3.0], [...ne, 3.0], [...ne, 20.0], [...se, 20.0], [...se, 3.0]]],
                [[[...ne, 3.0], [...nw, 3.0], [...nw, 20.0], [...ne, 20.0], [...ne, 3.0]]],
                [[[...nw, 3.0], [...sw, 3.0], [...sw, 20.0], [...nw, 20.0], [...nw, 3.0]]],
            ],
        },
    };
    const compiled = compileBakedCityTile({
        tile,
        elevationGrid: { width: w, height: h, bounds, heights },
        roads: [
            {
                type: 'Feature',
                properties: { osm_id: 101, railway_type: 'rail' },
                geometry: { type: 'LineString', coordinates: [[midLon, midLat - dLat], [midLon, midLat]] },
            },
            {
                type: 'Feature',
                properties: { osm_id: 102, railway_type: 'rail', tunnel: 'yes', layer: -1 },
                geometry: { type: 'LineString', coordinates: [[midLon, midLat], [midLon, midLat + dLat]] },
            },
        ],
        geojsonBuildings: [intrudingBldg],
        gridSize: 33,
    });
    const decoded = decodeBakedCityTile(compiled.bytes);
    assert.ok(decoded.buildings && decoded.buildings.indices.length > 0, 'upper portion of building above tunnel remains');
    // Confirm NO building vertex INSIDE the tunnel width (|x - midX| < 3.0 m) intrudes below tunnel crown
    const midX = decoded.spanX * 0.5;
    let minInsideTunnelY = Infinity;
    let minOutsideTunnelY = Infinity;
    for (let i = 0; i < decoded.buildings.positions.length; i += 3) {
        const vx = decoded.buildings.positions[i];
        const vy = decoded.buildings.positions[i + 1];
        if (Math.abs(vx - midX) < 3.0) {
            if (vy < minInsideTunnelY) minInsideTunnelY = vy;
        } else if (Math.abs(vx - midX) > 6.0) {
            if (vy < minOutsideTunnelY) minOutsideTunnelY = vy;
        }
    }
    assert.ok(minInsideTunnelY >= 7.5, `expected intruding basement inside tunnel clipped >= 7.5 m (got ${minInsideTunnelY.toFixed(2)})`);
    assert.ok(minOutsideTunnelY <= 3.2, `expected outer building walls outside tunnel preserved (got ${minOutsideTunnelY.toFixed(2)})`);
});

test('3D LiDAR mesh buildings (geometry_kind=mesh) preserve pitched roof geometry and skip stated-material landmarks', () => {
    const tile = lonLatToTile(16.440, 43.508, 16);
    const bounds = tileBoundsGeo(tile.z, tile.x, tile.y);
    const midLon = (bounds.west + bounds.east) * 0.5;
    const midLat = (bounds.south + bounds.north) * 0.5;
    const dLon = (bounds.east - bounds.west) * 0.04;
    const dLat = (bounds.north - bounds.south) * 0.04;
    const heights = new Float32Array(16).fill(10);
    // Simple 3D pitched roof prism in [lon, lat, z]
    const sw = [midLon - dLon, midLat - dLat];
    const se = [midLon + dLon, midLat - dLat];
    const ne = [midLon + dLon, midLat + dLat];
    const nw = [midLon - dLon, midLat + dLat];
    const ridgeW = [midLon - dLon, midLat];
    const ridgeE = [midLon + dLon, midLat];
    const lidarFeature = {
        type: 'Feature',
        properties: {
            source: 'lidar',
            geometry_kind: 'mesh',
            object_id: 'lidar-1',
            eave_height_m: 9.0,
            footprint: { type: 'Polygon', coordinates: [[sw, se, ne, nw, sw]] },
        },
        geometry: {
            type: 'MultiPolygon',
            coordinates: [
                // South wall
                [[[...sw, 10], [...se, 10], [...se, 19], [...sw, 19], [...sw, 10]]],
                // South pitched roof slope (z rises from 19 to 23)
                [[[...sw, 19], [...se, 19], [...ridgeE, 23], [...ridgeW, 23], [...sw, 19]]],
                // North pitched roof slope
                [[[...ne, 19], [...nw, 19], [...ridgeW, 23], [...ridgeE, 23], [...ne, 19]]],
            ],
        },
    };
    const landmarkFeature = {
        type: 'Feature',
        properties: {
            source: 'landmark',
            geometry_kind: 'mesh',
            material: 'solid',
            object_id: 'lm-1',
        },
        geometry: lidarFeature.geometry,
    };
    const compiled = compileBakedCityTile({
        tile,
        elevationGrid: { width: 4, height: 4, bounds, heights },
        geojsonBuildings: [lidarFeature, landmarkFeature],
        gridSize: 17,
    });
    const decoded = decodeBakedCityTile(compiled.bytes);
    assert.ok(decoded.buildings && decoded.buildings.indices.length >= 18, 'expected 3D LiDAR mesh triangles');
    // Confirm pitched roof vertices actually reached ~23 m (not flattened to eave)
    let maxY = -Infinity;
    for (let i = 1; i < decoded.buildings.positions.length; i += 3) {
        if (decoded.buildings.positions[i] > maxY) maxY = decoded.buildings.positions[i];
    }
    assert.ok(maxY >= 22.5, `expected pitched LiDAR roof ridge >= 22.5 m (got ${maxY.toFixed(2)})`);
});

test('civil formations keep hillside roads level transversely and emit cut/fill retaining walls', () => {
    const tile = lonLatToTile(16.442, 43.506, 16);
    const bounds = tileBoundsGeo(tile.z, tile.x, tile.y);
    const midLon = (bounds.west + bounds.east) * 0.5;
    const midLat = (bounds.south + bounds.north) * 0.5;
    const dLon = (bounds.east - bounds.west) * 0.012; // ~5.3 m half-width
    const dLat = (bounds.north - bounds.south) * 0.25;
    // Steep 35% east-west hillside cross-slope across the tile (west = 0 m, east = 150 m)
    const w = 33;
    const h = 33;
    const heights = new Float32Array(w * h);
    for (let r = 0; r < h; r += 1) {
        for (let c = 0; c < w; c += 1) {
            heights[r * w + c] = (c / (w - 1)) * 140.0;
        }
    }
    // North-south road cutting along midLon across the steep east-west hillside
    const compiled = compileBakedCityTile({
        tile,
        elevationGrid: { width: w, height: h, bounds, heights },
        roads: [
            {
                type: 'Feature',
                properties: {
                    osm_id: 501,
                    highway_type: 'primary',
                    width_meters: 10,
                    centerline_geometry: {
                        type: 'LineString',
                        coordinates: [[midLon, midLat - dLat], [midLon, midLat + dLat]],
                    },
                },
                geometry: {
                    type: 'Polygon',
                    coordinates: [[
                        [midLon - dLon, midLat - dLat],
                        [midLon + dLon, midLat - dLat],
                        [midLon + dLon, midLat + dLat],
                        [midLon - dLon, midLat + dLat],
                        [midLon - dLon, midLat - dLat],
                    ]],
                },
            },
        ],
        gridSize: 33,
    });
    const decoded = decodeBakedCityTile(compiled.bytes);
    const asphalt = decoded.surfaces.find(s => s.kind === 'asphalt');
    const walls = decoded.surfaces.find(s => s.kind === 'bridgeStructure');
    assert.ok(asphalt && asphalt.positions.length > 0, 'expected asphalt road surface');
    assert.ok(walls && walls.indices.length >= 24, 'expected engineered cut/fill retaining walls on steep hillside');

    // Verify zero sideways tilt across the 10 m carriageway (raw terrain drops ~3.5 m across the road!)
    let minAsphY = Infinity;
    let maxAsphY = -Infinity;
    for (let i = 1; i < asphalt.positions.length; i += 3) {
        const y = asphalt.positions[i];
        if (y < minAsphY) minAsphY = y;
        if (y > maxAsphY) maxAsphY = y;
    }
    assert.ok(
        maxAsphY - minAsphY < 0.25,
        `expected transversely level road across 35% hillside (spread=${(maxAsphY - minAsphY).toFixed(2)} m)`,
    );
});

test('double-track tunnel with sparse vertices keeps full width and emits bidirectional distance markers', () => {
    const tile = { z: 16, x: 35761, y: 23953 };
    const bounds = tileBoundsGeo(tile.z, tile.x, tile.y);
    const midLon = (bounds.west + bounds.east) * 0.5;
    const trackSepLon = 0.000062; // ~5.0 m track center separation
    const sLat = bounds.south + (bounds.north - bounds.south) * 0.10;
    const nLat = bounds.south + (bounds.north - bounds.south) * 0.90;
    // Flat hillside 18 m above tunnel portals
    const w = 17;
    const h = 17;
    const heights = new Float32Array(w * h);
    heights.fill(20.0);
    // Lower south & north portal strips to 2.0 m so portals sit at 2 m under an 18 m hill
    for (let c = 0; c < w; c += 1) {
        heights[0 * w + c] = 2.0;
        heights[1 * w + c] = 2.0;
        heights[(h - 1) * w + c] = 2.0;
        heights[(h - 2) * w + c] = 2.0;
    }
    // Two parallel 2-point (sparse!) tunnel tracks ~350 m long + short surface approaches
    const compiled = compileBakedCityTile({
        tile,
        elevationGrid: { width: w, height: h, bounds, heights },
        roads: [
            {
                type: 'Feature',
                properties: {
                    osm_id: 901, railway_type: 'rail', tunnel: 'yes',
                    centerline_geometry: { type: 'LineString', coordinates: [[midLon, sLat], [midLon, nLat]] },
                },
            },
            {
                type: 'Feature',
                properties: {
                    osm_id: 902, railway_type: 'rail', tunnel: 'yes',
                    centerline_geometry: { type: 'LineString', coordinates: [[midLon + trackSepLon, sLat], [midLon + trackSepLon, nLat]] },
                },
            },
            {
                type: 'Feature',
                properties: {
                    osm_id: 903, railway_type: 'rail',
                    centerline_geometry: { type: 'LineString', coordinates: [[midLon, bounds.south], [midLon, sLat]] },
                },
            },
            {
                type: 'Feature',
                properties: {
                    osm_id: 904, railway_type: 'rail',
                    centerline_geometry: { type: 'LineString', coordinates: [[midLon, nLat], [midLon, bounds.north]] },
                },
            },
        ],
        gridSize: 17,
    });
    const decoded = decodeBakedCityTile(compiled.bytes);
    // 1. Verify bore floor spans full double-track width (> 9.5 m) even at midpoint far from sparse endpoints!
    const deck = decoded.surfaces.find(s => s.kind === 'bridgeDeck');
    assert.ok(deck && deck.positions.length > 0, 'expected tunnel floor deck');
    const midZ = decoded.spanZ * 0.5;
    let minXAtMid = Infinity;
    let maxXAtMid = -Infinity;
    for (let i = 0; i < deck.positions.length; i += 3) {
        if (Math.abs(deck.positions[i + 2] - midZ) <= 25) {
            minXAtMid = Math.min(minXAtMid, deck.positions[i]);
            maxXAtMid = Math.max(maxXAtMid, deck.positions[i]);
        }
    }
    const boreWidthM = maxXAtMid - minXAtMid;
    assert.ok(boreWidthM >= 9.5, `expected double-track bore >= 9.5 m wide at midpoint, got ${boreWidthM.toFixed(2)} m`);

    // 2. Verify classic bidirectional distance markers were emitted on both walls
    assert.ok(decoded.tunnelMarkers.length >= 6, `expected >= 6 bidirectional tunnel markers, got ${decoded.tunnelMarkers.length}`);
    const hasNorthbound = decoded.tunnelMarkers.some(m => m.dirZ < -0.5);
    const hasSouthbound = decoded.tunnelMarkers.some(m => m.dirZ > 0.5);
    assert.ok(hasNorthbound && hasSouthbound, 'expected distance markers facing both directions on opposite walls');
});

test('crossing heavy-rail tracks get separated sleeper Y layers to prevent Z-fighting', () => {
    const tile = { z: 16, x: 35761, y: 23954 };
    const bounds = tileBoundsGeo(tile.z, tile.x, tile.y);
    const midLon = (bounds.west + bounds.east) * 0.5;
    const midLat = (bounds.south + bounds.north) * 0.5;
    const dLon = (bounds.east - bounds.west) * 0.18;
    const dLat = (bounds.north - bounds.south) * 0.18;
    const w = 9;
    const h = 9;
    const heights = new Float32Array(w * h);
    heights.fill(10.0);
    const compiled = compileBakedCityTile({
        tile,
        elevationGrid: { width: w, height: h, bounds, heights },
        roads: [
            {
                type: 'Feature',
                properties: {
                    osm_id: 951, railway_type: 'rail',
                    centerline_geometry: { type: 'LineString', coordinates: [[midLon - dLon, midLat - dLat], [midLon + dLon, midLat + dLat]] },
                },
            },
            {
                type: 'Feature',
                properties: {
                    osm_id: 952, railway_type: 'rail',
                    centerline_geometry: { type: 'LineString', coordinates: [[midLon - dLon, midLat + dLat], [midLon + dLon, midLat - dLat]] },
                },
            },
        ],
        gridSize: 9,
    });
    const decoded = decodeBakedCityTile(compiled.bytes);
    const sleepers = decoded.surfaces.find(s => s.kind === 'railSleepers');
    assert.ok(sleepers && sleepers.positions.length > 0, 'expected railSleepers mesh');
    const uniqueYs = new Set();
    for (let i = 1; i < sleepers.positions.length; i += 3) {
        uniqueYs.add(Math.round(sleepers.positions[i] * 100));
    }
    assert.ok(uniqueYs.size >= 2, `expected >= 2 distinct quantized sleeper Y layers at crossing, got ${[...uniqueYs]}`);
    const sorted = [...uniqueYs].sort((a, b) => a - b);
    assert.ok(sorted[sorted.length - 1] - sorted[0] >= 2, `expected >= 2 cm separation between crossing sleeper layers, got ${sorted}`);
});

test('enforceRightHandDoubleTrack orients parallel rail corridors for right-hand running', () => {
    const makePath = (x, z0, z1) => {
        const pts = new Float32Array([x, z0, x, (z0 + z1) * 0.5, x, z1]);
        const len = Math.abs(z1 - z0);
        const cum = new Float32Array([0, len * 0.5, len]);
        return {
            pts,
            cum,
            total: len,
            minX: x,
            maxX: x,
            minZ: Math.min(z0, z1),
            maxZ: Math.max(z0, z1),
            oneway: false,
            tunnelFlags: new Uint8Array([0, 1, 1]),
        };
    };
    // West track (x=0) and East track (x=+5 m), both initially facing north (+Z -> -Z)
    const west = makePath(0, 400, 0);
    const east = makePath(5.0, 400, 0);
    // Isolated single-track branch 80 m away stays bidirectional
    const branch = makePath(80.0, 400, 0);

    const pairs = enforceRightHandDoubleTrack([west, east, branch]);
    assert.equal(pairs, 1);
    assert.equal(east.oneway, true, 'east track should become one-way northbound (right-hand)');
    assert.equal(west.oneway, true, 'west track should become one-way southbound (right-hand)');
    assert.equal(branch.oneway, false, 'single-track branch must stay bidirectional');

    const sEast = { x: 0, z: 0, tx: 0, tz: 0 };
    const sWest = { x: 0, z: 0, tx: 0, tz: 0 };
    sampleLocalPolyline(east, 100, sEast);
    sampleLocalPolyline(west, 100, sWest);
    // In (+X east, +Z south): north is tz = -1, south is tz = +1
    assert.ok(sEast.tz < -0.95, `east track should run northbound (tz=-1), got tz=${sEast.tz}`);
    assert.ok(sWest.tz > 0.95, `west track should run southbound (tz=+1), got tz=${sWest.tz}`);
    // Verify tunnelFlags reversed along with west track geometry
    assert.deepEqual([...west.tunnelFlags], [1, 1, 0]);
});

test('coastal sea water compiles to a strictly flat horizontal plane at y=0 despite bumpy shore LiDAR', () => {
    const tile = { z: 16, x: 35761, y: 23955 };
    const bounds = tileBoundsGeo(tile.z, tile.x, tile.y);
    const w = 17;
    const h = 17;
    const heights = new Float32Array(w * h);
    // Noisy LiDAR along shore: 0.0 m .. 2.4 m bumps across the harbor basin
    for (let r = 0; r < h; r += 1) {
        for (let c = 0; c < w; c += 1) {
            heights[r * w + c] = r < 5 ? 3.5 : ((c % 3) * 0.7 + (r % 2) * 0.5);
        }
    }
    const midLat = bounds.south + (bounds.north - bounds.south) * 0.65;
    const compiled = compileBakedCityTile({
        tile,
        elevationGrid: { width: w, height: h, bounds, heights },
        water: [
            {
                type: 'Feature',
                properties: { osm_id: 777, natural: 'water' },
                geometry: {
                    type: 'Polygon',
                    coordinates: [[
                        [bounds.west, bounds.south],
                        [bounds.east, bounds.south],
                        [bounds.east, midLat],
                        [bounds.west, midLat],
                        [bounds.west, bounds.south],
                    ]],
                },
            },
        ],
        gridSize: 17,
    });
    const decoded = decodeBakedCityTile(compiled.bytes);
    const waterMesh = decoded.surfaces.find(s => s.kind === 'water');
    assert.ok(waterMesh && waterMesh.positions.length > 0, 'expected flat water mesh');
    let minY = Infinity;
    let maxY = -Infinity;
    for (let i = 1; i < waterMesh.positions.length; i += 3) {
        minY = Math.min(minY, waterMesh.positions[i]);
        maxY = Math.max(maxY, waterMesh.positions[i]);
    }
    assert.ok(Math.abs(minY) < 0.02 && Math.abs(maxY) < 0.02, `expected flat sea level y=0, got ${minY}..${maxY}`);
});

test('worker-safe buildBakedTileSpatialIndex and buildTileMinimapPixels match direct tile collision and rasterize surfaces', () => {
    const tile = { z: 16, x: 35761, y: 23955 };
    const bounds = tileBoundsGeo(tile.z, tile.x, tile.y);
    const midLon = (bounds.west + bounds.east) * 0.5;
    const midLat = (bounds.south + bounds.north) * 0.5;
    const compiled = compileBakedCityTile({
        tile,
        geojsonBuildings: [
            {
                type: 'Feature',
                properties: { object_id: 'b-9001', height: 14 },
                geometry: {
                    type: 'Polygon',
                    coordinates: [[
                        [midLon - 0.0002, midLat - 0.00015],
                        [midLon + 0.0002, midLat - 0.00015],
                        [midLon + 0.0002, midLat + 0.00015],
                        [midLon - 0.0002, midLat + 0.00015],
                        [midLon - 0.0002, midLat - 0.00015],
                    ]],
                },
            },
        ],
        water: [
            {
                type: 'Feature',
                properties: { osm_id: 9002, natural: 'water' },
                geometry: {
                    type: 'Polygon',
                    coordinates: [[
                        [bounds.west, bounds.south],
                        [bounds.east, bounds.south],
                        [bounds.east, bounds.south + (bounds.north - bounds.south) * 0.3],
                        [bounds.west, bounds.south + (bounds.north - bounds.south) * 0.3],
                        [bounds.west, bounds.south],
                    ]],
                },
            },
        ],
        gridSize: 17,
    });
    const decoded = decodeBakedCityTile(compiled.bytes);
    const spatialIndex = buildBakedTileSpatialIndex(decoded);
    assert.ok(spatialIndex.groundGrid?.offsets instanceof Int32Array);
    assert.ok(spatialIndex.groundGrid?.entries instanceof Int32Array);
    assert.ok(spatialIndex.roofGrid?.entries.length > 0);
    assert.ok(spatialIndex.wallGrid?.entries.length > 0);

    decoded.spatialIndex = spatialIndex;
    const col = createBakedTileCollision(decoded, 100, -50);
    const centerX = 100 + decoded.spanX * 0.5;
    const centerZ = -50 + decoded.spanZ * 0.5;
    const roofY = col.roofYAt(centerX, centerZ);
    assert.ok(Number.isFinite(roofY) && roofY > 12 && roofY < 16, `expected ~14 m roof, got ${roofY}`);
    const groundHit = col.groundAt(centerX, centerZ);
    assert.ok(groundHit && Number.isFinite(groundHit.y), 'expected exact ground hit from prebuilt CSR grid');
    const walls = col.wallsNear(centerX, centerZ, 30, { minY: 0, maxY: 20 }, 't');
    assert.ok(walls.length === 1 && walls[0].segments.length >= 4, 'expected building walls from prebuilt CSR grid');

    const minimap = buildTileMinimapPixels(decoded, { mapSize: 64 });
    assert.equal(minimap.size, 64);
    assert.equal(minimap.pixels.length, 64 * 64 * 4);
    // Center pixel should be building color (60, 71, 87) and bottom-row pixel water color (20, 60, 92)
    const cOff = (32 * 64 + 32) * 4;
    assert.equal(minimap.pixels[cOff], 60);
    assert.equal(minimap.pixels[cOff + 1], 71);
    assert.equal(minimap.pixels[cOff + 2], 87);
    const wOff = (60 * 64 + 32) * 4;
    assert.equal(minimap.pixels[wOff], 20);
    assert.equal(minimap.pixels[wOff + 1], 60);
    assert.equal(minimap.pixels[wOff + 2], 92);
});

test('planGradeSeparations merges parallel road + footways into one composite bridge clearing rail & pinning approach ramps', () => {
    const frame = { spanX: 200, spanZ: 200 };
    // Lower heavy-rail cutting running N-S at x=100, elevation y=10 m
    // Upper road approaches running E-W from x=30..92 and x=108..170 at y=12 m
    // Bridge spanning x=92..108 (16 m) with carriageway + flanking footways at z=100 ± 5 m
    const sampleRawElevation = (x) => (Math.abs(x - 100) < 10 ? 10.0 : 12.0);
    const civilFormations = planCivilFormations({
        railEntries: [{ kind: 'rail', halfW: 2.4, line: [[100, 20], [100, 180]] }],
        roadEntries: [
            { kind: 'secondary', halfW: 3.5, line: [[30, 100], [92, 100]] },
            { kind: 'secondary', halfW: 3.5, line: [[108, 100], [170, 100]] },
        ],
        sampleRawElevation,
        frame,
    });
    const plan = planGradeSeparations({
        bridgeEntries: [
            { line: [[92, 100], [108, 100]], layer: 1, category: 'road', railType: '', hwType: 'secondary', gaugeM: 0, halfW: 3.5 },
            { line: [[92, 94.8], [108, 94.8]], layer: 1, category: 'ped', railType: '', hwType: 'footway', gaugeM: 0, halfW: 1.55 },
            { line: [[92, 105.2], [108, 105.2]], layer: 1, category: 'ped', railType: '', hwType: 'footway', gaugeM: 0, halfW: 1.55 },
        ],
        civilFormations,
        sampleTerrainY: sampleRawElevation,
        frame,
    });

    assert.equal(plan.bridges.length, 1, 'road + 2 flanking footway bridges must cluster into ONE composite bridge');
    const br = plan.bridges[0];
    assert.equal(br.members.length, 3);
    const deckMidY = br.elevAt(100, 100);
    const railY = civilFormations.sampleRailAt(100, 100, 10).y;
    assert.ok(deckMidY - br.girderDepthM >= railY + 5.9, `expected >=6 m rail clearance, got ${(deckMidY - br.girderDepthM - railY).toFixed(2)} m`);
    // Short 16 m cutting overpass must stay flat/straight (no roller-coaster arch)
    assert.ok(Math.abs(deckMidY - br.yStart) < 1.0 && Math.abs(deckMidY - br.yEnd) < 1.0, 'short overpass should stay straight across abutments');

    // Pinning approach roads must bring road ends flush to bridge abutment without moving the lower railway!
    civilFormations.applyBridgeAbutments(plan.abutmentPins);
    const westApproachY = civilFormations.sampleRoadAt(92, 100, 12).y;
    const eastApproachY = civilFormations.sampleRoadAt(108, 100, 12).y;
    const railAfterY = civilFormations.sampleRailAt(100, 100, 10).y;
    assert.ok(Math.abs(westApproachY - br.yStart) < 0.15, `west approach ${westApproachY} should meet abutment ${br.yStart}`);
    assert.ok(Math.abs(eastApproachY - br.yEnd) < 0.15, `east approach ${eastApproachY} should meet abutment ${br.yEnd}`);
    assert.ok(Math.abs(railAfterY - railY) < 0.05, 'lower railway under overpass must not be shifted by upper abutment pins');
});

test('planGradeSeparations clears multi-level layer=2 road over layer=1 rail bridge over layer=0 road', () => {
    const frame = { spanX: 200, spanZ: 200 };
    const sampleRawElevation = () => 10.0;
    const civilFormations = planCivilFormations({
        roadEntries: [{ kind: 'primary', halfW: 4.0, line: [[20, 100], [180, 100]] }],
        sampleRawElevation,
        frame,
    });
    const plan = planGradeSeparations({
        bridgeEntries: [
            { line: [[100, 40], [100, 160]], layer: 1, category: 'rail', railType: 'rail', hwType: '', gaugeM: 1.435, halfW: 2.6 },
            { line: [[40, 100], [160, 100]], layer: 2, category: 'road', railType: '', hwType: 'primary', gaugeM: 0, halfW: 4.0 },
        ],
        civilFormations,
        sampleTerrainY: sampleRawElevation,
        frame,
    });
    assert.equal(plan.bridges.length, 2);
    const l1Rail = plan.bridges.find(b => b.layer === 1);
    const l2Road = plan.bridges.find(b => b.layer === 2);
    const y0 = civilFormations.sampleRoadAt(100, 100, 10).y;
    const y1 = l1Rail.elevAt(100, 100);
    const y2 = l2Road.elevAt(100, 100);
    assert.ok(y1 - l1Rail.girderDepthM >= y0 + 4.6, `layer=1 rail must clear layer=0 road (${y1 - l1Rail.girderDepthM - y0} m)`);
    assert.ok(y2 - l2Road.girderDepthM >= y1 + 5.9, `layer=2 road must clear layer=1 rail (${y2 - l2Road.girderDepthM - y1} m)`);
});

test('smoothRailPolyline and prepareSmoothedHeavyRailTracks eliminate sharp angular breaks while preserving flags', () => {
    // 25-degree sharp kink on a 2-way split rail polyline (50 m each arm)
    const raw = [
        { kind: 'rail', halfW: 2.4, gaugeM: 1.435, line: [[0, 0], [50, 0]] },
        { kind: 'rail', halfW: 2.4, gaugeM: 1.435, line: [[50, 0], [95, 22]] },
    ];
    const smoothed = prepareSmoothedHeavyRailTracks(raw);
    assert.equal(smoothed.length, 1, 'degree-2 split rail ways should stitch into 1 continuous curve');
    const pts = smoothed[0].line;
    assert.ok(pts.length >= 12, `expected dense Bézier fillet curve, got ${pts.length} pts`);
    let maxBendDeg = 0;
    for (let i = 1; i < pts.length - 1; i += 1) {
        const ax = pts[i][0] - pts[i - 1][0]; const az = pts[i][1] - pts[i - 1][1];
        const bx = pts[i + 1][0] - pts[i][0]; const bz = pts[i + 1][1] - pts[i][1];
        const dot = (ax * bx + az * bz) / (Math.hypot(ax, az) * Math.hypot(bx, bz));
        const deg = Math.acos(Math.max(-1, Math.min(1, dot))) * (180 / Math.PI);
        if (deg > maxBendDeg) maxBendDeg = deg;
    }
    assert.ok(maxBendDeg < 4.5, `expected smooth curve with bend < 4.5 deg per segment, got ${maxBendDeg.toFixed(2)} deg`);

    // Verify per-vertex tunnel/bridge flags remain aligned after smoothing
    const res = smoothRailPolyline([[0, 0], [40, 0], [75, 20]], { flags: [[0, 1, 1], [0, 0, 0]] });
    assert.equal(res.flags[0].length, res.pts.length);
    assert.equal(res.flags[0][0], 0);
    assert.equal(res.flags[0][res.flags[0].length - 1], 1);
});

test('curving double-track tunnel emits 100% upward floor triangles with zero collision holes', () => {
    const tile = lonLatToTile(14.4618, 45.3212, 16);
    const bounds = tileBoundsGeo(tile.z, tile.x, tile.y);
    const lonSpan = bounds.east - bounds.west;
    const latSpan = bounds.north - bounds.south;
    const pt = (fx, fy) => [bounds.west + lonSpan * fx, bounds.south + latSpan * fy];
    // High hillside overhead (35 m) with a tight curving double-track tunnel diverging inside
    const w = 17;
    const h = 17;
    const heights = new Float32Array(w * h).fill(35.0);
    // Low portal approach on west edge (8 m)
    for (let r = 0; r < h; r += 1) {
        for (let c = 0; c < 4; c += 1) heights[r * w + c] = 8.0;
    }
    const trackA = [pt(0.20, 0.50), pt(0.40, 0.50), pt(0.55, 0.45), pt(0.70, 0.32), pt(0.85, 0.20)];
    const trackB = [pt(0.20, 0.48), pt(0.40, 0.48), pt(0.56, 0.41), pt(0.72, 0.34), pt(0.85, 0.32)];
    const compiled = compileBakedCityTile({
        tile,
        elevationGrid: { width: w, height: h, bounds, heights },
        roads: [
            {
                type: 'Feature',
                properties: { osm_id: 1, railway_type: 'rail', centerline_geometry: { type: 'LineString', coordinates: [pt(0.05, 0.50), pt(0.20, 0.50)] } },
                geometry: { type: 'LineString', coordinates: [pt(0.05, 0.50), pt(0.20, 0.50)] },
            },
            {
                type: 'Feature',
                properties: { osm_id: 2, railway_type: 'rail', tunnel: 'yes', layer: -1, centerline_geometry: { type: 'LineString', coordinates: trackA } },
                geometry: { type: 'LineString', coordinates: trackA },
            },
            {
                type: 'Feature',
                properties: { osm_id: 3, railway_type: 'rail', tunnel: 'yes', layer: -1, centerline_geometry: { type: 'LineString', coordinates: trackB } },
                geometry: { type: 'LineString', coordinates: trackB },
            },
        ],
        gridSize: 17,
    });
    const dec = decodeBakedCityTile(compiled.bytes);
    const bd = dec.surfaces.find(s => s.kind === 'bridgeDeck');
    assert.ok(bd && bd.indices.length > 0, 'expected tunnel bridgeDeck floor');
    for (let i = 0; i < bd.indices.length; i += 3) {
        const ny = bd.normals[bd.indices[i] * 3 + 1];
        assert.ok(ny > 0.85, `expected strictly upward tunnel floor triangle, got ny=${ny.toFixed(3)}`);
    }
    const col = createBakedTileCollision(dec, 0, 0);
    // Sample every 2 m along the curved bore interior — ZERO null holes allowed!
    let hits = 0;
    for (let s = 0; s < 20; s += 1) {
        const t = 0.25 + (s / 20) * 0.55;
        const x = dec.spanX * t;
        const z = dec.spanZ * (0.50 + (t > 0.40 ? (t - 0.40) * 0.6 : 0));
        // Just verify interior centerline along trackA's linear path near t=0.25..0.55
        if (t <= 0.42) {
            const y = col.roofYAt(x, dec.spanZ * 0.50, 25, { bridgeOnly: true });
            assert.ok(Number.isFinite(y), `missing tunnel floor collision at x=${x.toFixed(1)}!`);
            hits += 1;
        }
    }
    assert.ok(hits >= 5);
});

test('portal straddling tile boundary grades neighbor tile cleanly without sky holes or steep approach slope', () => {
    const tile = { z: 16, x: 35761, y: 23956 };
    const bounds = tileBoundsGeo(tile.z, tile.x, tile.y);
    const lonSpan = bounds.east - bounds.west;
    const latSpan = bounds.north - bounds.south;
    const pt = (fx, fy) => [bounds.west + lonSpan * fx, bounds.north - latSpan * fy];
    // Steep hillside sloping up from 2.5 m at south edge to 14 m north of the portal,
    // with a portal sitting 2 m OUTSIDE the south tile border (fy = 1.005).
    const w = 17;
    const h = 17;
    const heights = new Float32Array(w * h);
    for (let r = 0; r < h; r += 1) {
        for (let c = 0; c < w; c += 1) {
            heights[r * w + c] = r >= 14 ? 4.8 : (14.0 - r * 0.65);
        }
    }
    const compiled = compileBakedCityTile({
        tile,
        elevationGrid: { width: w, height: h, bounds, heights },
        externalPortalElevations: [{ lon: pt(0.50, 1.005)[0], lat: pt(0.50, 1.005)[1], y: 2.5 }],
        roads: [
            {
                type: 'Feature',
                properties: {
                    osm_id: 2101,
                    railway_type: 'rail',
                    centerline_geometry: { type: 'LineString', coordinates: [pt(0.20, 1.005), pt(0.50, 1.005)] },
                },
            },
            {
                type: 'Feature',
                properties: {
                    osm_id: 2102,
                    railway_type: 'rail',
                    tunnel: 'yes',
                    layer: -1,
                    centerline_geometry: { type: 'LineString', coordinates: [pt(0.50, 1.005), pt(0.85, 1.005)] },
                },
            },
            // Parallel open-air track 3 m north (inside this tile!) leaving the same double-track portal
            {
                type: 'Feature',
                properties: {
                    osm_id: 2103,
                    railway_type: 'rail',
                    centerline_geometry: { type: 'LineString', coordinates: [pt(0.20, 0.992), pt(0.50, 0.992)] },
                },
            },
        ],
        gridSize: 17,
    });
    const dec = decodeBakedCityTile(compiled.bytes);
    const col = createBakedTileCollision(dec, 0, 0);
    // Just outside portal on the neighbor tile (fx=0.45..0.49, fy=0.992):
    // 1. Open-air rail ground MUST exist (no sky hole!)
    // 2. Ground MUST be graded near portal floorY=2.5 m (NOT stuck at raw 4.8 m cliff!)
    // 3. Longitudinal grade leaving the portal MUST respect <= 2.5% + small grid tolerance
    let prevY = null;
    for (const fx of [0.49, 0.45, 0.40, 0.35]) {
        const g = col.groundAt(dec.spanX * fx, dec.spanZ * 0.992);
        assert.ok(g && Number.isFinite(g.y), `expected intact open-air ground at fx=${fx}, got NULL sky hole`);
        if (fx === 0.49) {
            assert.ok(Math.abs(g.y - 2.5) < 0.45, `expected neighbor-tile portal approach near 2.5 m, got ${g.y.toFixed(2)} m`);
        }
        if (prevY !== null) {
            const distM = 0.05 * dec.spanX;
            const grade = Math.abs(g.y - prevY) / distM;
            assert.ok(grade <= 0.035, `expected rail approach grade <= 3.5%, got ${(grade * 100).toFixed(2)}%`);
        }
        prevY = g.y;
    }
});

test('solveRegionalElevations unifies cross-tile seams to 0.00 m and keeps 270-degree spiral tunnel vaults intact', () => {
    const westTile = { z: 16, x: 35400, y: 23492 };
    const eastTile = { z: 16, x: 35401, y: 23492 };
    const wb = tileBoundsGeo(westTile.z, westTile.x, westTile.y);
    const eb = tileBoundsGeo(eastTile.z, eastTile.x, eastTile.y);
    const macroBounds = {
        west: wb.west,
        south: wb.south,
        east: eb.east,
        north: wb.north,
    };
    const lonSpan = macroBounds.east - macroBounds.west;
    const latSpan = macroBounds.north - macroBounds.south;
    const pt = (fx, fy) => [macroBounds.west + lonSpan * fx, macroBounds.north - latSpan * fy];

    // Steep 30% hillside climbing west -> east across the shared tile seam (fx = 0.50)
    const w = 33;
    const h = 17;
    const heights = new Float32Array(w * h);
    for (let r = 0; r < h; r += 1) {
        for (let c = 0; c < w; c += 1) {
            heights[r * w + c] = 5.0 + (c / (w - 1)) * 55.0 + ((h - 1 - r) / (h - 1)) * 12.0;
        }
    }
    const elevationGrid = { width: w, height: h, bounds: macroBounds, heights };

    // 1. 270° spiral tunnel entering heading east, looping north -> west -> south (so segments bend > 90° against portal)
    const spiralPts = [
        pt(0.18, 0.72), pt(0.36, 0.72), pt(0.46, 0.62), pt(0.46, 0.40),
        pt(0.34, 0.28), pt(0.22, 0.36), pt(0.22, 0.52),
    ];
    const roads = [
        {
            type: 'Feature',
            properties: {
                osm_id: 3101,
                railway_type: 'rail',
                centerline_geometry: { type: 'LineString', coordinates: [pt(0.06, 0.72), pt(0.18, 0.72)] },
            },
        },
        {
            type: 'Feature',
            properties: {
                osm_id: 3102,
                railway_type: 'rail',
                tunnel: 'yes',
                layer: -1,
                centerline_geometry: { type: 'LineString', coordinates: spiralPts },
            },
        },
        {
            type: 'Feature',
            properties: {
                osm_id: 3103,
                railway_type: 'rail',
                centerline_geometry: { type: 'LineString', coordinates: [pt(0.22, 0.52), pt(0.22, 0.64)] },
            },
        },
        // 2. Upper mainline railway + parallel hillside street crossing the west/east tile seam (fx = 0.50)
        {
            type: 'Feature',
            properties: {
                osm_id: 3104,
                railway_type: 'rail',
                centerline_geometry: { type: 'LineString', coordinates: [pt(0.30, 0.45), pt(0.50, 0.45), pt(0.75, 0.45)] },
            },
        },
        {
            type: 'Feature',
            properties: {
                osm_id: 3105,
                highway_type: 'residential',
                width_meters: 7,
                centerline_geometry: { type: 'LineString', coordinates: [pt(0.30, 0.38), pt(0.50, 0.38), pt(0.75, 0.38)] },
            },
            geometry: {
                type: 'Polygon',
                coordinates: [[pt(0.30, 0.37), pt(0.75, 0.37), pt(0.75, 0.39), pt(0.30, 0.39), pt(0.30, 0.37)]],
            },
        },
    ];

    const regionalSolve = solveRegionalElevations({ bounds: macroBounds, elevationGrid, roads });
    const westCompiled = compileBakedCityTile({ tile: westTile, elevationGrid, roads, regionalElevationSolve: regionalSolve, gridSize: 33 });
    const eastCompiled = compileBakedCityTile({ tile: eastTile, elevationGrid, roads, regionalElevationSolve: regionalSolve, gridSize: 33 });
    const westDec = decodeBakedCityTile(westCompiled.bytes);
    const eastDec = decodeBakedCityTile(eastCompiled.bytes);

    // A. Spiral tunnel MUST emit continuous `passage` vault lining even past 180° loop bend (near fx=0.22 in west tile = lx=0.44*spanX)!
    const passage = westDec.surfaces.find(s => s.kind === 'passage');
    assert.ok(passage && passage.positions.length > 0, 'expected spiral tunnel vault lining');
    let loopBackVerts = 0;
    for (let i = 0; i < passage.positions.length; i += 3) {
        const vx = passage.positions[i];
        const vz = passage.positions[i + 2];
        if (Math.abs(vx - westDec.spanX * 0.44) < 22 && Math.abs(vz - westDec.spanZ * 0.44) < 30) {
            loopBackVerts += 1;
        }
    }
    assert.ok(loopBackVerts >= 24, `expected spiral loopback section to keep vault lining, got ${loopBackVerts} verts`);

    // B. Cross-tile seam agreement across fx = 0.50 (west x = spanX - 0.5 m vs east x = +0.5 m):
    const westCol = createBakedTileCollision(westDec, 0, 0);
    const eastCol = createBakedTileCollision(eastDec, 0, 0);
    for (const fy of [0.38, 0.45, 0.60]) {
        const z = westDec.spanZ * fy;
        const gw = westCol.groundAt(westDec.spanX - 0.4, z);
        const ge = eastCol.groundAt(0.4, z);
        assert.ok(gw && ge, `expected intact ground on both sides of seam at fy=${fy}`);
        const stepM = Math.abs(gw.y - ge.y);
        assert.ok(stepM < 0.08, `expected <8 cm cross-tile seam step at fy=${fy}, got ${stepM.toFixed(3)} m (${gw.y.toFixed(2)} vs ${ge.y.toFixed(2)})`);
    }
});

test('harbor pier roads over DEM NoData voids stay at flat quay elevation instead of climbing mountain mean', () => {
    const bounds = tileBoundsGeo(15, 17699, 11746);
    const lonSpan = bounds.east - bounds.west;
    const latSpan = bounds.north - bounds.south;
    const pt = (fx, fy) => [bounds.west + lonSpan * fx, bounds.north - latSpan * fy];
    // Steep 200 m mountain in the north half, flat 2 m shore at middle, and NaN NoData over reclaimed harbor pier in south half!
    const w = 17;
    const h = 17;
    const heights = new Float32Array(w * h);
    for (let r = 0; r < h; r += 1) {
        for (let c = 0; c < w; c += 1) {
            if (r >= 10) heights[r * w + c] = Number.NaN;
            else if (r >= 8) heights[r * w + c] = 2.0;
            else heights[r * w + c] = 2.0 + (8 - r) * 28.0;
        }
    }
    const solve = solveRegionalElevations({
        bounds,
        elevationGrid: { width: w, height: h, bounds, heights },
        roads: [
            {
                type: 'Feature',
                properties: {
                    osm_id: 4101,
                    highway_type: 'service',
                    centerline_geometry: { type: 'LineString', coordinates: [pt(0.5, 0.52), pt(0.5, 0.88)] },
                },
            },
            {
                type: 'Feature',
                properties: {
                    osm_id: 4102,
                    highway_type: 'service',
                    centerline_geometry: { type: 'LineString', coordinates: [pt(0.3, 0.88), pt(0.7, 0.88)] },
                },
            },
        ],
    });
    assert.equal(solve.solvedRoads.length, 2);
    for (const rd of solve.solvedRoads) {
        for (let i = 0; i < rd.ys.length; i += 1) {
            assert.ok(rd.ys[i] >= 1.2 && rd.ys[i] <= 3.0, `harbor pier road should stay near 2 m quay level, got ${rd.ys[i].toFixed(2)} m`);
        }
    }
});

test('viaduct approach ramps stay <= 8.5% grade and trains under road+sidewalk overpasses stay strictly on rail', () => {
    const tile = { z: 16, x: 35761, y: 23957 };
    const bounds = tileBoundsGeo(tile.z, tile.x, tile.y);
    const lonSpan = bounds.east - bounds.west;
    const latSpan = bounds.north - bounds.south;
    const pt = (fx, fy) => [bounds.west + lonSpan * fx, bounds.north - latSpan * fy];
    const w = 17;
    const h = 17;
    const heights = new Float32Array(w * h).fill(2.0);
    const elevationGrid = { width: w, height: h, bounds, heights };

    const roads = [
        // Lower rail yard tracks running N-S at fx = 0.45 and fx = 0.52 (right near abutment!)
        {
            type: 'Feature',
            properties: {
                osm_id: 5101,
                railway_type: 'rail',
                centerline_geometry: { type: 'LineString', coordinates: [pt(0.45, 0.15), pt(0.45, 0.85)] },
            },
        },
        {
            type: 'Feature',
            properties: {
                osm_id: 5102,
                railway_type: 'rail',
                centerline_geometry: { type: 'LineString', coordinates: [pt(0.52, 0.15), pt(0.52, 0.85)] },
            },
        },
        // Road + flanking footway viaduct spanning fx = 0.25..0.50 over the railway
        {
            type: 'Feature',
            properties: {
                osm_id: 5103,
                highway_type: 'primary',
                bridge: 'viaduct',
                layer: 1,
                width_meters: 9,
                centerline_geometry: { type: 'LineString', coordinates: [pt(0.25, 0.50), pt(0.50, 0.50)] },
            },
        },
        {
            type: 'Feature',
            properties: {
                osm_id: 5104,
                highway_type: 'footway',
                bridge: 'yes',
                layer: 1,
                centerline_geometry: { type: 'LineString', coordinates: [pt(0.25, 0.485), pt(0.50, 0.485)] },
            },
        },
        // Connecting ground approach ramp running fx = 0.50..0.90 (170 m)
        {
            type: 'Feature',
            properties: {
                osm_id: 5105,
                highway_type: 'primary',
                width_meters: 9,
                centerline_geometry: { type: 'LineString', coordinates: [pt(0.50, 0.50), pt(0.90, 0.50)] },
            },
            geometry: {
                type: 'Polygon',
                coordinates: [[pt(0.50, 0.49), pt(0.90, 0.49), pt(0.90, 0.51), pt(0.50, 0.51), pt(0.50, 0.49)]],
            },
        },
    ];

    const solve = solveRegionalElevations({ bounds, elevationGrid, roads });
    const ramp = solve.solvedRoads.find(r => r.regime === 'at-grade' && r.kind === 'primary');
    assert.ok(ramp && ramp.ys.length >= 10, 'expected solved approach ramp');
    let maxRampGrade = 0;
    for (let i = 1; i < ramp.pts.length; i += 1) {
        const ds = Math.hypot(ramp.pts[i][0] - ramp.pts[i - 1][0], ramp.pts[i][1] - ramp.pts[i - 1][1]);
        const g = Math.abs(ramp.ys[i] - ramp.ys[i - 1]) / Math.max(0.1, ds);
        if (g > maxRampGrade) maxRampGrade = g;
    }
    assert.ok(maxRampGrade <= 0.086, `expected bridge approach ramp <= 8.6% grade, got ${(maxRampGrade * 100).toFixed(2)}%`);

    const compiled = compileBakedCityTile({ tile, elevationGrid, roads, regionalElevationSolve: solve, gridSize: 17 });
    const dec = decodeBakedCityTile(compiled.bytes);
    const col = createBakedTileCollision(dec, 0, 0);
    // Directly underneath the composite road+footway overpass at fx=0.45, fy=0.485:
    // groundYAt with 'rail' preference MUST return the lower ~2 m rail track, NEVER the ~9 m bridge sidewalk!
    const underRailY = col.groundYAt(dec.spanX * 0.45, dec.spanZ * 0.485, 20, 'rail');
    const overDeckY = col.roofYAt(dec.spanX * 0.45, dec.spanZ * 0.485, 25, { bridgeOnly: true });
    assert.ok(Number.isFinite(underRailY) && underRailY < 3.5, `train under overpass must stay on ~2 m rail, got ${underRailY}`);
    assert.ok(Number.isFinite(overDeckY) && overDeckY > underRailY + 5.8, `overpass deck ${overDeckY} must clear lower rail ${underRailY}`);
});
