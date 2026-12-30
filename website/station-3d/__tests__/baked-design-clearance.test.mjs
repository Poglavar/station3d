// Applied designs in a decoded baked tile: what they take away, what they add, and what stays.
import test from 'node:test';
import assert from 'node:assert/strict';
import { addDesignBuildings, clearDesignLand, compileDesignClearance, insideRegions } from '../core/baked-design-clearance.js';
import { buildBuildingsFromGeoJson } from '../core/baked-city-builder.js';
import { buildBakedTileSpatialIndex, createBakedTileCollision, lonLatToTile, tileLocalFrame } from '../core/baked-city-tile.js';
import { geoToLocal, localToGeo } from '../core/math.js';
import { clearBakedProjectCutouts, getBakedProjectCutoutState, isPointInsideBakedProjectCutout, setBakedDesignGround, updateBakedProjectCutoutsFromRailFormation } from '../core/baked-project-cutout.js';

const { z, x, y } = lonLatToTile(15.9639, 45.8044, 16);
const frame = tileLocalFrame(z, x, y);
const anchor = [frame.originLon, frame.originLat];
// A square of the tile's own metres as a [lon, lat] ring.
const square = (left, top, size) => [[0, 0], [size, 0], [size, size], [0, size], [0, 0]].map(([dx, dz]) => {
    const at = localToGeo(left + dx, top + dz, ...anchor);
    return [at.lon, at.lat];
});
const house = (id, left, top, size = 10, height = 9) => ({
    type: 'Feature',
    properties: { source: 'test', object_id: id, height },
    geometry: { type: 'Polygon', coordinates: [square(left, top, size)] },
});
const compile = features => buildBuildingsFromGeoJson(features, frame, () => 100);
function tileWith(features) {
    const { buildings, walls } = compile(features);
    const decoded = {
        spanX: frame.spanX, spanZ: frame.spanZ, baseY: 100, surfaces: [], buildings,
        walls: Float32Array.from(walls),
        trees: Float32Array.from([20, 100, 20, 8, 3, 0, 80, 100, 80, 8, 3, 0]),
        lamps: Float32Array.from([21, 100, 21, 0, 81, 100, 81, 0]),
        props: Float32Array.from([1, 22, 100, 22, 0, 1, 1, 82, 100, 82, 0, 1]),
    };
    decoded.spatialIndex = buildBakedTileSpatialIndex(decoded);
    return decoded;
}
const wallsAt = (decoded, px, pz) => createBakedTileCollision(decoded, 0, 0).wallsNear(px, pz, 8, { minY: 101, maxY: 103 }).flatMap(o => o.segments).length;

test('a taken building loses its roof and walls, its neighbour keeps both', () => {
    const decoded = tileWith([house('taken', 20, 20), house('kept', 50, 20)]);
    const before = createBakedTileCollision(decoded, 0, 0);
    assert.ok(before.roofYAt(25, 25) > 108 && wallsAt(decoded, 20, 25) > 0);
    const { triangles } = clearDesignLand(decoded, compileDesignClearance({ buildings: [{ outer: square(20, 20, 10) }] }, ...anchor), 0, 0);
    assert.ok(triangles > 0);
    assert.equal(createBakedTileCollision(decoded, 0, 0).roofYAt(25, 25), null);
    assert.equal(wallsAt(decoded, 20, 25), 0);
    assert.ok(createBakedTileCollision(decoded, 0, 0).roofYAt(55, 25) > 108);
    assert.ok(wallsAt(decoded, 60, 25) > 0);
});

test('a building goes whole once a tenth of it is taken, and stays whole when a new one only leans on it', () => {
    const tile = () => {
        const { buildings, walls, buildingFeatures } = compile([house('cut', 20, 20, 20), house('neighbour', 60, 20, 20)]);
        return { spanX: frame.spanX, spanZ: frame.spanZ, baseY: 100, surfaces: [], buildings, walls: Float32Array.from(walls), provenance: { buildingFeatures } };
    };
    // Half of the first building, and a sliver along the edge of the second.
    const plan = compileDesignClearance({ buildings: [{ outer: square(5, 15, 25.5) }, { outer: square(79.5, 20, 20) }] }, ...anchor);
    const decoded = tile();
    clearDesignLand(decoded, plan, 0, 0);
    decoded.spatialIndex = buildBakedTileSpatialIndex(decoded);
    const collision = createBakedTileCollision(decoded, 0, 0);
    assert.equal(collision.roofYAt(22, 22), null);
    assert.equal(collision.roofYAt(38, 38), null, 'no half of it is left standing');
    assert.equal(wallsAt(decoded, 40, 30), 0);
    assert.ok(collision.roofYAt(78, 30) > 108 && wallsAt(decoded, 80, 30) > 0);
});

