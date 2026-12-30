// The baked city answers for the ground like every other terrain: lon before lat. It once
// took them the other way round, found no ground anywhere, and so no scheduled tram was
// ever drawn there.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

import { geoToLocal } from '../core/math.js';

const source = readFileSync(new URL('../world/baked-city.js', import.meta.url), 'utf8');
const start = source.indexOf('function createTerrainReferenceAdapter(');
const adapter = source.slice(start, source.indexOf('\n}\n', start) + 3);

const ANCHOR = { anchorLat: 45.8, anchorLon: 16 };
const state = { ...ANCHOR, resident: new Map(), terrainListeners: new Set() };
// Ground that rises 5 cm a metre to the east, and is loaded 200 m around.
const scope = {
    active: state, geoToLocal, Math, Number, Object,
    bakedCityTerrainHeightAtLocal: (x, z) => (Math.hypot(x, z) < 200 ? 113 + x * 0.05 : null),
    bakedCitySupportYAtLocal: () => null,
};
vm.runInNewContext(`${adapter}; this.create = createTerrainReferenceAdapter;`, scope);
const terrain = scope.create(state, {});
const lonAt = x => 16 + x / (111320 * Math.cos(45.8 * Math.PI / 180));

test('height and slope are asked for by lon, then lat', () => {
    assert.ok(Math.abs(terrain.evidenceSceneYAt(lonAt(100), 45.8) - 118) < 0.05);
    assert.ok(Math.abs(terrain.evidenceSlopeAlongHeadingDeg(lonAt(100), 45.8, 90) - 2.86) < 0.02);
    assert.ok(Math.abs(terrain.evidenceSlopeAlongHeadingDeg(lonAt(100), 45.8, 270) + 2.86) < 0.02);
    assert.ok(Math.abs(terrain.evidenceSlopeAlongHeadingDeg(lonAt(100), 45.8, 0)) < 0.01);
});

test('where no ground is loaded there is no answer', () => {
    assert.equal(terrain.evidenceSceneYAt(lonAt(500), 45.8), null);
    assert.equal(terrain.evidenceSlopeAlongHeadingDeg(lonAt(500), 45.8, 90), null);
    assert.equal(terrain.evidenceSceneYAt(undefined, 45.8), null);
});
