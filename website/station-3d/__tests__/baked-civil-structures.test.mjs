import assert from 'node:assert/strict';
import test from 'node:test';

import {
    LMD1_MAGIC,
    buildLandmarkCollisionData,
    decodeBakedLandmarkModel,
    extractCivilLandmarkCollisionParts,
} from '../core/baked-landmark-model.js';
import { buildRenderedRoadSurfaceTrimeshData } from '../core/gta-road-surface.js';
import {
    createStructureGround,
    normalizeCivilContract,
    collectBespokeStructureWayIds,
    collectCivilElevationPins,
    conformCivilLandmarkModelBytes,
    filterStation3DCatalogModels,
} from '../core/baked-civil-structures.js';
import { compileBakedCityTile } from '../core/baked-city-builder.js';
import {
    createBakedTileCollision,
    decodeBakedCityTile,
    tileBoundsGeo,
} from '../core/baked-city-tile.js';
import { solveRegionalElevations } from '../core/baked-elevation-solver.js';

function makeTestLmd1({ originLon = 15.98, originLat = 45.79, minZ = 108.0, sizeZ = 20.0 }) {
    const anchor = {
        origin: [originLon, originLat],
        east: [originLon + 0.001, originLat],
        south: [originLon, originLat - 0.001],
    };
    const qY = y => Math.round(Math.max(0, Math.min(1, (y - minZ) / sizeZ)) * 65535);
    // Part 0: structural concrete pier (y = 108.5..116.5) + overhead portal beam (y = 123.5..125.0)
    // sharing the same plan edge (uEast 10000..20000, uSouth 30000) to test disjoint wall intervals!
    // Part 1: wearing asphalt top quad at y = 119.0 (color 555962)
    // Part 2: static lane paint quad at y = 119.02 (color f8f6df)
    const verts = [
        // Pier vertical quad (0..3): y = 108.5..116.5
        [10000, qY(108.5), 30000],
        [20000, qY(108.5), 30000],
        [20000, qY(116.5), 30000],
        [10000, qY(116.5), 30000],
        // Overhead portal vertical quad (4..7): y = 123.5..125.0 at exact same plan edge!
        [10000, qY(123.5), 30000],
        [20000, qY(123.5), 30000],
        [20000, qY(125.0), 30000],
        [10000, qY(125.0), 30000],
        // Wearing asphalt horizontal quad (8..11): y = 119.0
        [10000, qY(119.0), 25000],
        [20000, qY(119.0), 25000],
        [20000, qY(119.0), 35000],
        [10000, qY(119.0), 35000],
        // Static paint horizontal quad (12..15): y = 119.02
        [14000, qY(119.02), 25000],
        [16000, qY(119.02), 25000],
        [16000, qY(119.02), 35000],
        [14000, qY(119.02), 35000],
    ];
    const indices = new Uint16Array([
        0, 1, 2, 0, 2, 3,
        4, 5, 6, 4, 6, 7,
        8, 9, 10, 8, 10, 11,
        12, 13, 14, 12, 14, 15,
    ]);
    const header = {
        version: 1,
        id: 'test-civil-bridge',
        detail: 'fine',
        vertexCount: verts.length,
        triangleCount: indices.length / 3,
        indexBytes: 2,
        frame: { minX: 0, minY: 0, minZ, sizeX: 80, sizeY: 80, sizeZ },
        anchor,
        parts: [
            { kind: 'solid', color: 'b8b6ad', vertexStart: 0, vertexCount: 8, indexStart: 0, indexCount: 12 },
            { kind: 'solid', color: '555962', vertexStart: 8, vertexCount: 4, indexStart: 12, indexCount: 6 },
            { kind: 'solid', color: 'f8f6df', vertexStart: 12, vertexCount: 4, indexStart: 18, indexCount: 6 },
        ],
    };
    const headerBytes = new TextEncoder().encode(JSON.stringify(header));
    const posStart = 8 + headerBytes.byteLength;
    const posByteLen = verts.length * 6;
    const idxStart = posStart + Math.ceil(posByteLen / 4) * 4;
    const out = new Uint8Array(idxStart + indices.byteLength);
    const view = new DataView(out.buffer);
    view.setUint32(0, LMD1_MAGIC, true);
    view.setUint32(4, headerBytes.byteLength, true);
    out.set(headerBytes, 8);
    let p = posStart;
    for (const [x, y, z] of verts) {
        view.setUint16(p, x, true);
        view.setUint16(p + 2, y, true);
        view.setUint16(p + 4, z, true);
        p += 6;
    }
    for (let i = 0; i < indices.length; i += 1) {
        view.setUint16(idxStart + i * 2, indices[i], true);
    }
    return out;
}