test('trees, lamps and furniture go only where a design lays ground, and a hole in it keeps them', () => {
    const decoded = tileWith([house('any', 200, 200)]);
    clearDesignLand(decoded, compileDesignClearance({ ground: [{ outer: square(10, 10, 30) }] }, ...anchor), 0, 0);
    assert.deepEqual([...decoded.trees], [80, 100, 80, 8, 3, 0]);
    assert.deepEqual([...decoded.lamps], [81, 100, 81, 0]);
    assert.deepEqual([...decoded.props], [1, 82, 100, 82, 0, 1]);
    const holed = tileWith([house('any', 200, 200)]);
    clearDesignLand(holed, compileDesignClearance({ ground: [{ outer: square(10, 10, 30), holes: [square(15, 15, 10)] }] }, ...anchor), 0, 0);
    assert.equal(holed.trees.length, 12);
});

test('a tile away from every design is left as it is', () => {
    const decoded = tileWith([house('far', 50, 50)]);
    const { trees, lamps, spatialIndex } = decoded;
    clearDesignLand(decoded, compileDesignClearance({ ground: [{ outer: square(-400, -400, 30) }], buildings: [{ outer: square(-400, -400, 30) }] }, ...anchor), 0, 0);
    assert.ok(decoded.trees === trees && decoded.lamps === lamps && decoded.spatialIndex === spatialIndex);
});

test('a design building joins the tile with its height, walls and collision', () => {
    const decoded = tileWith([house('own', 50, 50)]);
    addDesignBuildings(decoded, compile([house('tower', 20, 20, 12, 65.5)]));
    const { positions, normals, wall, style, color, indices } = decoded.buildings;
    const count = positions.length / 3;
    assert.deepEqual([normals.length, wall.length, style.length, color.length], [count * 3, count * 4, count * 4, count * 4]);
    assert.ok(indices.every(index => index < count));
    const collision = createBakedTileCollision(decoded, 0, 0);
    assert.ok(Math.abs(collision.roofYAt(26, 26) - 165.5) < 1);
    assert.ok(collision.roofYAt(55, 55) > 108);
    assert.ok(wallsAt(decoded, 20, 26) > 0);
});

test('a design building fills a tile that had none; one owned by another tile adds nothing', () => {
    const empty = { spanX: frame.spanX, spanZ: frame.spanZ, baseY: 100, surfaces: [], buildings: null, walls: null };
    addDesignBuildings(empty, compile([house('first', 20, 20)]));
    assert.ok(createBakedTileCollision(empty, 0, 0).roofYAt(25, 25) > 108);
    const other = tileWith([house('own', 50, 50)]);
    const before = other.buildings;
    addDesignBuildings(other, compile([house('elsewhere', -300, 20)]));
    assert.equal(other.buildings, before);
});

test('regions are placed around the session anchor', () => {
    const at = geoToLocal(...square(20, 20, 10)[0], ...anchor);
    assert.ok(Math.abs(at.x - 20) < 0.01 && Math.abs(at.z - 20) < 0.01);
    const { ground } = compileDesignClearance({ ground: [{ outer: square(20, 20, 10) }] }, ...anchor);
    assert.ok(insideRegions(ground, 25, 25) && !insideRegions(ground, 31, 25) && insideRegions(ground, 30.2, 25, 0.35));
});

test("a design's ground is hidden in the shader mask without becoming a hole to fall into", () => {
    const drawn = [];
    const context = new Proxy({}, { get: (_, name) => (...args) => { if (name === 'fill') drawn.push(args[0]); }, set: () => true });
    const createCanvas = () => ({ getContext: () => context });
    try {
        setBakedDesignGround(compileDesignClearance({ ground: [{ outer: square(20, 20, 10) }, { outer: square(40, 40, 10), holes: [square(42, 42, 2)] }] }, ...anchor).ground);
        updateBakedProjectCutoutsFromRailFormation(null, { createCanvas });
        assert.equal(getBakedProjectCutoutState().railCutEnabled, true);
        assert.deepEqual(drawn, ['nonzero', 'evenodd']);
        assert.equal(isPointInsideBakedProjectCutout(25, 25), false);
    } finally {
        setBakedDesignGround([]);
        clearBakedProjectCutouts();
    }
});
