import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';

import { projectNetworkPaths } from '../world/baked-city-life.js';

test('short junction lanes stay drivable and links to dropped paths are removed', () => {
    const lon = metres => 16 + metres / 77500;
    const path = (from, to, next) => ({ coords: [[lon(from), 45.8], [lon(to), 45.8]], next });
    const paths = projectNetworkPaths([
        path(0, 50, [1, 2]),
        path(50, 53, [3]),
        path(50, 50.1, [3]),
        path(53, 90, [[1, 1]]),
    ], 16, 45.8, { minLenM: 0.5 });
    assert.equal(paths[1] !== null, true, 'a 3 m lane is part of the network');
    assert.equal(paths[2], null);
    assert.deepEqual(paths[0].next, [1]);
    assert.deepEqual(paths[3].next, [[1, 1]]);
});

test('every ambient fleet model is packaged for release', () => {
    const life = readFileSync(new URL('../world/baked-city-life.js', import.meta.url), 'utf8');
    const manifest = readFileSync(new URL('../../../assets.manifest.json', import.meta.url), 'utf8');
    const start = life.indexOf('const ROAD_FLEET_SPECS');
    const fleet = life.slice(start, life.indexOf(']);', start));
    const studies = new Set([...fleet.matchAll(/study: '([a-z]+)'/g)].map(match => match[1]));
    assert.ok(studies.size >= 5, 'the fleet table was not found');
    for (const study of studies) {
        const file = `models/vehicles/fleet/${study}.json`;
        assert.ok(existsSync(new URL(`../${file}`, import.meta.url)), `${file} is missing`);
        assert.ok(manifest.includes(`"${file}"`), `${file} is not in assets.manifest.json`);
    }
});