test('filterStation3DCatalogModels excludes auto-standin crossings and retains bespoke civil & buildings', () => {
    const catalog = [
        { id: 'ordinary-house', lon: 15.97, lat: 45.80 },
        {
            id: 'bespoke-river-bridge',
            lon: 15.98,
            lat: 45.79,
            civil: {
                role: 'bespoke-civil',
                structure_ways: [101, 102],
                elevation_pins: [{ osm_id: 101, lon: 15.98, lat: 45.79, y: 120.5, sigma_m: 0.06 }],
            },
        },
        {
            id: 'generic-crossing-standin',
            lon: 15.98,
            lat: 45.795,
            civil: {
                role: 'auto-standin',
                structure_ways: [202],
            },
        },
    ];
    const filtered = filterStation3DCatalogModels(catalog);
    assert.deepEqual(filtered.map(m => m.id), ['ordinary-house', 'bespoke-river-bridge']);
    const ways = collectBespokeStructureWayIds(filtered);
    assert.deepEqual([...ways], ['101', '102']);
    const pins = collectCivilElevationPins(filtered);
    assert.equal(pins.length, 1);
    assert.equal(pins[0].osmId, '101');
    assert.equal(pins[0].y, 120.5);
});

test('bespoke civil bridge couples with regional solver and procedural overpass seamlessly', () => {
    const tile = { z: 16, x: 35676, y: 23371 };
    const bounds = tileBoundsGeo(tile.z, tile.x, tile.y);
    const midLon = (bounds.west + bounds.east) * 0.5;
    const southLat = bounds.south + (bounds.north - bounds.south) * 0.12;
    const bridgeStartLat = bounds.south + (bounds.north - bounds.south) * 0.25;
    const bridgeEndLat = bounds.south + (bounds.north - bounds.south) * 0.55;
    const overpassStartLat = bounds.south + (bounds.north - bounds.south) * 0.70;
    const overpassEndLat = bounds.south + (bounds.north - bounds.south) * 0.84;
    const northLat = bounds.south + (bounds.north - bounds.south) * 0.94;
    const crossLat = (overpassStartLat + overpassEndLat) * 0.5;

    // Terrain has a deep river channel (108 m) under the southern custom bridge, rising to 112 m banks.
    const gridW = 33;
    const gridH = 33;
    const heights = new Float32Array(gridW * gridH);
    for (let r = 0; r < gridH; r += 1) {
        const lat = bounds.north - (r / (gridH - 1)) * (bounds.north - bounds.south);
        const inRiver = lat > bridgeStartLat + 0.0002 && lat < bridgeEndLat - 0.0002;
        for (let c = 0; c < gridW; c += 1) {
            heights[r * gridW + c] = inRiver ? 108.0 : 112.0;
        }
    }
    const elevationGrid = { width: gridW, height: gridH, bounds, heights };

    const roads = [
        // South approach (at-grade)
        {
            type: 'Feature',
            properties: { osm_id: 5001, highway_type: 'secondary', lanes: 2, width_meters: 8 },
            geometry: { type: 'LineString', coordinates: [[midLon, southLat], [midLon, bridgeStartLat]] },
        },
        // Custom river bridge (way 5002, bridge=yes)
        {
            type: 'Feature',
            properties: { osm_id: 5002, highway_type: 'secondary', bridge: true, layer: 1, lanes: 2, width_meters: 8 },
            geometry: { type: 'LineString', coordinates: [[midLon, bridgeStartLat], [midLon, bridgeEndLat]] },
        },
        // Connecting arterial between custom river bridge and northern procedural overpass
        {
            type: 'Feature',
            properties: { osm_id: 5003, highway_type: 'secondary', lanes: 2, width_meters: 8 },
            geometry: { type: 'LineString', coordinates: [[midLon, bridgeEndLat], [midLon, overpassStartLat]] },
        },
        // Procedural overpass (way 5004, NO bespoke custom model — only an auto-standin which must be ignored!)
        {
            type: 'Feature',
            properties: { osm_id: 5004, highway_type: 'secondary', bridge: true, layer: 1, lanes: 2, width_meters: 8 },
            geometry: { type: 'LineString', coordinates: [[midLon, overpassStartLat], [midLon, overpassEndLat]] },
        },
        // North approach (at-grade)
        {
            type: 'Feature',
            properties: { osm_id: 5005, highway_type: 'secondary', lanes: 2, width_meters: 8 },
            geometry: { type: 'LineString', coordinates: [[midLon, overpassEndLat], [midLon, northLat]] },
        },
        // Lower east-west arterial crossing underneath procedural overpass 5004
        {
            type: 'Feature',
            properties: { osm_id: 6001, highway_type: 'primary', lanes: 2, width_meters: 9 },
            geometry: { type: 'LineString', coordinates: [[bounds.west + 0.0004, crossLat], [bounds.east - 0.0004, crossLat]] },
        },
    ];

    const bridgeMidLat = (bridgeStartLat + bridgeEndLat) * 0.5;
    const customModels = [
        {
            id: 'custom-arch-bridge',
            lon: midLon,
            lat: bridgeMidLat,
            radiusM: 90,
            civil: {
                role: 'bespoke-civil',
                structureWays: [5002],
                elevationPins: [
                    { osmId: 5002, lon: midLon, lat: bridgeStartLat + 0.00025, y: 118.4, sigmaM: 0.12, layer: 1, regime: 'bridge' },
                    { osmId: 5002, lon: midLon, lat: bridgeMidLat, y: 119.5, sigmaM: 0.05, layer: 1, regime: 'bridge' },
                    { osmId: 5002, lon: midLon, lat: bridgeEndLat - 0.00025, y: 118.4, sigmaM: 0.12, layer: 1, regime: 'bridge' },
                ],
            },
        },
        {
            id: 'standin-overpass-5004',
            lon: midLon,
            lat: crossLat,
            radiusM: 20,
            civil: {
                role: 'auto-standin',
                structureWays: [5004],
            },
        },
    ];

    // 1. Verify regional solve honors the bespoke bridge's 119.5 m wearing crown (+0.12 m formation)
    //    instead of sagging into the 108 m river, and keeps 0.000 m continuity at shared nodes.
    const pins = collectCivilElevationPins(filterStation3DCatalogModels(customModels), bounds);
    const solved = solveRegionalElevations({ bounds, elevationGrid, roads, water: [], elevationPins: pins });
    const way5001 = solved.ways.find(w => w.key.startsWith('5001:'));
    const way5002 = solved.ways.find(w => w.key.startsWith('5002:'));
    const way5003 = solved.ways.find(w => w.key.startsWith('5003:'));
    const way5004 = solved.ways.find(w => w.key.startsWith('5004:'));
    assert.ok(way5002 && way5004);
    const midBridgeWearingY = way5002.ys[Math.floor(way5002.ys.length / 2)] - 0.12;
    assert.ok(Math.abs(midBridgeWearingY - 119.5) < 0.15, `expected ~119.5 m crown, got ${midBridgeWearingY}`);
    // Exact 0.000 m join at both bridge abutments and overpass abutments
    assert.ok(Math.abs(way5001.ys[way5001.ys.length - 1] - way5002.ys[0]) < 1e-6);
    assert.ok(Math.abs(way5002.ys[way5002.ys.length - 1] - way5003.ys[0]) < 1e-6);
    assert.ok(Math.abs(way5003.ys[way5003.ys.length - 1] - way5004.ys[0]) < 1e-6);

    // 2. Compile tile and verify:
    //    - custom bridge 5002 HAS drivable bridgeDeck support (cars never fall through!)
    //      and NO procedural bridgeStructure box-girder/parapet at mid-span,
    //    - procedural overpass 5004 (whose auto-standin was ignored) HAS BOTH drivable
    //      bridgeDeck support AND procedural bridgeStructure!
    const compiled = compileBakedCityTile({
        tile,
        elevationGrid,
        roads,
        customModels,
        regionalElevationSolve: solved,
    });
    const decoded = decodeBakedCityTile(compiled.bytes);
    const col = createBakedTileCollision(decoded, 0, 0);
    const midX = decoded.spanX * 0.5;
    const zBridgeMid = ((bounds.north - bridgeMidLat) / (bounds.north - bounds.south)) * decoded.spanZ;
    const zOverpassMid = ((bounds.north - crossLat) / (bounds.north - bounds.south)) * decoded.spanZ;

    const customBridgeDeckY = col.roofYAt(midX, zBridgeMid, Infinity, { bridgeOnly: true });
    assert.ok(Number.isFinite(customBridgeDeckY), 'custom bridge must emit drivable bridgeDeck support');
    assert.ok(Math.abs(customBridgeDeckY - 119.515) < 0.2, `unexpected custom bridge deck Y: ${customBridgeDeckY}`);

    const procOverpassDeckY = col.roofYAt(midX, zOverpassMid, Infinity, { bridgeOnly: true });
    assert.ok(Number.isFinite(procOverpassDeckY) && procOverpassDeckY > 116.5, `procedural overpass must build elevated deck, got ${procOverpassDeckY}`);

    // Lower road under overpass remains drivable underneath (< 113 m) when queried with maxY = 114
    const lowerRoadY = col.groundYAt(midX, zOverpassMid, 114.0);
    assert.ok(Number.isFinite(lowerRoadY) && lowerRoadY < 113.0, `lower road under overpass must stay clear, got ${lowerRoadY}`);

    // Procedural bridgeStructure exists ONLY near zOverpassMid, NOT at zBridgeMid!
    const structSurf = decoded.surfaces.find(s => s.kind === 'bridgeStructure');
    assert.ok(structSurf && structSurf.indices.length > 0, 'procedural overpass must emit bridgeStructure');
    let structNearCustomMid = 0;
    let structNearProcMid = 0;
    for (let i = 0; i < structSurf.positions.length; i += 3) {
        const vz = structSurf.positions[i + 2];
        if (Math.abs(vz - zBridgeMid) < 15) structNearCustomMid += 1;
        if (Math.abs(vz - zOverpassMid) < 15) structNearProcMid += 1;
    }
    assert.equal(structNearCustomMid, 0, 'bespoke custom bridge span must suppress procedural bridgeStructure');
    assert.ok(structNearProcMid > 0, 'unmodeled overpass must retain procedural bridgeStructure');
});

