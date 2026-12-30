// The solved ways as plain data (exportWays), for a consumer that draws its own city on the solver's heights.

import test from 'node:test';
import assert from 'node:assert/strict';

import { ROAD_SURFACE_BELOW_FORMATION_M, solveRegionalElevations } from '../core/baked-elevation-solver.js';

const bounds = { west: 15.970, south: 45.790, east: 15.990, north: 45.800 };
const elevationGrid = { width: 9, height: 9, bounds, heights: new Float32Array(81).fill(110) };
const lat = 45.795;
const road = (osmId, coordinates, properties = {}) => ({
    type: 'Feature',
    properties: { osm_id: osmId, highway_type: 'secondary', lanes: 2, width_meters: 8, ...properties },
    geometry: { type: 'LineString', coordinates },
});
// West to east: an approach on the ground, an overpass, the other approach; a road passing under the
// overpass; and a side street far from all of it.
const roads = [
    road(1, [[15.972, lat], [15.9795, lat]]),
    road(2, [[15.9795, lat], [15.9805, lat]], { bridge: true, layer: 1 }),
    road(3, [[15.9805, lat], [15.988, lat]]),
    road(4, [[15.980, 45.792], [15.980, 45.798]], { highway_type: 'primary' }),
    road(5, [[15.972, 45.7915], [15.976, 45.7915]], { highway_type: 'residential' }),
];
const solved = solveRegionalElevations({ bounds, elevationGrid, roads });
const byId = ways => new Map(ways.map(way => [way.id, way]));

test('a way is exported with where it runs, its solved heights and the ground beneath', () => {
    const ways = byId(solved.exportWays());
    assert.deepEqual([...ways.keys()].sort(), ['1:secondary', '2:secondary', '3:secondary', '4:primary', '5:residential']);
    const deck = ways.get('2:secondary');
    assert.equal(deck.regime, 'bridge');
    assert.equal(deck.layer, 1);
    assert.equal(deck.category, 'road');
    assert.equal(deck.halfW, 4);
    assert.equal(deck.coords.length, deck.ys.length);
    assert.equal(deck.coords.length, deck.ground.length);
    assert.equal(deck.from, 0);
    assert.equal(deck.of, deck.coords.length);
    assert.ok(Math.abs(deck.coords[0][0] - 15.9795) < 1e-7 && Math.abs(deck.coords[0][1] - lat) < 1e-7);
    assert.ok(deck.ground.every(height => Math.abs(height - 110) < 1e-6));
    // The deck clears the road beneath, and its carriageway lies below the solved formation top.
    const crown = Math.max(...deck.ys);
    assert.ok(crown - ROAD_SURFACE_BELOW_FORMATION_M > 110 + 4.5, `the deck is ${crown - 110} m over the road`);
});

test('the approaches meet the deck exactly and come down to the ground', () => {
    const ways = byId(solved.exportWays());
    const [west, deck, east] = ['1:secondary', '2:secondary', '3:secondary'].map(id => ways.get(id));
    assert.ok(Math.abs(west.ys.at(-1) - deck.ys[0]) < 1e-9);
    assert.ok(Math.abs(deck.ys.at(-1) - east.ys[0]) < 1e-9);
    assert.equal(west.regime, 'at-grade');
    assert.ok(west.ys.at(-1) - west.ground.at(-1) > 3, 'an embankment at the abutment');
    assert.ok(Math.abs(west.ys[0] - west.ground[0]) < 0.3, 'on the ground far from it');
});

test('ways that stay on the ground are left out when only departures are asked for', () => {
    const ways = byId(solved.exportWays({ minDepartureM: 0.25 }));
    assert.ok(ways.has('1:secondary') && ways.has('2:secondary') && ways.has('3:secondary'));
    assert.ok(!ways.has('5:residential'));
});

test('a box keeps the stretches inside it, with one point beyond each end', () => {
    const whole = byId(solved.exportWays()).get('1:secondary');
    const box = [15.975, 45.790, 15.978, 45.800];
    const parts = solved.exportWays({ box }).filter(way => way.id === '1:secondary');
    assert.equal(parts.length, 1);
    const [part] = parts;
    assert.equal(part.of, whole.coords.length);
    assert.ok(part.from > 0 && part.from + part.coords.length < whole.coords.length);
    assert.deepEqual(part.ys, whole.ys.slice(part.from, part.from + part.ys.length));
    assert.ok(part.coords[0][0] < box[0] && part.coords[1][0] >= box[0]);
    assert.ok(part.coords.at(-1)[0] > box[2] && part.coords.at(-2)[0] <= box[2]);
    assert.equal(solved.exportWays({ box }).some(way => way.id === '5:residential'), true, 'the side street crosses the box');
    assert.equal(solved.exportWays({ box: [15.9, 45.7, 15.91, 45.71] }).length, 0);
});
