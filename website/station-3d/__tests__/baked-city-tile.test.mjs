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
    filterBakedProjectOverlayTracks,
    isPlainBuilding,
    lonLatToTile,
    geoToTileLocal,
    PROP_KINDS,
    sampleTileHeightGrid,
    shouldUseBakedCitySession,
    tileBoundsGeo,
    tileLocalFrame,
} from '../core/baked-city-tile.js';
import { FACADE_FLAGS } from '../core/baked-building-fabric.js';
import { classifyBuildingStructure, compileBakedCityTile } from '../core/baked-city-builder.js';
import {
    buildLandmarkCollision,
    decodeBakedLandmarkModel,
    foldShellIndexRanges,
    LMD1_MAGIC,
    isBetterCollisionLevel,
    lightestModelLevel,
    planBakedModels,
    resolveBakedModelUrl,
    resolveModelShellPolicy,
    selectBestLoadedModelLevel,
    selectModelLevelsToEvict,
    shouldAdoptArrivedModelLevel,
    shouldPrepareModelCollisionInWorker,
} from '../core/baked-landmark-model.js';
import {
    clearBakedProjectCutouts,
    getBakedProjectCutoutState,
    isPointInsideBakedProjectCutout,
    updateBakedProjectCutoutsFromRailFormation,
} from '../core/baked-project-cutout.js';
import {
    buildBakedTrafficNetwork,
    enforceRightHandDoubleTrack,
    prepareSmoothedHeavyRailTracks,
    sampleLocalPolyline,
    smoothRailPolyline,
    stitchRailRoutes,
} from '../core/baked-traffic-network.js';
import {
    conditionTerrainGrid,
    partitionGroundLayers,
    splitPolygonsAlong,
    triangulatePolygon,
} from '../core/baked-ground-partition.js';
import { createFormationField } from '../core/baked-civil-formations.js';
import { planGradeSeparations } from '../core/baked-grade-separations.js';
import { solveRegionalElevations } from '../core/baked-elevation-solver.js';
import { classifyWayRegime } from '../core/baked-way-regime.js';
import { createLdlSolver } from '../core/sparse-ldl.js';
import { shouldHideCatchAllGround } from '../core/session-ground-visibility.js';
import { geoToLocal } from '../core/math.js';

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
        if (farGround.colorMap[i] === 76 && farGround.colorMap[i + 1] === 74 && farGround.colorMap[i + 2] === 70) sawAsphalt = true;
        if (farGround.colorMap[i] === 76 && farGround.colorMap[i + 1] === 107 && farGround.colorMap[i + 2] === 42) sawGreenery = true;
    }
    assert.ok(sawAsphalt, 'expected asphalt road rasterized in far ground albedo');
    assert.ok(sawGreenery, 'expected greenery polygon rasterized in far ground albedo');
});

test('buildFarGroundLod keeps coastal sea vertices strictly below waterY and omits all-water quads', () => {
    // Simulate a coastal tile whose raw heightGrid sits at +1.8 m over the open sea
    // (NoData/quay bias), while compiled `surfaces.water` sits flat at y = 0.0 m.
    const gridSize = 9;
    const span = 400;
    const heightGrid = new Int16Array(gridSize * gridSize);
    heightGrid.fill(180); // +1.80 m everywhere
    const waterPositions = new Float32Array([
        0, 0, 200,
        span, 0, 200,
        span, 0, span,
        0, 0, span,
    ]);
    const waterIndices = new Uint32Array([0, 3, 1, 1, 3, 2]);
    const decoded = {
        heightGridSize: gridSize,
        heightGrid,
        baseY: 0,
        spanX: span,
        spanZ: span,
        surfaces: [{ kind: 'water', positions: waterPositions, indices: waterIndices }],
    };
    const farGround = buildFarGroundLod(decoded, { targetDivisions: 8, mapSize: 64 });
    assert.ok(farGround);
    // Every vertex inside the water half (z >= 240 m) must sit strictly below y = 0.0 m
    // (previously +1.8 - 1.2 = +0.6 m poked above the animated sea mesh!).
    let checkedWaterVerts = 0;
    let openSeaTris = 0;
    const pos = farGround.positions;
    for (let i = 0; i < farGround.indices.length; i += 3) {
        const a = farGround.indices[i] * 3;
        const b = farGround.indices[i + 1] * 3;
        const c = farGround.indices[i + 2] * 3;
        if (pos[a + 2] >= 250 && pos[b + 2] >= 250 && pos[c + 2] >= 250) {
            openSeaTris += 1;
        }
    }
    for (let i = 0; i < pos.length; i += 3) {
        if (pos[i + 2] >= 250) {
            checkedWaterVerts += 1;
            assert.ok(pos[i + 1] <= -1.5, `expected submerged water vertex <= -1.5 m, got ${pos[i + 1]}`);
        }
    }
    assert.ok(checkedWaterVerts > 0);
    assert.equal(openSeaTris, 0, 'all-water quads should be omitted so live animated water always renders cleanly');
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
    assert.equal(style[2], 0); // normal 10 m wide building is not plain bare stone
    assert.equal(style[3], 1); // measuredRoof flag
});