test('conformCivilLandmarkModelBytes strips paint, recesses asphalt, warps height, and separates vertical wall intervals', () => {
    const raw = makeTestLmd1({ originLon: 15.98, originLat: 45.79, minZ: 108.0, sizeZ: 20.0 });
    const bounds = { west: 15.975, south: 45.785, east: 15.985, north: 45.795 };
    const elevationGrid = {
        width: 5,
        height: 5,
        bounds,
        heights: new Float32Array(25).fill(110.0),
    };
    const roads = [{
        type: 'Feature',
        properties: { osm_id: 9001, highway_type: 'secondary', bridge: true, layer: 1 },
        geometry: { type: 'LineString', coordinates: [[15.978, 45.79], [15.982, 45.79]] },
    }];
    // Suppose regional solve puts wearing deck at 119.60 m (60 cm higher than authored 119.00 m)
    const regionalSolve = solveRegionalElevations({
        bounds,
        elevationGrid,
        roads,
        elevationPins: [{ osmId: 9001, lon: 15.98, lat: 45.79, y: 119.6, sigmaM: 0.04, layer: 1, regime: 'bridge' }],
    });

    const conformed = conformCivilLandmarkModelBytes(raw, {
        civil: {
            role: 'bespoke-civil',
            structureWays: [9001],
            deckRecessM: 0.08,
            elevationPins: [{ osmId: 9001, lon: 15.98, lat: 45.79, y: 119.0, sigmaM: 0.06, layer: 1, regime: 'bridge' }],
        },
        regionalSolve,
    });
    assert.equal(conformed.stats.changed, true);
    assert.equal(conformed.stats.strippedTriangles, 2);
    assert.equal(conformed.stats.recessedVertices, 4);
    assert.ok(conformed.stats.maxPostDeltaM < 0.005);

    const decoded = decodeBakedLandmarkModel(conformed.bytes);
    // 8 initial triangles minus 2 stripped paint triangles = 6 triangles
    assert.equal(decoded.triangleCount, 6);
    // Asphalt vertex 8 was at 119.0 -> lifted +0.60 to 119.60 -> recessed -0.08 -> ~119.52 m!
    const asphaltY = decoded.positions[8 * 3 + 1];
    assert.ok(Math.abs(asphaltY - 119.52) < 0.03, `expected recessed asphalt ~119.52 m, got ${asphaltY}`);

    // Verify disjoint vertical wall intervals (under-deck pier vs overhead portal beam) do NOT fuse!
    const colData = buildLandmarkCollisionData(decoded);
    const segCount = colData.walls.length / 8;
    assert.equal(segCount, 2, 'under-deck pier and overhead portal beam must stay separate wall segments');
    const seg0Top = colData.walls[5];
    const seg1Base = colData.walls[8 + 4];
    assert.ok(seg1Base - seg0Top > 5.0, 'car clearance gap between pier top and portal beam must stay open');
});

