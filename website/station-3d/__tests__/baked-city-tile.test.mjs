// Unit tests for S3T1 baked-city binary codec, offline tile compiler,
// facade attributes, O(1) terrain height sampling, and building collision.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
    computeBuildingFacadeAttributes,
    createBakedTileCollision,
    decodeBakedCityTile,
    lonLatToTile,
    sampleTileHeightGrid,
    tileBoundsGeo,
} from '../core/baked-city-tile.js';
import { compileBakedCityTile } from '../core/baked-city-builder.js';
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
        properties: { highway_type: 'residential' },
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
        geojsonBuildings,
        trees,
        gridSize: 17,
    });

    assert.ok(compiled.bytes.byteLength > 100);
    assert.ok(compiled.stats.triangles > 500);
    assert.equal(compiled.stats.trees, 2);
    assert.ok(compiled.stats.walls >= 4);

    const decoded = decodeBakedCityTile(compiled.bytes);
    assert.deepEqual(decoded.tile, tile);
    assert.equal(decoded.heightGridSize, 17);
    assert.ok(decoded.surfaces.some(s => s.kind === 'terrain'));
    assert.ok(decoded.surfaces.some(s => s.kind === 'asphalt'));
    assert.ok(decoded.surfaces.some(s => s.kind === 'curb'));
    assert.ok(decoded.surfaces.some(s => s.kind === 'greenery'));
    assert.ok(decoded.buildings);
    assert.equal(decoded.trees.length, 12);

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
