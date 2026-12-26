// A configured world profile overrides the neutral profile field by field; it does not replace it.
import test from 'node:test';
import assert from 'node:assert/strict';

import { configureWorldProvider } from '../core/api.js';
import { DEFAULT_WORLD_PROFILE, getLocation, resolveWorldProfile } from '../core/locations.js';

test('no configured profile is the neutral profile', () => {
    assert.equal(resolveWorldProfile(null), DEFAULT_WORLD_PROFILE);
    assert.equal(resolveWorldProfile(undefined), DEFAULT_WORLD_PROFILE);
});

test('a profile that names one capability keeps every other default', () => {
    const profile = resolveWorldProfile({ id: 'product-world', buildings: 'mesh' });
    assert.equal(profile.id, 'product-world');
    assert.equal(profile.buildings, 'mesh');
    assert.equal(profile.farBuildings, true);
    assert.equal(profile.apiDecor, true);
    assert.equal(profile.water, true);
    assert.deepEqual(profile.terrain, DEFAULT_WORLD_PROFILE.terrain);
    assert.deepEqual(profile.naturalGround, DEFAULT_WORLD_PROFILE.naturalGround);
    assert.deepEqual(profile.urbanGround, DEFAULT_WORLD_PROFILE.urbanGround);
});

test('a capability the product switches off stays off', () => {
    const profile = resolveWorldProfile({ farBuildings: false, water: false, urbanGround: null });
    assert.equal(profile.farBuildings, false);
    assert.equal(profile.water, false);
    assert.equal(profile.urbanGround, null);
    assert.equal(profile.apiDecor, true);
});

test('grouped settings merge one level down', () => {
    const profile = resolveWorldProfile({
        terrain: { surfaceStyle: 'rock' },
        naturalGround: { radiusM: 900 },
    });
    assert.deepEqual(profile.terrain, { surfaceStyle: 'rock' });
    assert.deepEqual(profile.naturalGround, { ...DEFAULT_WORLD_PROFILE.naturalGround, radiusM: 900 });
});

test('the active location of a configured world carries the merged profile', (t) => {
    t.after(() => configureWorldProvider());
    // The profile from the integration guide: only an id and a building source.
    configureWorldProvider({
        id: 'product',
        apiBaseUrl: '/world-api',
        worldProfile: { id: 'product-world', buildings: 'overture' },
    });
    const location = getLocation();
    assert.equal(location.id, 'product-world');
    assert.equal(location.farBuildings, true, 'the far ring is not switched off by omission');
    assert.equal(location.apiDecor, true);
    assert.equal(location.terrain.surfaceStyle, 'grass');
    assert.equal(location.urbanGround.maskSizePx, DEFAULT_WORLD_PROFILE.urbanGround.maskSizePx);
});