test('sloped under-deck girders subdivide along slope and extractCivilLandmarkCollisionParts separates support from 3D barriers', () => {
    // Model an 18 m sloped bridge bay rising 1.0 m (z=0..18, deck y = 117.0 -> 118.0):
    // - under-deck girder top 0.25 m below deck (y = 115.5..116.75 at z=0 -> 116.5..117.75 at z=18)
    // - raised concrete sidewalk slab at x=-6..-3, y = 117.2 -> 118.2 (horizontal/sloped support)
    // - outer parapet railing wall at x=-6, y = 117.2..118.3 at z=0 -> 118.2..119.3 at z=18
    const positions = new Float32Array([
        // Girder quad (0..3) at x = 0
        0, 115.50, 0,
        0, 116.50, 18,
        0, 117.75, 18,
        0, 116.75, 0,
        // Sidewalk quad (4..7) at x = -6..-3
        -6, 117.20, 0,
        -3, 117.20, 0,
        -3, 118.20, 18,
        -6, 118.20, 18,
        // Outer parapet quad (8..11) at x = -6
        -6, 117.20, 0,
        -6, 118.20, 18,
        -6, 119.30, 18,
        -6, 118.30, 0,
    ]);
    const indices = new Uint32Array([
        0, 1, 2, 0, 2, 3,
        4, 5, 6, 4, 6, 7,
        8, 9, 10, 8, 10, 11,
    ]);
    const decoded = { positions, indices, offsetX: 10, offsetZ: -20 };

    // 1. Walk-mode wall extractor must subdivide the 18 m sloped girder so its downhill end
    //    never protrudes above the 117.0 m deck!
    const colData = buildLandmarkCollisionData(decoded);
    let girderSegs = 0;
    for (let i = 0; i < colData.walls.length; i += 8) {
        const ax = colData.walls[i];
        const az = colData.walls[i + 1];
        const bz = colData.walls[i + 3];
        const topY = colData.walls[i + 5];
        if (Math.abs(ax) < 0.2) {
            girderSegs += 1;
            const maxZ = Math.max(az, bz);
            const deckYAtEnd = 117.0 + (maxZ / 18) * 1.0;
            assert.ok(
                topY < deckYAtEnd - 0.1,
                `sloped girder slice z=[${az.toFixed(1)},${bz.toFixed(1)}] topY=${topY.toFixed(2)} protruded into deck ${deckYAtEnd.toFixed(2)}`,
            );
        }
    }
    assert.ok(girderSegs >= 6, `expected subdivided sloped girder slices, got ${girderSegs}`);

    // 2. True 3D civil collision parts split sidewalk support from sloped girder/parapet barriers
    const parts = extractCivilLandmarkCollisionParts(decoded, 'test-bridge');
    assert.ok(parts.support && parts.support.collisionRole === 'support');
    assert.equal(parts.support.indices.length / 3, 2, 'sidewalk slab produces 2 support triangles');
    assert.ok(parts.barriers && parts.barriers.collisionRole === 'obstacle');
    assert.equal(parts.barriers.indices.length / 3, 4, 'girder + parapet produce 4 barrier triangles');

    // 3. Rendered road surface trimesh compiler preserves obstacle collisionRole and separates it from support
    const trimesh = buildRenderedRoadSurfaceTrimeshData({
        parts: [parts.support, parts.barriers],
        centerX: 7,
        centerZ: -11,
        radiusM: 50,
    });
    assert.equal(trimesh.surfaces.length, 2);
    assert.equal(trimesh.surfaces.find(s => s.id.includes('civilDeck'))?.collisionRole, 'support');
    assert.equal(trimesh.surfaces.find(s => s.id.includes('civilBarrier'))?.collisionRole, 'obstacle');
});