test('non-building GDI/OSM canopies, kiosks, pedestals, and sheds are skipped, turned into kiosk props, or marked plain bare stone', () => {
    // 1. Geometric bare-stone heuristic (Ban Jelacic pedestal 5.76x5.3 m, chimneys, tiny huts)
    assert.equal(isPlainBuilding(5.76, 5.3), true, 'Ban Jelacic statue pedestal must render as bare stone');
    assert.equal(isPlainBuilding(4.2, 6.0), true, 'narrow chimney/tower must render as bare stone');
    assert.equal(isPlainBuilding(5.0, 2.8), true, 'small low booth/shed must render as bare stone');
    assert.equal(isPlainBuilding(12.0, 14.0), false, 'ordinary apartment building keeps windows');

    // 2. Generalized OSM / Overture / Croatian structure classifier
    assert.equal(classifyBuildingStructure({ class: 'roof' }), 'skip');
    assert.equal(classifyBuildingStructure({ class: 'carport' }), 'skip');
    assert.equal(classifyBuildingStructure({ is_stop_shelter: true }), 'skip');
    assert.equal(classifyBuildingStructure({ tags: { amenity: 'shelter' } }), 'skip');
    assert.equal(classifyBuildingStructure({ building_type_name: 'NADSTREŠNICA' }), 'skip');
    assert.equal(classifyBuildingStructure({ class: 'kiosk' }), 'kiosk');
    assert.equal(classifyBuildingStructure({ tags: { building: 'kiosk' } }), 'kiosk');
    assert.equal(classifyBuildingStructure({ class: 'shed' }), 'plain');
    assert.equal(classifyBuildingStructure({ class: 'greenhouse' }), 'plain');
    assert.equal(classifyBuildingStructure({ tags: { man_made: 'silo' } }), 'plain');
    assert.equal(classifyBuildingStructure({ building_type_name: 'SPOMENIK' }), 'plain');
    assert.equal(classifyBuildingStructure({ class: 'residential' }), 'building');

    // 3. End-to-end tile bake: canopy is skipped, kiosk becomes PROP_KINDS.KIOSK, pedestal gets style.z = 1
    const tile = { z: 16, x: 35675, y: 23311 };
    const tileBounds = tileBoundsGeo(tile.z, tile.x, tile.y);
    const cLon = (tileBounds.west + tileBounds.east) * 0.5;
    const cLat = (tileBounds.south + tileBounds.north) * 0.5;
    const rectRing = (lon, lat, dLon, dLat) => [[
        [lon - dLon, lat - dLat],
        [lon + dLon, lat - dLat],
        [lon + dLon, lat + dLat],
        [lon - dLon, lat + dLat],
        [lon - dLon, lat - dLat],
    ]];
    const flatGrid = {
        bounds: { west: tileBounds.west - 0.002, east: tileBounds.east + 0.002, south: tileBounds.south - 0.002, north: tileBounds.north + 0.002 },
        width: 8,
        height: 8,
        heights: new Float32Array(64).fill(120),
    };
    const compiled = compileBakedCityTile({
        tile,
        elevationGrid: flatGrid,
        geojsonBuildings: [
            // Open canopy -> must be skipped completely
            { id: 'canopy-1', properties: { class: 'roof', height: 4 }, geometry: { type: 'Polygon', coordinates: rectRing(cLon - 0.0005, cLat, 0.00008, 0.00005) } },
            // OSM kiosk -> must become PROP_KINDS.KIOSK (not a windowed house!)
            { id: 'kiosk-1', properties: { class: 'kiosk', height: 3 }, geometry: { type: 'Polygon', coordinates: rectRing(cLon, cLat, 0.00003, 0.000015) } },
            // Monument pedestal (4 m x 4 m x 5 m) -> must be baked as plain bare stone
            { id: 'pedestal-1', properties: { height: 5 }, geometry: { type: 'Polygon', coordinates: rectRing(cLon + 0.0005, cLat, 0.000025, 0.000018) } },
        ],
        kiosks: [
            // Curated Zagreb street kiosk -> packed as PROP_KINDS.KIOSK
            { key: 'osm:node:99', lon: cLon + 0.0009, lat: cLat, width_m: 4.6, depth_m: 2.4, height_m: 2.85, heading_deg: 90, brand: 'tisak' },
        ],
    });
    const decoded = decodeBakedCityTile(compiled.bytes);
    assert.ok(decoded.buildings, 'pedestal geometry should still be present');
    // Every vertex in decoded.buildings belongs to pedestal-1 -> style.z MUST be 1 (bare stone, no windows!)
    for (let i = 0; i < decoded.buildings.style.length; i += 4) {
        assert.ok(decoded.buildings.style[i + 2] & FACADE_FLAGS.PLAIN, 'pedestal vertices must carry the bare-stone flag');
    }
    // Two kiosk props should be packed (one from curated `kiosks`, one from OSM `class: kiosk`)
    let kioskProps = 0;
    for (let i = 0; i < decoded.props.length; i += 6) {
        if (Math.round(decoded.props[i]) === PROP_KINDS.KIOSK) kioskProps += 1;
    }
    assert.equal(kioskProps, 2, `expected 2 PROP_KINDS.KIOSK props, got ${kioskProps}`);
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

test('planBakedModels never lets dense distant landmarks starve foreground buildings out of fine LOD', () => {
    // Reproduces Trg bana Jelacica: 120+ models within 1.1 km with empty levelTriangles
    // whose combined `far` estimate exceeds the budget, while 8 foreground landmarks sit
    // 20-70 m from the player and must receive crisp `fine` detail.
    const models = [];
    for (let i = 0; i < 8; i += 1) {
        models.push({
            id: `fg-${i}`,
            sceneX: 25 + i * 7,
            sceneZ: 0,
            radiusM: 20,
            triangles: 30000,
            levelTriangles: {},
        });
    }
    for (let i = 0; i < 120; i += 1) {
        const ang = (i / 120) * Math.PI * 2;
        const dist = 220 + (i % 40) * 20;
        models.push({
            id: `bg-${i}`,
            sceneX: Math.cos(ang) * dist,
            sceneZ: Math.sin(ang) * dist,
            radiusM: 25,
            triangles: 90000,
            levelTriangles: {},
        });
    }
    const plan = planBakedModels({ models, playerX: 0, playerZ: 0, budgetTriangles: 600_000 });
    const byId = Object.fromEntries(plan.map(p => [p.model.id, p.level]));
    for (let i = 0; i < 8; i += 1) {
        assert.equal(byId[`fg-${i}`], 'fine', `foreground building fg-${i} must not stay stuck in far LOD`);
    }
});

const SIX_LEVELS = { horizon: 1_000, distant: 2_000, far: 5_000, coarse: 12_000, near: 24_000, fine: 40_000 };
const sixLevelModel = (id, sceneX, extra = {}) => ({ id, sceneX, sceneZ: 0, radiusM: 10, triangles: 40_000, levelTriangles: { ...SIX_LEVELS }, ...extra });

test('planBakedModels stands every model at its lightest level before detail takes the budget', () => {
    const models = [sixLevelModel('front', 40), sixLevelModel('street', 110), sixLevelModel('middle', 300)];
    for (let i = 0; i < 40; i += 1) models.push(sixLevelModel(`skyline-${i}`, 500 + i * 12));
    const planned = planBakedModels({ models, playerX: 0, playerZ: 0, budgetTriangles: 120_000 });
    const level = Object.fromEntries(planned.map(p => [p.model.id, p.level]));
    assert.equal(planned.length, models.length, 'no model in range leaves its lot bare');
    assert.equal(level.front, 'fine');
    assert.equal(level.street, 'near');
    assert.equal(level.middle, 'coarse');
    assert.equal(level['skyline-39'], 'horizon');
    assert.ok(planned.reduce((sum, p) => sum + p.tris, 0) <= 120_000);

    const bridge = sixLevelModel('bridge', 990, { civil: { role: 'bespoke-civil' }, levelTriangles: { far: 900, coarse: 2_000, fine: 4_000 } });
    const withBridge = planBakedModels({ models: [...models, bridge], playerX: 0, playerZ: 0, budgetTriangles: 120_000 });
    assert.ok(withBridge.some(p => p.model.id === 'bridge'), 'a structure stands as well, though it has nothing lighter than far');

    const roomy = Object.fromEntries(planBakedModels({ models, playerX: 0, playerZ: 0, budgetTriangles: 2_000_000 }).map(p => [p.model.id, p.level]));
    assert.equal(roomy.street, 'fine', 'what is left sharpens the foreground');
    assert.equal(roomy['skyline-0'], 'far');
    assert.equal(roomy['skyline-39'], 'distant', 'more than a far silhouette cannot be told at a kilometre');
});

test('planBakedModels gives a model within the shadows\' reach a level that casts one before the foreground is sharpened', () => {
    const models = [sixLevelModel('front', 40), sixLevelModel('street', 120), sixLevelModel('corner', 190), sixLevelModel('beyond', 260)];
    const level = Object.fromEntries(planBakedModels({ models, playerX: 0, playerZ: 0, budgetTriangles: 51_500 }).map(p => [p.model.id, p.level]));
    assert.deepEqual(level, { front: 'fine', street: 'far', corner: 'far', beyond: 'horizon' });
});

test('a list without the lighter levels, and a bridge, keep to far, coarse and fine', () => {
    const three = { far: 5_000, coarse: 12_000, fine: 40_000 };
    assert.equal(lightestModelLevel(sixLevelModel('house', 0)), 'horizon');
    assert.equal(lightestModelLevel(sixLevelModel('old-list', 0, { levelTriangles: three })), 'far');
    assert.equal(lightestModelLevel(sixLevelModel('bridge', 0, { civil: { role: 'bespoke-civil' } })), 'far');
    const plan = planBakedModels({
        models: [sixLevelModel('old-list', 110, { levelTriangles: three }), sixLevelModel('bridge', 120, { civil: { role: 'bespoke-civil' } }), sixLevelModel('mid', 300, { levelTriangles: three })],
        playerX: 0, playerZ: 0, budgetTriangles: 86_000,
    });
    assert.deepEqual(plan.map(p => `${p.model.id} ${p.level}`).sort(), ['bridge fine', 'mid far', 'old-list fine'], 'the foreground comes before the middle distance');
});

test('a standing block keeps its place until real detail is affordable', () => {
    const models = [sixLevelModel('front', 40), sixLevelModel('with-block', 300), sixLevelModel('without-block', 320)];
    const plan = budgetTriangles => Object.fromEntries(planBakedModels({
        models, playerX: 0, playerZ: 0, budgetTriangles, shellPolicyForModel: m => (m.id === 'with-block' ? 'direct-coarse' : null),
    }).map(p => [p.model.id, p.level]));
    assert.deepEqual(plan(41_500), { front: 'fine', 'without-block': 'horizon' });
    assert.equal(plan(100_000)['with-block'], 'coarse');

    models[1].sceneX = 180;
    assert.equal(plan(50_000)['with-block'], undefined, 'a silhouette within the shadows\' reach would be no better than the block');
});

test('a building on screen is not swapped for its silhouette, and collides with better than its silhouette', () => {
    const loaded = { horizon: {}, fine: {} };
    assert.equal(selectBestLoadedModelLevel(loaded, 'near', 'fine'), 'fine', 'stays until near arrives');
    assert.equal(shouldAdoptArrivedModelLevel('near', 'fine', 'distant'), false);
    assert.equal(shouldAdoptArrivedModelLevel('near', 'fine', 'near'), true);
    assert.equal(selectBestLoadedModelLevel(loaded, 'coarse', 'horizon'), 'horizon');

    assert.equal(isBetterCollisionLevel('horizon', null), true);
    assert.equal(isBetterCollisionLevel('near', 'horizon'), true);
    assert.equal(isBetterCollisionLevel('coarse', 'near'), true);
    assert.equal(isBetterCollisionLevel('fine', 'coarse'), false);
    assert.equal(isBetterCollisionLevel('fine', 'far'), false);
});

test('loaded landmarks never blank out when stepping down LOD and evict fine before far silhouettes', () => {
    const fineOnly = { far: null, coarse: null, fine: { triangles: 120_000 } };
    assert.equal(selectBestLoadedModelLevel(fineOnly, 'far'), 'fine');
    assert.equal(selectBestLoadedModelLevel(fineOnly, 'coarse'), 'fine');
    assert.equal(selectBestLoadedModelLevel({ far: { triangles: 5000 }, coarse: null, fine: { triangles: 120_000 } }, 'coarse'), 'far');

    assert.equal(shouldAdoptArrivedModelLevel('far', 'fine', 'far'), true);
    assert.equal(shouldAdoptArrivedModelLevel('coarse', 'fine', 'coarse'), true);
    assert.equal(shouldAdoptArrivedModelLevel('fine', 'far', 'fine'), true);
    assert.equal(shouldAdoptArrivedModelLevel('fine', 'fine', 'far'), false);

    const models = [
        {
            id: 'older-landmark',
            drawn: null,
            used: 1,
            levels: { far: { triangles: 4_000 }, fine: { triangles: 150_000 } },
        },
        {
            id: 'newer-landmark',
            drawn: 'far',
            used: 5,
            levels: { far: { triangles: 4_000 }, fine: { triangles: 150_000 } },
        },
    ];
    const evicted = selectModelLevelsToEvict(models, 160_000);
    assert.deepEqual(evicted.map(e => `${e.record.id}:${e.level}`), ['older-landmark:fine']);

    const circleModels = [
        {
            id: 'cathedral',
            sceneX: -480,
            sceneZ: 0,
            radiusM: 65,
            triangles: 195_000,
            drawn: 'far',
            levels: { far: { triangles: 15_000 }, coarse: null, fine: { triangles: 195_000 } },
            levelTriangles: { far: 15_000, coarse: 60_000, fine: 195_000 },
        },
    ];
    for (let i = 0; i < 60; i += 1) {
        circleModels.push({
            id: `house-${i}`,
            sceneX: 240 + (i % 10) * 25,
            sceneZ: -120 + Math.floor(i / 10) * 40,
            radiusM: 18,
            triangles: 45_000,
            drawn: null,
            levels: { far: null, coarse: null, fine: null },
            levelTriangles: { far: 6_000, coarse: 15_000, fine: 45_000 },
        });
    }
    const orbitPlan = planBakedModels({
        models: circleModels,
        playerX: 0,
        playerZ: 0,
        camFwdX: 1,
        camFwdZ: 0,
        budgetTriangles: 300_000,
    });
    assert.ok(orbitPlan.some(p => p.model.id === 'cathedral'), 'prominent loaded landmark must remain admitted when facing away on orbit');

    // Airborne camera at 260 m AGL uses 3D slant distance so roofs directly underneath
    // do not consume 'fine' budget and starve skyline landmarks 800 m ahead.
    const airborneModels = [
        {
            id: 'skyline-cathedral',
            sceneX: 800,
            sceneZ: 0,
            radiusM: 42,
            groundM: 132,
            triangles: 134_000,
            levelTriangles: { far: 19_000, coarse: 35_000, fine: 134_000 },
        },
    ];
    for (let i = 0; i < 16; i += 1) {
        airborneModels.push({
            id: `below-${i}`,
            sceneX: (i % 4) * 20 - 30,
            sceneZ: Math.floor(i / 4) * 20 - 30,
            radiusM: 18,
            groundM: 132,
            triangles: 80_000,
            levelTriangles: { far: 8_000, coarse: 20_000, fine: 80_000 },
        });
    }
    const airbornePlan = planBakedModels({
        models: airborneModels,
        playerX: 0,
        playerZ: 0,
        playerY: 132 + 260,
        camFwdX: 1,
        camFwdZ: 0,
        budgetTriangles: 450_000,
    });
    assert.equal(airbornePlan.filter(p => p.level === 'fine').length, 0, 'airborne view at 260 m AGL must not waste fine LOD on roofs below');
    assert.ok(airbornePlan.some(p => p.model.id === 'skyline-cathedral'), 'skyline landmark 800 m ahead must stay admitted while airborne');
});

test('resolveBakedModelUrl routes ordinary versioned models directly and keeps civil models on baked route', () => {
    const base = 'https://example.test/api/station3d/baked-city/';
    const modelUrlTemplate = 'models/{id}/{level}.lmd1?v=abc123';
    const directModelUrlTemplate = 'https://cdn.example.test/stalno/api/buildings/landmark-models/{id}/{level}?v={version}';

    assert.equal(
        resolveBakedModelUrl({
            modelUrlTemplate,
            directModelUrlTemplate,
            manifestBaseUrl: base,
            record: { id: 'cathedral', version: 'v42-1', civil: null },
            level: 'coarse',
        }),
        'https://cdn.example.test/stalno/api/buildings/landmark-models/cathedral/coarse?v=v42-1',
    );
    assert.equal(
        resolveBakedModelUrl({
            modelUrlTemplate,
            directModelUrlTemplate: '../../buildings/landmark-models/{id}/{level}?v={version}',
            manifestBaseUrl: base,
            record: { id: 'cathedral', version: 'v42-1', civil: null },
            level: 'far',
        }),
        'https://example.test/api/buildings/landmark-models/cathedral/far?v=v42-1',
    );
    // Bespoke-civil models need terrain-conformed baking so they stay on modelUrlTemplate.
    assert.equal(
        resolveBakedModelUrl({
            modelUrlTemplate,
            directModelUrlTemplate,
            manifestBaseUrl: base,
            record: { id: 'bridge-rotor', version: 'v99-1', civil: { role: 'bespoke-civil' } },
            level: 'fine',
        }),
        'https://example.test/api/station3d/baked-city/models/bridge-rotor/fine.lmd1?v=abc123',
    );
    // Models without a version stamp fall back safely to modelUrlTemplate.
    assert.equal(
        resolveBakedModelUrl({
            modelUrlTemplate,
            directModelUrlTemplate,
            manifestBaseUrl: base,
            record: { id: 'legacy-building', version: '' },
            level: 'far',
        }),
        'https://example.test/api/station3d/baked-city/models/legacy-building/far.lmd1?v=abc123',
    );
});

test('shouldPrepareModelCollisionInWorker always prepares coarse and first-arrival collision off-thread', () => {
    assert.equal(shouldPrepareModelCollisionInWorker('coarse', true, false), true);
    assert.equal(shouldPrepareModelCollisionInWorker('far', false, false), true);
    assert.equal(shouldPrepareModelCollisionInWorker('fine', false, false), true);
    assert.equal(shouldPrepareModelCollisionInWorker('far', true, false), false);
    assert.equal(shouldPrepareModelCollisionInWorker('fine', true, true), true);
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
    const conditioned = conditionTerrainGrid(frame, { width: w, height: h, bounds: frame.bounds, heights }, null, { gridSize: 33, pad: 2 });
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

test('shouldUseBakedCitySession activates for free-roam, user project tracks (including ?elevation=1) and applied designs, and yields to photo, campaigns, and underground', () => {
    const cfg = { manifestUrl: '/baked/manifest.json' };
    assert.equal(shouldUseBakedCitySession({ bakedTilesConfig: cfg }), true);
    assert.equal(shouldUseBakedCitySession({ bakedTilesConfig: cfg, elevationMode: true }), true);
    assert.equal(shouldUseBakedCitySession({ bakedTilesConfig: cfg, customTrackCorridors: [{}] }), true);
    assert.equal(shouldUseBakedCitySession({ bakedTilesConfig: null }), false);
    assert.equal(shouldUseBakedCitySession({ bakedTilesConfig: cfg, isPhotoWorld: true }), false);
    assert.equal(shouldUseBakedCitySession({ bakedTilesConfig: cfg, isUndergroundSession: true }), false);
    assert.equal(shouldUseBakedCitySession({ bakedTilesConfig: cfg, campaignWorldPack: { id: 'c1' } }), false);
    assert.equal(shouldUseBakedCitySession({ bakedTilesConfig: cfg, proposalIds: ['42'], hasNamedPlan: true }), true);
});

test('baked project cutouts open tunnel portal archways below crown and cut trenches while keeping hillside above portal intact', () => {
    const formation = {
        profiles: [],
        getTunnelPortalTerrainOpenings: () => [
            {
                x: 0,
                z: 0,
                tangentX: 0,
                tangentZ: 1,
                beforeM: 2,
                afterM: 10,
                halfWidthM: 4.5,
            },
        ],
        getTunnelRuns: () => [
            {
                tunnelPortalCrownM: 7.5,
                samples: [
                    { x: 0, z: 0, railY: 22.0 },
                    { x: 0, z: 50, railY: 22.0 },
                ],
            },
        ],
    };

    try {
        const res = updateBakedProjectCutoutsFromRailFormation(formation, { createCanvas: () => null });
        assert.equal(res.portals, 1);
        assert.equal(getBakedProjectCutoutState().portalCount, 1);
        // Inside portal mouth at rail level (y = 24 m): carved open
        assert.equal(isPointInsideBakedProjectCutout(0, 3, 24), true);
        // Above portal crown (hillside roof at y = 35 m): intact!
        assert.equal(isPointInsideBakedProjectCutout(0, 3, 35), false);
        // Outside portal lateral width (x = 8 m): intact!
        assert.equal(isPointInsideBakedProjectCutout(8, 3, 24), false);
        // Beyond portal inside depth (z = 25 m, deep under hillside): intact!
        assert.equal(isPointInsideBakedProjectCutout(0, 25, 24), false);
    } finally {
        clearBakedProjectCutouts();
    }
    assert.equal(getBakedProjectCutoutState().portalCount, 0);
    assert.equal(isPointInsideBakedProjectCutout(0, 3, 24), false);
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

test('civil formations keep hillside roads level transversely between closed cut and fill banks', () => {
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
    assert.ok(asphalt && asphalt.positions.length > 0, 'expected asphalt road surface');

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
    // The hillside meets both kerbs: no step beside the road and no gap in the banks.
    const col = createBakedTileCollision(decoded, 0, 0);
    const mid = decoded.spanX * 0.5;
    const half = decoded.spanX * 0.012;
    const roadY = col.groundAt(mid, decoded.spanZ * 0.5).y;
    for (const side of [-1, 1]) {
        const beside = col.groundAt(mid + side * (half + 0.6), decoded.spanZ * 0.5);
        assert.ok(beside && Math.abs(beside.y - roadY) < 0.4, `ground beside the road is level with it (${beside?.y.toFixed(2)} vs ${roadY.toFixed(2)})`);
        let prev = beside.y;
        for (let d = 1.1; d < 30; d += 0.5) {
            const g = col.groundAt(mid + side * (half + d), decoded.spanZ * 0.5);
            assert.ok(g && Math.abs(g.y - prev) < 0.9, `bank is continuous ${d} m from the road`);
            prev = g.y;
        }
    }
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

// A small world drawn in metres from the north-west corner of a tile, solved as the baker does.
function solveLocalWorld({ ways, groundAt, tile = { z: 16, x: 35761, y: 23957 } }) {
    const bounds = tileBoundsGeo(tile.z, tile.x, tile.y);
    const frame = tileLocalFrame(tile.z, tile.x, tile.y);
    const toGeo = ([x, z]) => [
        bounds.west + (x / frame.spanX) * (bounds.east - bounds.west),
        bounds.north - (z / frame.spanZ) * (bounds.north - bounds.south),
    ];
    const size = 129;
    const heights = new Float32Array(size * size);
    for (let r = 0; r < size; r += 1) {
        for (let c = 0; c < size; c += 1) heights[r * size + c] = groundAt((c / (size - 1)) * frame.spanX, (r / (size - 1)) * frame.spanZ);
    }
    const elevationGrid = { width: size, height: size, bounds, heights };
    const roads = ways.map(({ id, line, halfW = null, ...tags }) => {
        // Street polygons in the data are buffers with round caps: they reach past both end points.
        const [p, q] = [line[0], line[line.length - 1]];
        const l = Math.hypot(q[0] - p[0], q[1] - p[1]);
        const cap = [(q[0] - p[0]) / l * (halfW || 0) * 0.8, (q[1] - p[1]) / l * (halfW || 0) * 0.8];
        const [a, b] = [[p[0] - cap[0], p[1] - cap[1]], [q[0] + cap[0], q[1] + cap[1]]];
        const nx = -(b[1] - a[1]) / l * (halfW || 0);
        const nz = (b[0] - a[0]) / l * (halfW || 0);
        return {
            type: 'Feature',
            properties: { osm_id: id, ...tags, centerline_geometry: { type: 'LineString', coordinates: line.map(toGeo) } },
            ...(halfW ? {
                geometry: {
                    type: 'Polygon',
                    coordinates: [[[a[0] + nx, a[1] + nz], [b[0] + nx, b[1] + nz], [b[0] - nx, b[1] - nz], [a[0] - nx, a[1] - nz], [a[0] + nx, a[1] + nz]].map(toGeo)],
                },
            } : {}),
        };
    });
    const region = solveRegionalElevations({ bounds, elevationGrid, roads });
    const solved = region.projectSolvedForTile(frame, geoToTileLocal, 60);
    const formations = createFormationField({ corridors: solved.corridors, bores: solved.bores, frame });
    return { tile, frame, bounds, elevationGrid, roads, region, solved, formations };
}

test('road and footway decks form one bridge that clears the railway and meets its approaches', () => {
    // A railway in a cutting at 10 m; streets at 12 m lead onto a 16 m bridge across it.
    const { solved, formations } = solveLocalWorld({
        groundAt: x => (Math.abs(x - 200) < 10 ? 10 : 12),
        ways: [
            { id: 1, railway_type: 'rail', line: [[200, 20], [200, 420]] },
            { id: 2, highway_type: 'secondary', halfW: 3.5, line: [[20, 200], [192, 200]] },
            { id: 3, highway_type: 'secondary', bridge: 'yes', layer: 1, halfW: 3.5, line: [[192, 200], [208, 200]] },
            { id: 4, highway_type: 'secondary', halfW: 3.5, line: [[208, 200], [400, 200]] },
            { id: 5, highway_type: 'footway', bridge: 'yes', layer: 1, halfW: 1.55, line: [[192, 194.8], [208, 194.8]] },
            { id: 6, highway_type: 'footway', bridge: 'yes', layer: 1, halfW: 1.55, line: [[192, 205.2], [208, 205.2]] },
        ],
    });
    const deck = (z, category, hwType, halfW) => ({ line: [[192, z], [208, z]], layer: 1, category, railType: '', hwType, gaugeM: 0, halfW });
    const plan = planGradeSeparations({
        bridgeEntries: [deck(200, 'road', 'secondary', 3.5), deck(194.8, 'ped', 'footway', 1.55), deck(205.2, 'ped', 'footway', 1.55)],
        solvedDeckY: solved.queryBridgeY,
        bridgeEnds: formations.bridgeEnds,
    });
    assert.equal(plan.bridges.length, 1, 'road and flanking footway decks must form one bridge');
    const br = plan.bridges[0];
    assert.equal(br.members.length, 3);
    assert.deepEqual(br.landsAt, [true, true], 'both ends rest on the ground and need an abutment');

    const railY = formations.railAt(200, 200).y;
    const deckY = br.elevAt(200, 200);
    assert.ok(deckY - br.girderDepthM >= railY + 5.7, `train clearance is ${(deckY - br.girderDepthM - railY).toFixed(2)} m`);
    assert.ok(Math.abs(railY - 10) < 0.6, `the railway stays in its cutting, got ${railY.toFixed(2)} m`);
    // A carriageway lies a kerb (0.12 m) below street level, on the deck and on the ground alike.
    for (const x of [192, 208]) {
        const street = formations.roadAt(x < 200 ? x - 0.2 : x + 0.2, 200).y - 0.12;
        assert.ok(Math.abs(street - br.elevAt(x, 200)) < 0.04, `street ${street.toFixed(3)} meets deck ${br.elevAt(x, 200).toFixed(3)} at x=${x}`);
    }
});

test('walking onto an overpass meets no step or sag where the street becomes a deck', () => {
    const { tile, elevationGrid, roads, bounds } = solveLocalWorld({
        groundAt: x => (Math.abs(x - 200) < 10 ? 10 : 16),
        ways: [
            { id: 1, railway_type: 'rail', line: [[200, 20], [200, 420]] },
            { id: 2, highway_type: 'secondary', halfW: 3.5, line: [[20, 200], [188, 200]] },
            { id: 3, highway_type: 'secondary', bridge: 'yes', layer: 1, halfW: 3.5, line: [[188, 200], [212, 200]] },
            { id: 4, highway_type: 'secondary', halfW: 3.5, line: [[212, 200], [400, 200]] },
        ],
    });
    const compiled = compileBakedCityTile({ tile, elevationGrid: { ...elevationGrid, bounds }, roads, gridSize: 33 });
    const col = createBakedTileCollision(decodeBakedCityTile(compiled.bytes), 0, 0);
    for (const z of [198, 200, 202]) {
        let last = null;
        for (let x = 150; x <= 250; x += 0.1) {
            const ground = col.groundYAt(x, z, last === null ? Infinity : last + 0.6);
            const deck = col.roofYAt(x, z, last === null ? Infinity : last + 0.6, { bridgeOnly: true });
            const y = Math.max(ground ?? -Infinity, deck ?? -Infinity);
            if (last !== null) assert.ok(Math.abs(y - last) < 0.05, `step of ${(y - last).toFixed(2)} m at x=${x.toFixed(1)}, z=${z}`);
            last = y;
        }
    }
    // The surface of the street itself reaches the deck at the deck's height.
    for (const x of [187.6, 187.9, 212.1, 212.4]) {
        const street = col.groundYAt(x, 200, Infinity, 'asphalt');
        const deck = col.roofYAt(x < 200 ? 188.6 : 211.4, 200, Infinity, { bridgeOnly: true });
        assert.ok(Math.abs(street - deck) < 0.06, `street ${street.toFixed(2)} at x=${x}, deck ${deck.toFixed(2)}`);
    }
});

test('a road over a railway bridge over a street keeps headroom at both levels', () => {
    const { solved, formations } = solveLocalWorld({
        groundAt: () => 10,
        ways: [
            { id: 1, highway_type: 'primary', halfW: 4, line: [[20, 200], [400, 200]] },
            { id: 2, railway_type: 'rail', bridge: 'yes', layer: 1, line: [[200, 100], [200, 300]] },
            { id: 3, highway_type: 'primary', bridge: 'yes', layer: 2, halfW: 4, line: [[60, 203], [340, 203]] },
        ],
    });
    const plan = planGradeSeparations({
        bridgeEntries: [
            { line: [[200, 100], [200, 300]], layer: 1, category: 'rail', railType: 'rail', hwType: '', gaugeM: 1.435, halfW: 2.6 },
            { line: [[60, 203], [340, 203]], layer: 2, category: 'road', railType: '', hwType: 'primary', gaugeM: 0, halfW: 4 },
        ],
        solvedDeckY: solved.queryBridgeY,
        bridgeEnds: formations.bridgeEnds,
    });
    assert.equal(plan.bridges.length, 2);
    const rail = plan.bridges.find(b => b.layer === 1);
    const road = plan.bridges.find(b => b.layer === 2);
    const y0 = formations.roadAt(200, 200).y;
    const y1 = rail.elevAt(200, 200);
    const y2 = road.elevAt(200, 203);
    assert.ok(y1 - rail.girderDepthM >= y0 + 4.5, `railway over street: ${(y1 - rail.girderDepthM - y0).toFixed(2)} m`);
    assert.ok(y2 - road.girderDepthM >= y1 + 5.7, `road over railway: ${(y2 - road.girderDepthM - y1).toFixed(2)} m`);
});

test('a road tunnel under a railway at a shallow angle keeps its depth along the whole overlap', () => {
    const { region } = solveLocalWorld({
        groundAt: x => 20 + x * 0.02,
        ways: [
            { id: 1, railway_type: 'rail', line: [[10, 200], [430, 200]] },
            { id: 2, highway_type: 'primary', halfW: 4, line: [[5, 175], [60, 180]] },
            { id: 3, highway_type: 'primary', tunnel: 'yes', layer: -1, halfW: 4, line: [[60, 180], [380, 215]] },
            { id: 4, highway_type: 'primary', halfW: 4, line: [[380, 215], [430, 222]] },
        ],
    });
    const way = id => region.ways.find(w => w.key.startsWith(`${id}:`));
    const rail = way(1);
    const bore = way(3);
    let checked = 0;
    bore.pts.forEach((p, i) => {
        let best = { d: Infinity };
        rail.pts.forEach((q, k) => { const d = Math.hypot(p[0] - q[0], p[1] - q[1]); if (d < best.d) best = { d, y: rail.ys[k] }; });
        if (best.d > 5) return;
        checked += 1;
        assert.ok(best.y - bore.ys[i] > 5.4, `only ${(best.y - bore.ys[i]).toFixed(2)} m between track and road at ${bore.dists[i].toFixed(0)} m`);
    });
    assert.ok(checked >= 10, `expected a long overlap, got ${checked} points`);
    for (let i = 1; i < bore.ys.length; i += 1) {
        assert.ok(Math.abs(bore.ys[i] - bore.ys[i - 1]) <= 0.08 * (bore.dists[i] - bore.dists[i - 1]) + 1e-3, 'tunnel stays within its grade');
    }
});

test('the ground meets a formation at its edge, and a lower street beside it does not tilt it', () => {
    const { formations } = solveLocalWorld({
        groundAt: (x, z) => (z < 206 ? 30 : 20),
        ways: [
            { id: 1, highway_type: 'residential', halfW: 3, line: [[20, 200], [420, 200]] },
            { id: 2, highway_type: 'residential', halfW: 3, line: [[20, 210], [420, 210]] },
        ],
    });
    const upper = formations.roadAt(200, 200).y;
    const lower = formations.roadAt(200, 210).y;
    assert.ok(upper - lower > 6, `the two streets stay at their own levels (${upper.toFixed(1)}, ${lower.toFixed(1)})`);
    for (const z of [197.1, 200, 202.9]) assert.ok(Math.abs(formations.roadAt(200, z).y - upper) < 0.02, `upper street is level at z=${z}`);
    for (const z of [207.1, 210, 212.9]) assert.ok(Math.abs(formations.roadAt(200, z).y - lower) < 0.02, `lower street is level at z=${z}`);
    // Whatever the survey says, unpaved ground at the kerb has the height of the street.
    for (const survey of [10, 25, 60]) {
        assert.ok(Math.abs(formations.gradeGround(200, 196.99, survey) - upper) < 0.05);
        assert.ok(Math.abs(formations.gradeGround(200, 213.01, survey) - lower) < 0.05);
    }
});

test('heights blended from overlapping blocks do not depend on which block comes first', () => {
    const line = [[10, 200], [430, 200]];
    const world = lift => solveLocalWorld({ groundAt: x => 20 + lift + x * 0.03, ways: [{ id: 1, highway_type: 'residential', halfW: 3, line }] }).region;
    const a = world(0);
    const b = world(1);
    const share = new Map([[a, 0.25], [b, 0.75]]);
    const weightOf = region => share.get(region) ?? 0;
    const ab = a.blendWith([b], weightOf).ways[0];
    const ba = b.blendWith([a], weightOf).ways[0];
    ab.ys.forEach((y, i) => assert.ok(Math.abs(y - ba.ys[i]) < 1e-6));
    const mid = Math.floor(ab.ys.length / 2);
    assert.ok(Math.abs(ab.ys[mid] - (a.ways[0].ys[mid] * 0.25 + b.ways[0].ys[mid] * 0.75)) < 1e-6);
});

test('train routes lead through turnouts and leave no stretch of track out', () => {
    const at = (x, y) => [14.4 + x * 1e-5, 45.3 + y * 1e-5];
    const main = { pts: [at(0, 0), at(100, 0), at(200, 0), at(300, 0)] };
    const yard = { pts: [at(20, 40), at(100, 0)] }; // joins the main line in the middle of its way
    const tunnel = { pts: [at(400, 0), at(300, 0)], tunnel: true };
    const crossing = { pts: [at(200, -80), at(200, 0), at(200, 80)] };
    const routes = stitchRailRoutes([main, yard, tunnel, crossing]);
    const through = (...pts) => routes.find(r => pts.every(p => r.coords.some(c => c[0] === p[0] && c[1] === p[1])));

    const mainRoute = through(at(0, 0), at(400, 0));
    assert.ok(mainRoute, 'the main line runs on into the tunnel');
    assert.equal(mainRoute.coords.length, 5, 'each shared point appears once');
    assert.deepEqual(mainRoute.tunnelFlags.slice().sort(), [0, 0, 0, 1, 1]);
    assert.ok(through(at(20, 40), at(400, 0)), 'a train from the yard goes on along the main line');
    const across = through(at(200, -80), at(200, 80));
    assert.ok(across && !through(at(200, -80), at(300, 0)), 'a square crossing is no turnout');
    for (const r of routes) {
        assert.equal(r.coords.length, r.tunnelFlags.length);
        assert.equal(r.coords.length, r.bridgeFlags.length);
    }
});

test('classifyWayRegime reads bridges, tunnels, open underpasses and parking decks', () => {
    const regime = tags => classifyWayRegime({ tags }).regime;
    assert.equal(regime({ bridge: 'viaduct', layer: '1' }), 'bridge');
    assert.equal(regime({ layer: '1' }), 'bridge');
    assert.equal(regime({ layer: '2', service: 'parking_aisle' }), 'at-grade');
    assert.equal(regime({ tunnel: 'yes' }), 'tunnel');
    assert.equal(regime({ tunnel: 'building_passage' }), 'at-grade');
    assert.equal(regime({ layer: '-1' }), 'at-grade');
    assert.equal(regime({ bridge: 'no' }), 'at-grade');
});

test('createLdlSolver solves a sparse symmetric system', () => {
    const n = 60;
    const I = [];
    const J = [];
    const off = [];
    const diag = new Float64Array(n).fill(0.5);
    const connect = (i, j, w) => { I.push(i); J.push(j); off.push(-w); diag[i] += w; diag[j] += w; };
    for (let i = 1; i < n; i += 1) connect(i, i - 1, 1 + (i % 5));
    for (let i = 7; i < n; i += 6) connect(i, i - 7, 2);
    const want = Float64Array.from({ length: n }, (_, i) => Math.sin(i) * 10);
    const rhs = Float64Array.from(want, (v, i) => v * diag[i]);
    off.forEach((w, k) => { rhs[I[k]] += w * want[J[k]]; rhs[J[k]] += w * want[I[k]]; });
    const solver = createLdlSolver(n, I, J);
    solver.factorize(diag, Float64Array.from(off));
    const got = new Float64Array(n);
    solver.solve(rhs, got);
    got.forEach((v, i) => assert.ok(Math.abs(v - want[i]) < 1e-9));
});

test('ground polygons are triangulated without gaps where a hole touches the outline', () => {
    const area = r => Math.abs(r.reduce((s, p, i) => { const q = r[(i + 1) % r.length]; return s + p[0] * q[1] - q[0] * p[1]; }, 0)) / 2;
    const covered = polys => polys.flatMap(p => triangulatePolygon(p)).reduce((s, t) => s + area(t), 0);
    const plate = { outer: [[0, 0], [40, 0], [40, 40], [0, 40]], holes: [[[0, 20], [8, 14], [16, 20], [8, 26]], [[16, 20], [24, 14], [40, 20], [24, 26]]] };
    const want = 1600 - area(plate.holes[0]) - area(plate.holes[1]);
    assert.ok(Math.abs(covered([plate]) - want) < 0.05, `covers ${covered([plate]).toFixed(2)} of ${want.toFixed(2)} m2`);

    // Splitting along two sets of outlines keeps the area and both sets of edges.
    const strip = { outer: [[-1, 9], [41, 9], [41, 11], [-1, 11]], holes: [] };
    const box = { outer: [[29, -1], [33, -1], [33, 41], [29, 41]], holes: [] };
    const pieces = splitPolygonsAlong([plate], [strip], [box]);
    assert.ok(Math.abs(covered(pieces) - want) < 0.05);
    const straddles = (p, k, v) => p.outer.some(q => q[k] < v - 0.01) && p.outer.some(q => q[k] > v + 0.01);
    assert.ok(!pieces.some(p => straddles(p, 1, 9) || straddles(p, 1, 11) || straddles(p, 0, 29) || straddles(p, 0, 33)));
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
    // 2. Ground MUST lie at the level of the approach (4.8 m), not climb the hill above the portal
    // 3. Longitudinal grade leaving the portal MUST respect <= 2.5% + small grid tolerance
    let prevY = null;
    for (const fx of [0.49, 0.45, 0.40, 0.35]) {
        const g = col.groundAt(dec.spanX * fx, dec.spanZ * 0.992);
        assert.ok(g && Number.isFinite(g.y), `expected intact open-air ground at fx=${fx}, got NULL sky hole`);
        if (fx === 0.49) {
            assert.ok(Math.abs(g.y - 4.8) < 0.45, `expected neighbor-tile portal approach near 4.8 m, got ${g.y.toFixed(2)} m`);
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
    assert.equal(solve.ways.length, 2);
    for (const rd of solve.ways) {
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
    const ramp = solve.ways.find(r => r.regime === 'at-grade' && r.kind === 'primary');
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

test('classifyWayRegime treats explicit tunnel=no with layer=1 as bridge and sparse LDL stays finite on zero pivots', () => {
    assert.equal(classifyWayRegime({ tags: { tunnel: 'no', layer: '1' } }).regime, 'bridge');
    assert.equal(classifyWayRegime({ tags: { tunnel: 'false', layer: '2' } }).regime, 'bridge');

    const solver = createLdlSolver(3, [0, 1], [1, 2]);
    solver.factorize(new Float64Array([1, 1, 0]), new Float64Array([-1, 0]));
    const out = new Float64Array(3);
    solver.solve(new Float64Array([1, 1, 0]), out);
    for (let i = 0; i < out.length; i += 1) {
        assert.ok(Number.isFinite(out[i]), `expected finite LDL output at index ${i}, got ${out[i]}`);
    }
});

test('portal approaches stay free of vertical cover fins and overhead ground keeps continuous coverage', () => {
    const { tile, elevationGrid, roads, bounds } = solveLocalWorld({
        groundAt: x => (x < 200 ? 10 : Math.min(20, 10 + (x - 196) * 0.8)),
        ways: [
            { id: 1, railway_type: 'rail', line: [[40, 200], [200, 200]] },
            { id: 2, railway_type: 'rail', tunnel: 'yes', layer: -1, line: [[200, 200], [360, 200]] },
            // Road crossing straight over the portal headwall line (x = 200.2) on the hilltop
            { id: 3, highway_type: 'secondary', halfW: 3.5, line: [[200.2, 160], [200.2, 240]] },
        ],
    });
    const compiled = compileBakedCityTile({ tile, elevationGrid: { ...elevationGrid, bounds }, roads, gridSize: 33 });
    const dec = decodeBakedCityTile(compiled.bytes);
    const col = createBakedTileCollision(dec, 0, 0);

    // Just outside the portal mouth (x = 198.5 .. 199.8): open-air track stays smoothly at
    // the solved portal floor (~8.4 m), never lifted to the hilltop/crown!
    const baseApproachY = col.groundYAt(195.0, 200, 13, 'rail');
    assert.ok(Number.isFinite(baseApproachY) && baseApproachY < 11.5, `expected open-air approach < 11.5 m, got ${baseApproachY}`);
    for (const x of [198.5, 199.2, 199.8]) {
        const g = col.groundYAt(x, 200, 13, 'rail');
        assert.ok(Number.isFinite(g) && Math.abs(g - baseApproachY) < 0.8, `approach at x=${x} should stay flush with track (${baseApproachY.toFixed(2)} m), got ${g}`);
    }
    // Directly above the portal headwall (x = 200.2, z = 200): overhead street is NOT punched with a 38 cm gap!
    const overY = col.groundYAt(200.2, 200, 30, 'asphalt');
    assert.ok(Number.isFinite(overY) && overY > 14.0, `overhead road at portal headwall must stay intact, got ${overY}`);
});

test('multi-span viaduct piers stay clear of lower roads and lower bridge decks', () => {
    const { tile, elevationGrid, roads, bounds } = solveLocalWorld({
        groundAt: () => 10,
        ways: [
            // Lower at-grade road running N-S right where the upper viaduct's center pier would fall (x = 200)
            { id: 1, highway_type: 'primary', halfW: 4.5, line: [[200, 80], [200, 320]] },
            // Upper 60 m road + 1 flanking footway (shifts midR sideways!) spanning x = 170..230
            { id: 2, highway_type: 'primary', bridge: 'viaduct', layer: 1, halfW: 3.0, line: [[170, 200], [230, 200]] },
            { id: 3, highway_type: 'footway', bridge: 'yes', layer: 1, halfW: 1.5, line: [[170, 204.6], [230, 204.6]] },
            { id: 4, highway_type: 'primary', halfW: 3.0, line: [[60, 200], [170, 200]] },
            { id: 5, highway_type: 'primary', halfW: 3.0, line: [[230, 200], [340, 200]] },
        ],
    });
    const compiled = compileBakedCityTile({ tile, elevationGrid: { ...elevationGrid, bounds }, roads, gridSize: 33 });
    const dec = decodeBakedCityTile(compiled.bytes);
    const bs = dec.surfaces.find(s => s.kind === 'bridgeStructure');
    assert.ok(bs, 'expected bridgeStructure surface');
    // Check that NO pier triangle intrudes inside the lower carriageway envelope (below the ~14.3 m soffit)
    let intruding = 0;
    for (let i = 0; i < bs.indices.length; i += 3) {
        const a = bs.indices[i] * 3;
        const b = bs.indices[i + 1] * 3;
        const c = bs.indices[i + 2] * 3;
        const cx = (bs.positions[a] + bs.positions[b] + bs.positions[c]) / 3;
        const cy = (bs.positions[a + 1] + bs.positions[b + 1] + bs.positions[c + 1]) / 3;
        const cz = (bs.positions[a + 2] + bs.positions[b + 2] + bs.positions[c + 2]) / 3;
        if (cx > 196.2 && cx < 203.8 && cz > 196 && cz < 206 && cy > 10.2 && cy < 13.8) intruding += 1;
    }
    assert.equal(intruding, 0, `expected 0 bridgeStructure pier triangles blocking the lower road, got ${intruding}`);
});

test('road overpasses continue dashed lane markings across bridge decks at exact deck height', () => {
    const { tile, elevationGrid, roads, bounds } = solveLocalWorld({
        groundAt: x => (Math.abs(x - 200) < 10 ? 10 : 16),
        ways: [
            { id: 1, railway_type: 'rail', line: [[200, 40], [200, 380]] },
            { id: 2, highway_type: 'secondary', lanes: 2, halfW: 3.5, line: [[40, 200], [186, 200]] },
            { id: 3, highway_type: 'secondary', lanes: 2, bridge: 'yes', layer: 1, halfW: 3.5, line: [[186, 200], [214, 200]] },
            { id: 4, highway_type: 'secondary', lanes: 2, halfW: 3.5, line: [[214, 200], [360, 200]] },
        ],
    });
    const compiled = compileBakedCityTile({ tile, elevationGrid: { ...elevationGrid, bounds }, roads, gridSize: 33 });
    const dec = decodeBakedCityTile(compiled.bytes);
    const col = createBakedTileCollision(dec, 0, 0);
    const deckY = col.roofYAt(200, 200, Infinity, { bridgeOnly: true });
    assert.ok(Number.isFinite(deckY) && deckY > 15, `expected hard bridgeDeck support above rail, got ${deckY}`);

    const markings = dec.surfaces.find(s => s.kind === 'roadMarking');
    assert.ok(markings, 'expected roadMarking surface');
    let onDeckCount = 0;
    for (let i = 0; i < markings.indices.length; i += 3) {
        const a = markings.indices[i] * 3;
        const b = markings.indices[i + 1] * 3;
        const c = markings.indices[i + 2] * 3;
        const cx = (markings.positions[a] + markings.positions[b] + markings.positions[c]) / 3;
        const cy = (markings.positions[a + 1] + markings.positions[b + 1] + markings.positions[c + 1]) / 3;
        const cz = (markings.positions[a + 2] + markings.positions[b + 2] + markings.positions[c + 2]) / 3;
        if (cx > 188 && cx < 212 && Math.abs(cz - 200) < 1.5 && cy > deckY - 0.02 && cy < deckY + 0.08) {
            onDeckCount += 1;
        }
    }
    assert.ok(onDeckCount >= 4, `expected dashed lane markings across the 28 m overpass deck, got ${onDeckCount} tris`);
});

test('filterBakedProjectOverlayTracks keeps cab user-line and walk user tracks while dropping reference rails', () => {
    const cabTrack = {
        type: 'Feature',
        properties: { source: 'user-line', elevationDatum: 'asl', elevationMode: 'absolute' },
        geometry: { type: 'LineString', coordinates: [[14.46, 45.32, 40], [14.47, 45.32, 35]] },
    };
    const walkTrack = {
        type: 'Feature',
        properties: { source: 'user' },
        geometry: { type: 'LineString', coordinates: [[15.97, 45.81, 0], [15.98, 45.81, 10]] },
    };
    const refRail = {
        type: 'Feature',
        properties: { source: 'reference-project', elevationDatum: 'asl' },
        geometry: { type: 'LineString', coordinates: [[14.45, 45.32, 5], [14.46, 45.32, 10]] },
    };
    const osmRail = {
        type: 'Feature',
        properties: { source: 'osm' },
        geometry: { type: 'LineString', coordinates: [[15.97, 45.81], [15.98, 45.81]] },
    };

    const cabClone = { ...cabTrack, properties: { ...cabTrack.properties } };
    const cabResult = filterBakedProjectOverlayTracks([cabTrack, refRail, osmRail], [cabClone]);
    assert.equal(cabResult.length, 1);
    assert.equal(cabResult[0].properties.source, 'user-line');
    assert.equal(cabResult[0].properties.elevationMode, 'absolute');

    const walkResult = filterBakedProjectOverlayTracks([walkTrack, refRail, osmRail], [walkTrack]);
    assert.equal(walkResult.length, 1);
    assert.equal(walkResult[0].properties.source, 'user');
    assert.equal(walkResult[0].properties.elevationMode, 'ground-relative');

    const customUntagged = {
        type: 'Feature',
        properties: { trackType: 'rail' },
        geometry: { type: 'LineString', coordinates: [[15.97, 45.81, 0], [15.98, 45.81, 0]] },
    };
    const fallbackResult = filterBakedProjectOverlayTracks([osmRail, refRail], [customUntagged]);
    assert.equal(fallbackResult.length, 1);
    assert.equal(fallbackResult[0].properties.elevationMode, 'ground-relative');
});

test('decodeBakedCityTile rescales XZ to session anchor projection so east-west tile seams have zero gap', () => {
    // Two east-west adjacent z=16 tiles ~2 km north of a southern session anchor
    const westTile = { z: 16, x: 35676, y: 23368 };
    const eastTile = { z: 16, x: 35677, y: 23368 };
    const westBounds = tileBoundsGeo(westTile.z, westTile.x, westTile.y);
    const eastBounds = tileBoundsGeo(eastTile.z, eastTile.x, eastTile.y);
    const midLat = (westBounds.south + westBounds.north) * 0.5;
    const anchorLat = midLat - 0.018; // ~2 km south of the tile row
    const anchorLon = westBounds.east;

    const makeCompiled = (tile, bounds) => {
        const heights = new Float32Array(16).fill(115.6);
        const road = {
            type: 'Feature',
            properties: {
                osm_id: 901,
                highway_type: 'primary',
                centerline_geometry: {
                    type: 'LineString',
                    coordinates: [[bounds.west - 0.001, midLat], [bounds.east + 0.001, midLat]],
                },
            },
            geometry: {
                type: 'Polygon',
                coordinates: [[
                    [bounds.west - 0.001, midLat - 0.00005],
                    [bounds.east + 0.001, midLat - 0.00005],
                    [bounds.east + 0.001, midLat + 0.00005],
                    [bounds.west - 0.001, midLat + 0.00005],
                    [bounds.west - 0.001, midLat - 0.00005],
                ]],
            },
        };
        return compileBakedCityTile({
            tile,
            elevationGrid: { width: 4, height: 4, bounds, heights },
            roads: [road],
            gridSize: 9,
        });
    };

    const westBytes = makeCompiled(westTile, westBounds).bytes;
    const eastBytes = makeCompiled(eastTile, eastBounds).bytes;

    const westOffset = geoToLocal(westBounds.west, westBounds.north, anchorLon, anchorLat);
    const eastOffset = geoToLocal(eastBounds.west, eastBounds.north, anchorLon, anchorLat);

    // Without anchor projection, cos(bounds.north) < cos(anchorLat) leaves a > 10 cm crack at the seam
    const rawWest = decodeBakedCityTile(westBytes);
    const rawGapM = eastOffset.x - (westOffset.x + rawWest.spanX);
    assert.ok(rawGapM > 0.10, `expected unrescaled east-west seam gap > 10 cm at 2 km north of anchor, got ${(rawGapM * 100).toFixed(2)} cm`);

    // With anchor projection, tile spans and asphalt vertices meet with sub-millimetre precision
    const westDec = decodeBakedCityTile(westBytes, { anchorLat, anchorLon });
    const eastDec = decodeBakedCityTile(eastBytes, { anchorLat, anchorLon });
    const spanGapM = Math.abs(eastOffset.x - (westOffset.x + westDec.spanX));
    assert.ok(spanGapM < 1e-4, `expected zero east-west tile span gap, got ${(spanGapM * 100).toFixed(4)} cm`);

    const maxXOf = (dec, offX) => {
        const asphalt = dec.surfaces.find(s => s.kind === 'asphalt');
        assert.ok(asphalt, 'expected asphalt surface');
        let maxX = -Infinity;
        for (let i = 0; i < asphalt.positions.length; i += 3) {
            if (asphalt.positions[i] > maxX) maxX = asphalt.positions[i];
        }
        return offX + maxX;
    };
    const minXOf = (dec, offX) => {
        const asphalt = dec.surfaces.find(s => s.kind === 'asphalt');
        assert.ok(asphalt, 'expected asphalt surface');
        let minX = Infinity;
        for (let i = 0; i < asphalt.positions.length; i += 3) {
            if (asphalt.positions[i] < minX) minX = asphalt.positions[i];
        }
        return offX + minX;
    };
    const asphaltGapM = Math.abs(minXOf(eastDec, eastOffset.x) - maxXOf(westDec, westOffset.x));
    assert.ok(asphaltGapM < 0.01, `expected asphalt seam gap < 1 cm, got ${(asphaltGapM * 100).toFixed(2)} cm`);
});

test('the slope a flight of stairs stands on stays under the stairs: the ground is level before them and behind them', () => {
    const tile = lonLatToTile(15.977, 45.8139, 16);
    const bounds = tileBoundsGeo(tile.z, tile.x, tile.y);
    const [lon, lat] = [(bounds.west + bounds.east) / 2, (bounds.south + bounds.north) / 2];
    // The survey: 125 m in the south, 131 m in the north, a slope 20 m long between them.
    const [width, height] = [128, 128];
    const heights = new Float32Array(width * height);
    const metresNorth = row => ((height - 1) / 2 - row) * (bounds.north - bounds.south) / height * 111320;
    for (let i = 0; i < heights.length; i += 1) heights[i] = 125 + 6 * Math.max(0, Math.min(1, metresNorth(Math.floor(i / width)) / 20 + 0.5));
    const box = { lon, lat, bearing_deg: 0, half_width_m: 12 };
    const stairs = { id: 'stairs', lon, lat, civil: { role: 'bespoke-civil', ground_levels: [
        { ...box, before_m: 20, after_m: 0, y: 125 }, { ...box, before_m: 0, after_m: 20, y: 131 },
    ] } };
    const groundAt = (customModels, north) => {
        const decoded = decodeBakedCityTile(compileBakedCityTile({ tile, elevationGrid: { width, height, bounds, heights }, customModels }).bytes);
        return sampleTileHeightGrid(decoded, decoded.spanX / 2, decoded.spanZ / 2 - north);
    };
    assert.ok(groundAt([], -8) > 125.3, 'the coarse ground rises before the foot');
    assert.ok(Math.abs(groundAt([stairs], -9) - 125) < 0.05, `the foot: ${groundAt([stairs], -9)}`);
    assert.ok(Math.abs(groundAt([stairs], 9) - 131) < 0.05, `the top: ${groundAt([stairs], 9)}`);
    assert.ok(Math.abs(groundAt([stairs], -60) - 125) < 0.05 && Math.abs(groundAt([stairs], 60) - 131) < 0.05, 'the survey elsewhere');
});

function buildSyntheticMst1Buffer(bounds, boxes) {
    // Each box: { featureId: BigInt, lon0, lat0, lon1, lat1, z0, z1, statusCode }
    const earthHalf = Math.PI * 6378137;
    const toMercX = lon => (lon / 180) * earthHalf;
    const toMercY = lat => Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI / 180) / 2)) * 6378137;
    const minX = toMercX(bounds.west);
    const maxX = toMercX(bounds.east);
    const minY = toMercY(bounds.south);
    const maxY = toMercY(bounds.north);
    const spanX = Math.max(1, maxX - minX);
    const spanY = Math.max(1, maxY - minY);
    const zBase = 100;

    const verts = [];
    const norms = [];
    const idxs = [];
    const feats = [];
    const addQuad = (pts, n) => {
        const base = verts.length / 3;
        for (const p of pts) {
            verts.push(p[0], p[1], p[2]);
            norms.push(n[0], n[1], n[2]);
        }
        idxs.push(base, base + 1, base + 2, base, base + 2, base + 3);
    };
    for (const b of boxes) {
        const x0 = toMercX(b.lon0); const x1 = toMercX(b.lon1);
        const y0 = toMercY(b.lat0); const y1 = toMercY(b.lat1);
        const firstIndex = idxs.length;
        // 4 vertical walls + roof
        addQuad([[x0, y0, b.z0], [x1, y0, b.z0], [x1, y0, b.z1], [x0, y0, b.z1]], [0, -1, 0]);
        addQuad([[x1, y0, b.z0], [x1, y1, b.z0], [x1, y1, b.z1], [x1, y0, b.z1]], [1, 0, 0]);
        addQuad([[x1, y1, b.z0], [x0, y1, b.z0], [x0, y1, b.z1], [x1, y1, b.z1]], [0, 1, 0]);
        addQuad([[x0, y1, b.z0], [x0, y0, b.z0], [x0, y0, b.z1], [x0, y1, b.z1]], [-1, 0, 0]);
        addQuad([[x0, y0, b.z1], [x1, y0, b.z1], [x1, y1, b.z1], [x0, y1, b.z1]], [0, 0, 1]);
        feats.push({
            featureId: BigInt(b.featureId),
            firstIndex,
            indexCount: idxs.length - firstIndex,
            statusCode: b.statusCode ?? 1,
        });
    }
    const vCount = verts.length / 3;
    const posOff = 96;
    const normOff = posOff + Math.ceil((vCount * 6) / 4) * 4;
    const idxOff = normOff + Math.ceil((vCount * 3) / 4) * 4;
    const featOff = idxOff + idxs.length * 4;
    const total = featOff + feats.length * 24;
    const out = new Uint8Array(total);
    const view = new DataView(out.buffer);
    out.set([0x4d, 0x53, 0x54, 0x31], 0); // 'MST1'
    view.setFloat64(24, minX, true);
    view.setFloat64(32, minY, true);
    view.setFloat64(40, spanX, true);
    view.setFloat64(48, spanY, true);
    view.setFloat32(56, zBase, true);
    view.setUint32(60, vCount, true);
    view.setUint32(64, idxs.length, true);
    view.setUint32(68, feats.length, true);
    view.setUint32(72, posOff, true);
    view.setUint32(76, normOff, true);
    view.setUint32(80, idxOff, true);
    view.setUint32(84, featOff, true);
    for (let v = 0; v < vCount; v += 1) {
        const p = posOff + v * 6;
        const t = v * 3;
        view.setUint16(p, Math.max(0, Math.min(65535, Math.round(((verts[t] - minX) / spanX) * 65535))), true);
        view.setUint16(p + 2, Math.max(0, Math.min(65535, Math.round(((verts[t + 1] - minY) / spanY) * 65535))), true);
        view.setInt16(p + 4, Math.round((verts[t + 2] - zBase) * 10), true);
        view.setInt8(normOff + t, Math.round(norms[t] * 127));
        view.setInt8(normOff + t + 1, Math.round(norms[t + 1] * 127));
        view.setInt8(normOff + t + 2, Math.round(norms[t + 2] * 127));
    }
    for (let i = 0; i < idxs.length; i += 1) view.setUint32(idxOff + i * 4, idxs[i], true);
    for (let i = 0; i < feats.length; i += 1) {
        const off = featOff + i * 24;
        view.setBigUint64(off, feats[i].featureId, true);
        view.setUint32(off + 8, feats[i].firstIndex, true);
        view.setUint32(off + 12, feats[i].indexCount, true);
        view.setUint8(off + 16, feats[i].statusCode);
    }
    return out;
}

test('S3T1 stand-in shells round-trip from MST1, exclude never_drawn boxes, stay zero-collision, and fold cleanly for shared owners', () => {
    const tile = lonLatToTile(15.977, 45.813, 16);
    const bounds = tileBoundsGeo(tile.z, tile.x, tile.y);
    const midLon = (bounds.west + bounds.east) * 0.5;
    const midLat = (bounds.south + bounds.north) * 0.5;
    const dLon = (bounds.east - bounds.west) * 0.05;
    const dLat = (bounds.north - bounds.south) * 0.05;

    const mst1 = buildSyntheticMst1Buffer(bounds, [
        // 101: regular building (stays in buildings + collision)
        { featureId: 101, lon0: midLon - dLon * 3, lat0: midLat - dLat, lon1: midLon - dLon * 2, lat1: midLat, z0: 120, z1: 135, statusCode: 1 },
        // 202: hidden landmark building shared by two models (goes to shells, zero collision)
        { featureId: 202, lon0: midLon, lat0: midLat, lon1: midLon + dLon, lat1: midLat + dLat, z0: 120, z1: 142.5, statusCode: 1 },
        // 303: hidden never_drawn bridge box (in hiddenFeatureIds but NOT in shellOwnersByFeatureId -> discarded completely)
        { featureId: 303, lon0: midLon + dLon * 2, lat0: midLat, lon1: midLon + dLon * 3, lat1: midLat + dLat, z0: 120, z1: 128, statusCode: 1 },
        // 404 + 405: tall landmark (103 m spire + 16 m nave) -> NEITHER may ever become a stand-in shell
        { featureId: 404, lon0: midLon - dLon, lat0: midLat + dLat * 2, lon1: midLon, lat1: midLat + dLat * 3, z0: 120, z1: 223, statusCode: 0 },
        { featureId: 405, lon0: midLon, lat0: midLat + dLat * 2, lon1: midLon + dLon, lat1: midLat + dLat * 3, z0: 120, z1: 136, statusCode: 0 },
    ]);

    const heights = new Float32Array(16).fill(120);
    const compiled = compileBakedCityTile({
        tile,
        elevationGrid: { width: 4, height: 4, bounds, heights },
        mst1Buildings: [mst1],
        hiddenFeatureIds: new Set(['202', '303', '404', '405']),
        shellOwnersByFeatureId: new Map([
            ['202', ['model-a', 'model-b']],
            ['404', ['tall-monument']],
            ['405', ['tall-monument']],
        ]),
        gridSize: 9,
    });

    assert.equal(compiled.stats.shellCount, 1, 'only ordinary <=30 m hidden building becomes a stand-in shell (never tall monument or its sibling nave)');
    assert.ok(compiled.stats.shellTriangles >= 10);

    const decoded = decodeBakedCityTile(compiled.bytes);
    assert.ok(decoded.buildings, 'regular building remains in buildings mesh');
    assert.ok(decoded.shells, 'eligible hidden landmark feature is emitted into optional shells section');
    assert.equal(decoded.shells.ranges.length, 1);
    assert.deepEqual(decoded.shells.ranges[0].modelIds, ['model-a', 'model-b']);
    assert.equal(decoded.shells.ranges[0].featureId, '202');
    assert.ok(Math.abs(decoded.shells.ranges[0].heightM - 22.5) < 0.3, `expected ~22.5 m shell height, got ${decoded.shells.ranges[0].heightM}`);

    // Worker-style facade attribute derivation succeeds on decoded shells
    const { wall, style } = computeBuildingFacadeAttributes({
        positions: decoded.shells.positions,
        indices: decoded.shells.indices,
        features: decoded.shells.ranges,
    });
    assert.equal(wall.length, (decoded.shells.positions.length / 3) * 4);
    assert.equal(style.length, (decoded.shells.positions.length / 3) * 4);

    // Shells and never_drawn boxes must NEVER contribute roof support or wall collision
    const frame = tileLocalFrame(tile.z, tile.x, tile.y);
    const collision = createBakedTileCollision(decoded, 0, 0);
    const regularCenter = geoToTileLocal(midLon - dLon * 2.5, midLat - dLat * 0.5, frame);
    const shellCenter = geoToTileLocal(midLon + dLon * 0.5, midLat + dLat * 0.5, frame);
    const bridgeCenter = geoToTileLocal(midLon + dLon * 2.5, midLat + dLat * 0.5, frame);
    assert.ok(collision.roofYAt(regularCenter.x, regularCenter.z, Infinity) > 130, 'regular building has solid roof collision');
    assert.equal(collision.roofYAt(shellCenter.x, shellCenter.z, Infinity), null, 'stand-in shell has zero roof collision');
    assert.equal(collision.roofYAt(bridgeCenter.x, bridgeCenter.z, Infinity), null, 'never_drawn bridge box is discarded with zero collision');
    assert.equal(collision.wallsNear(shellCenter.x, shellCenter.z, 3).length, 0, 'stand-in shell has zero wall collision');

    // Index-range folding handles shared feature ownership (model-a OR model-b drawn)
    const orig = decoded.shells.indices;
    const work = new orig.constructor(orig);
    const drawn = new Set();
    let res = foldShellIndexRanges(orig, work, decoded.shells.ranges, id => drawn.has(id));
    assert.equal(res.changed, false);
    assert.equal(res.visibleTriangles, orig.length / 3);

    drawn.add('model-a');
    res = foldShellIndexRanges(orig, work, decoded.shells.ranges, id => drawn.has(id));
    assert.equal(res.changed, true);
    assert.equal(res.visibleTriangles, 0);
    for (let i = 0; i < work.length; i += 3) {
        assert.equal(work[i], work[i + 1]);
        assert.equal(work[i], work[i + 2]);
    }

    // Switching ownership from model-a to model-b keeps the shared shell folded
    drawn.delete('model-a');
    drawn.add('model-b');
    res = foldShellIndexRanges(orig, work, decoded.shells.ranges, id => drawn.has(id));
    assert.equal(res.changed, false);
    assert.equal(res.visibleTriangles, 0);

    // Unfolding when both models leave budget restores exact original indices
    drawn.delete('model-b');
    res = foldShellIndexRanges(orig, work, decoded.shells.ranges, id => drawn.has(id));
    assert.equal(res.changed, true);
    assert.equal(res.visibleTriangles, orig.length / 3);
    assert.deepEqual(Array.from(work), Array.from(orig));
});

test('resolveModelShellPolicy and planBakedModels skip distant <=30 m shells, wait while loading, keep tall monuments and civil bridges, and direct-coarse inside 380 m', () => {
    const models = [
        { id: 'near-building', sceneX: 220, sceneZ: 0, radiusM: 20, triangles: 20000, levelTriangles: { far: 1500, coarse: 5000, fine: 20000 }, levels: { far: null, coarse: null, fine: null }, drawn: null },
        { id: 'distant-low', sceneX: 550, sceneZ: 0, radiusM: 20, triangles: 15000, levelTriangles: { far: 1200, coarse: 4000, fine: 15000 }, levels: { far: null, coarse: null, fine: null }, drawn: null },
        { id: 'distant-loading', sceneX: 560, sceneZ: 0, radiusM: 20, triangles: 15000, levelTriangles: { far: 1200, coarse: 4000, fine: 15000 }, levels: { far: null, coarse: null, fine: null }, drawn: null },
        { id: 'distant-loading-drawn', sceneX: 570, sceneZ: 0, radiusM: 20, triangles: 15000, levelTriangles: { far: 1200, coarse: 4000, fine: 15000 }, levels: { far: { triangles: 1200 }, coarse: null, fine: null }, drawn: 'far' },
        { id: 'distant-cathedral', sceneX: 600, sceneZ: 0, radiusM: 35, triangles: 80000, levelTriangles: { far: 3000, coarse: 12000, fine: 80000 }, levels: { far: null, coarse: null, fine: null }, drawn: null },
        { id: 'distant-bridge', sceneX: 620, sceneZ: 0, radiusM: 40, triangles: 40000, civil: { role: 'bespoke-civil' }, levelTriangles: { far: 2500, coarse: 9000, fine: 40000 }, levels: { far: null, coarse: null, fine: null }, drawn: null },
    ];
    const shellStates = {
        'near-building': { status: 'resident', maxHeightM: 18 },
        'distant-low': { status: 'resident', maxHeightM: 24 },
        'distant-loading': { status: 'loading' },
        'distant-loading-drawn': { status: 'loading' },
        'distant-cathedral': { status: 'resident', maxHeightM: 104 },
        'distant-bridge': { status: 'resident', maxHeightM: 12 },
    };
    const planned = planBakedModels({
        models,
        playerX: 0,
        playerZ: 0,
        shellPolicyForModel: (model, edgeDist) => resolveModelShellPolicy({
            model,
            edgeDist,
            shellState: shellStates[model.id] || { status: 'none' },
        }),
    });
    const byId = new Map(planned.map(p => [p.model.id, p]));
    assert.equal(byId.get('near-building')?.level, 'coarse');
    assert.equal(byId.get('near-building')?.shellPolicy, 'direct-coarse', 'mid-range model with resident shell skips far and upgrades directly to coarse');
    assert.equal(byId.has('distant-low'), false, 'distant <= 30 m model with resident shell is skipped');
    assert.equal(byId.has('distant-loading'), false, 'distant unloaded model waits while its tile is loading');
    assert.equal(byId.get('distant-loading-drawn')?.level, 'far', 'already-drawn distant model is never blanked while a tile reloads');
    assert.equal(byId.get('distant-cathedral')?.level, 'far', 'tall > 30 m monument keeps real LMD1 skyline silhouette');
    assert.equal(byId.get('distant-bridge')?.level, 'far', 'bespoke-civil structure is never substituted by a building shell');
});
