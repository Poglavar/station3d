// A crossing's solid blocks never reach a city tile, also while the stored never_drawn list still names the
// release's blocks by their earlier numbers, and a tile is baked again when those numbers change.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCityTileBaker } from '../../../tools/lib/city-tile-baker.mjs';
import { lonLatToTile } from '../core/baked-city-tile.js';

const LON = 15.9741, LAT = 45.8042;
const model = (id, hides, shell_hides = []) => ({ id, version: '1', lon: LON, lat: LAT, radius_m: 20, ground_z_m: 113, height_m: 12, triangles: 900, hides, shell_hides });

async function catalog(t, { crossingHides, neverDrawn, houseHides = ['11'] }) {
    const outDir = await mkdtemp(join(tmpdir(), 'station3d-baker-'));
    t.after(() => rm(outDir, { recursive: true, force: true }));
    const answers = {
        '/buildings/landmark-models': { models: [model('house', houseHides, houseHides), model('crossing', crossingHides, crossingHides.slice(0, 1))] },
        '/buildings/towers': { towers: { crossing: { _meta: { civil: { role: 'auto-standin', structure_ways: [1] } } } } },
        '/buildings/landmark-tiles': { never_drawn: neverDrawn },
    };
    t.mock.method(globalThis, 'fetch', async (url) => {
        const body = answers[new URL(url).pathname.replace(/^\/api/, '')];
        return new Response(JSON.stringify(body ?? null), { status: body ? 200 : 404 });
    });
    const logged = [];
    const baker = createCityTileBaker({ apiBase: 'http://api.test/api', massingRelease: 'r1', outDir, logger: line => logged.push(line) });
    await baker.refreshCatalog();
    const { x, y } = lonLatToTile(LON, LAT, 16);
    const [, hidden, shells] = logged.join('\n').match(/hiding (\d+) survey feature IDs, (\d+) stand-in shells/).map(Number);
    return { hidden, shells, hash: baker.getTileHidesHash(16, x, y), models: baker.getManifestModels().map(m => m.id) };
}

test('a crossing\'s blocks are left out by the release\'s own numbers when the stored list is out of date', async (t) => {
    const stale = await catalog(t, { crossingHides: ['21', '22'], neverDrawn: ['91', '92'] });
    assert.deepEqual(stale.models, ['house'], 'the crossing itself is built by the grade solver, not drawn as a model');
    assert.equal(stale.hidden, 5, 'the house, both blocks of the crossing and the two listed ones');
    assert.equal(stale.shells, 1, 'the house alone may have a stand-in; a block of the crossing never');
});

test('a block a house shares with a crossing is no stand-in', async (t) => {
    const shared = await catalog(t, { crossingHides: ['11'], neverDrawn: [] });
    assert.equal(shared.shells, 0);
});

test('a tile is baked again when the blocks of a crossing in it get new numbers', async (t) => {
    const before = await catalog(t, { crossingHides: ['21', '22'], neverDrawn: [] });
    const same = await catalog(t, { crossingHides: ['21', '22'], neverDrawn: [] });
    const after = await catalog(t, { crossingHides: ['31', '32'], neverDrawn: [] });
    assert.equal(same.hash, before.hash);
    assert.notEqual(after.hash, before.hash);
});