test('conformCivilLandmarkModelBytes auto-pins unpinned approach ramps onto solved at-grade roads', () => {
    // Model with a flat authored deck at y = 120.00 m spanning 90 m north-south (z = 0..90 m):
    // - Authored bridge pin sits only at the south end (z = 85 m, solved bridge wearing Y = 120.0 m).
    // - North approach (z = 0..75 m) overlaps an at-grade road sloping down to 119.0 m at z = 0 m!
    const originLon = 15.95;
    const originLat = 45.78;
    const eastLon = originLon + 20 / (111320 * Math.cos((originLat * Math.PI) / 180));
    const southLat = originLat - 90 / 111320;
    const minZ = 114.0;
    const sizeZ = 10.0;
    const q = (v, lo, span) => Math.round(((v - lo) / span) * 65535);
    const uUp120 = q(120.0, minZ, sizeZ);
    const verts = [
        // North approach quad (z = 0..45 m) at x = 5..15 m, y = 120.0 m
        [q(5, 0, 20), uUp120, q(0, 0, 90)],
        [q(15, 0, 20), uUp120, q(0, 0, 90)],
        [q(15, 0, 20), uUp120, q(45, 0, 90)],
        [q(5, 0, 20), uUp120, q(45, 0, 90)],
        // South bridge quad (z = 45..90 m) at x = 5..15 m, y = 120.0 m
        [q(5, 0, 20), uUp120, q(45, 0, 90)],
        [q(15, 0, 20), uUp120, q(45, 0, 90)],
        [q(15, 0, 20), uUp120, q(90, 0, 90)],
        [q(5, 0, 20), uUp120, q(90, 0, 90)],
    ];
    const indices = [0, 3, 2, 0, 2, 1, 4, 7, 6, 4, 6, 5];
    const header = {
        version: 1,
        id: 'test-rotor-approach',
        detail: 'fine',
        vertexCount: verts.length,
        triangleCount: indices.length / 3,
        indexBytes: 2,
        anchor: { origin: [originLon, originLat], east: [eastLon, originLat], south: [originLon, southLat] },
        frame: { minZ, sizeZ },
        parts: [{ color: '555962', vertexStart: 0, vertexCount: verts.length, indexStart: 0, indexCount: indices.length }],
    };
    const headerBytes = new TextEncoder().encode(JSON.stringify(header));
    const posStart = 8 + headerBytes.byteLength;
    const idxStart = posStart + Math.ceil((verts.length * 6) / 4) * 4;
    const raw = new Uint8Array(idxStart + indices.length * 2);
    const dv = new DataView(raw.buffer);
    dv.setUint32(0, LMD1_MAGIC, true);
    dv.setUint32(4, headerBytes.byteLength, true);
    raw.set(headerBytes, 8);
    verts.forEach((v, i) => {
        dv.setUint16(posStart + i * 6, v[0], true);
        dv.setUint16(posStart + i * 6 + 2, v[1], true);
        dv.setUint16(posStart + i * 6 + 4, v[2], true);
    });
    indices.forEach((ix, i) => dv.setUint16(idxStart + i * 2, ix, true));

    const bounds = { west: originLon - 0.002, south: southLat - 0.002, east: eastLon + 0.002, north: originLat + 0.002 };
    const roadLon = originLon + 10 / (111320 * Math.cos((originLat * Math.PI) / 180));
    const width = 5;
    const height = 9;
    const heights = new Float32Array(width * height);
    for (let r = 0; r < height; r += 1) {
        const latR = bounds.north - (r / (height - 1)) * (bounds.north - bounds.south);
        const zM = (originLat - latR) * 111320;
        // Slopes smoothly from 119.12 m at z=0 m (so wearing asphalt = 119.00 m) up to 120.12 m at z=90 m
        const h = 119.12 + Math.max(0, Math.min(1, zM / 90)) * 1.0;
        for (let c = 0; c < width; c += 1) heights[r * width + c] = h;
    }
    const midLat = originLat - 75 / 111320;
    const roads = [
        {
            type: 'Feature',
            properties: { osm_id: 9101, highway_type: 'primary' },
            geometry: { type: 'LineString', coordinates: [[roadLon, originLat + 0.0005], [roadLon, midLat]] },
        },
        {
            type: 'Feature',
            properties: { osm_id: 9102, highway_type: 'primary', bridge: true, layer: 1 },
            geometry: { type: 'LineString', coordinates: [[roadLon, midLat], [roadLon, southLat]] },
        },
    ];
    const bridgePinLat = originLat - 85 / 111320;
    const regionalSolve = solveRegionalElevations({
        bounds,
        elevationGrid: { width, height, bounds, heights },
        roads,
        elevationPins: [{ osmId: 9102, lon: roadLon, lat: bridgePinLat, y: 120.0, sigmaM: 0.05, layer: 1, regime: 'bridge' }],
    });

    const conformed = conformCivilLandmarkModelBytes(raw, {
        civil: {
            role: 'bespoke-civil',
            structureWays: [9102],
            deckRecessM: 0.08,
            elevationPins: [{ osmId: 9102, lon: roadLon, lat: bridgePinLat, y: 120.0, sigmaM: 0.05, layer: 1, regime: 'bridge' }],
        },
        regionalSolve,
    });
    assert.ok(conformed.stats.autoApproachPins >= 5, `expected auto approach pins along 75 m ramp, got ${conformed.stats.autoApproachPins}`);
    const dec = decodeBakedLandmarkModel(conformed.bytes);
    // Compute the exact solved at-grade wearing Y at z = 0 (originLat) from way 9101
    const way9101 = regionalSolve.ways.find(w => w.key.startsWith('9101:'));
    const [, rz0] = regionalSolve.frame.toLocal(roadLon, originLat);
    let solvedAtZ0 = null;
    for (let i = 1; i < way9101.pts.length; i += 1) {
        const zA = way9101.pts[i - 1][1], zB = way9101.pts[i][1];
        if ((rz0 >= Math.min(zA, zB) - 1e-4) && (rz0 <= Math.max(zA, zB) + 1e-4)) {
            const t = Math.abs(zB - zA) > 1e-6 ? (rz0 - zA) / (zB - zA) : 0;
            solvedAtZ0 = way9101.ys[i - 1] + (way9101.ys[i] - way9101.ys[i - 1]) * t - 0.12;
            break;
        }
    }
    assert.ok(Number.isFinite(solvedAtZ0), 'expected solved wearing Y at z = 0');
    const expectedNorthAsphaltY = solvedAtZ0 - 0.08;
    const northAsphaltY = dec.positions[1];
    assert.ok(
        Math.abs(northAsphaltY - expectedNorthAsphaltY) < 0.05,
        `expected north approach edge warped down to ~${expectedNorthAsphaltY.toFixed(3)} m (flush below ${solvedAtZ0.toFixed(3)} m road), got ${northAsphaltY.toFixed(3)} m`,
    );
});

