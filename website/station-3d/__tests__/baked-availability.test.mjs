import test from 'node:test';
import assert from 'node:assert/strict';

import { settleBakedTiles, settledBakedTiles } from '../core/baked-availability.js';

const provider = { apiBaseUrl: 'https://world.example/api', worldProfile: { bakedTiles: { manifestUrl: 'tiles/manifest.json' } } };
const answer = (body, status = 200) => ({ calls: [], fetchImpl: async () => new Response(JSON.stringify(body), { status }), documentBase: 'https://site.example/' });
const quiet = (t) => { t.mock.method(console, 'warn', () => {}); };

test('a session draws from baked tiles when the server offers them for its start', async () => {
    const bounds = { west: 13, south: 42, east: 20, north: 47 };
    const seen = [];
    const options = { documentBase: 'https://site.example/', fetchImpl: async (url) => { seen.push(url); return new Response(JSON.stringify({ bounds })); } };
    assert.equal(await settleBakedTiles(provider, { lat: 45, lon: 15 }, options), true);
    assert.deepEqual(seen, ['https://world.example/api/tiles/manifest.json']);
    assert.equal(settledBakedTiles().config, provider.worldProfile.bakedTiles);
    assert.equal(await settleBakedTiles(provider, { lat: 48.8, lon: 2.3 }, options), false);
    assert.equal(settledBakedTiles().config, null);
});

test('without an answer the session streams, and never fails to open', async (t) => {
    quiet(t);
    assert.equal(await settleBakedTiles(provider, {}, answer({}, 404)), false);
    assert.equal(await settleBakedTiles(provider, {}, { ...answer({}), fetchImpl: async () => { throw new TypeError('offline'); } }), false);
    assert.equal(settledBakedTiles().manifest, null);
    assert.equal(await settleBakedTiles({ worldProfile: {} }, {}, answer({})), false);
});

test('a late answer for a closed session does not decide the next one', async () => {
    let answerFirst;
    const first = settleBakedTiles(provider, {}, { ...answer({}), fetchImpl: () => new Promise((resolve) => { answerFirst = () => resolve(new Response('{}')); }) });
    assert.equal(await settleBakedTiles({ worldProfile: {} }, {}, answer({})), false);
    answerFirst();
    assert.equal(await first, false);
    assert.equal(settledBakedTiles().config, null);
});