test('solveRegionalElevations carves headroom for at-grade pedestrian/cycle underpasses beneath road bridges', () => {
    const originLat = 45.7772;
    const originLon = 15.9528;
    const cosLat = Math.cos(originLat * Math.PI / 180);
    const bounds = {
        west: originLon - 0.004,
        east: originLon + 0.004,
        south: originLat - 0.003,
        north: originLat + 0.003,
    };
    const width = 41;
    const height = 41;
    const heights = new Float32Array(width * height);
    // Simulate a depressed bowl (114.8 m) with a fake LiDAR/DTM bridge-deck ridge (119.5 m)
    // right across the middle where the road overpass crosses the pedestrian/cycleway.
    for (let r = 0; r < height; r += 1) {
        const lat = bounds.north - (r / (height - 1)) * (bounds.north - bounds.south);
        const dzM = (originLat - lat) * 111320;
        const ridge = Math.abs(dzM) < 12 ? 4.7 * Math.cos((dzM / 12) * Math.PI * 0.5) : 0;
        for (let c = 0; c < width; c += 1) {
            heights[r * width + c] = 114.8 + ridge;
        }
    }
    const dLon = (m) => originLon + m / (111320 * cosLat);
    const dLat = (m) => originLat + m / 111320;
    const roads = [
        // East-west road overpass bridge across the middle (z = 0)
        {
            type: 'Feature',
            properties: { osm_id: 9501, highway_type: 'secondary', bridge: true, layer: 1, lanes: 3 },
            geometry: { type: 'LineString', coordinates: [[dLon(-40), dLat(0)], [dLon(40), dLat(0)]] },
        },
        // At-grade cycleway passing north-south underneath the road bridge
        {
            type: 'Feature',
            properties: { osm_id: 9502, highway_type: 'cycleway', layer: 0 },
            geometry: { type: 'LineString', coordinates: [[dLon(0), dLat(-45)], [dLon(0), dLat(45)]] },
        },
    ];
    const solved = solveRegionalElevations({
        bounds,
        elevationGrid: { width, height, bounds, heights },
        roads,
        elevationPins: [
            { osmId: 9501, lon: dLon(0), lat: dLat(0), y: 120.15, sigmaM: 0.08, layer: 1, regime: 'bridge' },
        ],
    });
    const pedWay = solved.ways.find(w => w.key.startsWith('9502:'));
    assert.ok(pedWay, 'at-grade cycleway passing beneath a bridge must be included in solved ways');
    // Sample solved cycleway elevation right at the bridge crossing (middle vertex)
    const midIdx = Math.floor(pedWay.ys.length / 2);
    const underpassY = pedWay.ys[midIdx];
    const clearanceM = 120.15 - underpassY;
    assert.ok(
        clearanceM >= 3.6,
        `expected pedestrian/cycle underpass floor well below 120.15 m bridge deck (got y=${underpassY.toFixed(2)} m, clearance=${clearanceM.toFixed(2)} m)`,
    );
    assert.ok(
        underpassY < 116.6,
        `expected fake 119.5 m DTM ridge to be carved down below 116.6 m, got ${underpassY.toFixed(2)} m`,
    );
});

test('a structure says where the ground is opened under it, and half a box opens nothing', () => {
    const box = { lon: 15.97688, lat: 45.81392, bearing_deg: 11, before_m: 9.6, after_m: 9.6, half_width_m: 4, min_y: 123.2, max_y: 133.9 };
    const { groundOpenings } = normalizeCivilContract({
        civil: { role: 'bespoke-civil', ground_openings: [box, { ...box, max_y: null }, { ...box, half_width_m: 0 }, { ...box, max_y: 100 }] },
    });
    assert.deepEqual(groundOpenings, [{
        lon: 15.97688, lat: 45.81392, bearingDeg: 11, beforeM: 9.6, afterM: 9.6, halfWidthM: 4, minY: 123.2, maxY: 133.9,
    }]);
    // As the manifest carries it on.
    assert.deepEqual(normalizeCivilContract({ civil: { role: 'bespoke-civil', groundOpenings } }).groundOpenings, groundOpenings);
    assert.deepEqual(normalizeCivilContract({ civil: { role: 'bespoke-civil' } }).groundOpenings, []);
});

test('the ground a structure is built into is level at its foot and its top, and the survey\'s a few metres away', () => {
    const box = { lon: 16, lat: 45.8, bearing_deg: 90, before_m: 10, half_width_m: 6 };
    const ground = createStructureGround([{ civil: { role: 'bespoke-civil', ground_levels: [
        { ...box, after_m: 0, y: 125 }, { ...box, before_m: 0, after_m: 10, y: 131 },
    ] } }], () => ({ x: 100, z: 50 }));
    assert.equal(ground(92, 50, 127.3), 125);
    assert.equal(ground(108, 54, 127.3), 131);
    assert.equal(ground(100, 40, 127.3), 127.3, 'beside it');
    assert.ok(Math.abs(ground(88.5, 50, 128) - 126.5) < 1e-9, 'half way out of it');
    assert.equal(createStructureGround([{ civil: { role: 'bespoke-civil' } }, { id: 'house' }], () => ({ x: 0, z: 0 })), null);
});
