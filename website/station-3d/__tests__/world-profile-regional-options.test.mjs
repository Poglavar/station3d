// The regional world-profile settings (cityCentre, massiveCurtainBuildingIds,
// legacyBuildingCarves) keep today's built-in values when absent, take the
// configured value when set, switch off on null/false and reject malformed input.
import test from 'node:test';
import assert from 'node:assert/strict';

import { configureWorldProvider } from '../core/api.js';
import { getLocation } from '../core/locations.js';
import {
    BUILT_IN_CITY_CENTRE,
    BUILT_IN_MASSIVE_CURTAIN_BUILDING_IDS,
    resolveCityCentre,
    resolveMassiveCurtainBuildingIds,
} from '../core/world-profile-regional-options.js';
import { shouldLoadLegacyGdiCarves } from '../core/prefetched-records.js';
import { facadeProportions } from '../world/building-facade.js';

function configure(t, worldProfile) {
    configureWorldProvider({ worldProfile });
    t.after(() => configureWorldProvider());
}

// ── cityCentre ───────────────────────────────────────────────────────────

test('cityCentre: not configured keeps the built-in centre', (t) => {
    configure(t, { id: 'product-world' });
    const centre = resolveCityCentre(getLocation(), { fallbackName: 'City centre' });
    assert.deepEqual({ ...centre }, {
        label: 'TBJJ',
        title: 'Trg bana Josipa Jelačića',
        lat: 45.8131,
        lon: 15.9772,
    });
    assert.equal(centre, BUILT_IN_CITY_CENTRE);
    assert.equal(resolveCityCentre(undefined), BUILT_IN_CITY_CENTRE);
});

test('cityCentre: a configured centre replaces the built-in one', (t) => {
    configure(t, { cityCentre: { lat: 48.2082, lon: 16.3738, label: 'ST', title: 'Stephansplatz' } });
    assert.deepEqual({ ...resolveCityCentre(getLocation()) }, {
        label: 'ST', title: 'Stephansplatz', lat: 48.2082, lon: 16.3738,
    });
});

test('cityCentre: a missing title falls back to the label, then to the neutral name', () => {
    assert.deepEqual(
        { ...resolveCityCentre({ cityCentre: { lat: 1, lon: 2, label: 'Main square' } }, { fallbackName: 'City centre' }) },
        { label: 'Main square', title: 'Main square', lat: 1, lon: 2 },
    );
    assert.deepEqual(
        { ...resolveCityCentre({ cityCentre: { lat: 1, lon: 2, title: 'Old town' } }, { fallbackName: 'City centre' }) },
        { label: 'Old town', title: 'Old town', lat: 1, lon: 2 },
    );
    assert.deepEqual(
        { ...resolveCityCentre({ cityCentre: { lat: 1, lon: 2 } }, { fallbackName: 'City centre' }) },
        { label: 'City centre', title: 'City centre', lat: 1, lon: 2 },
    );
});

test('cityCentre: null switches the centre off', (t) => {
    configure(t, { cityCentre: null });
    assert.equal(resolveCityCentre(getLocation()), null);
});

test('cityCentre: a malformed centre throws a TypeError naming the field', () => {
    const bad = [
        'centre',
        [45, 15],
        { lat: '45.8', lon: 15.9 },
        { lat: 45.8 },
        { lat: Number.NaN, lon: 15.9 },
        { lat: 45.8, lon: Infinity },
        { lat: 95, lon: 15.9 },
        { lat: 45.8, lon: 15.9, title: 7 },
    ];
    for (const cityCentre of bad) {
        assert.throws(
            () => resolveCityCentre({ cityCentre }),
            (error) => error instanceof TypeError && /worldProfile\.cityCentre/.test(error.message),
            JSON.stringify(cityCentre),
        );
    }
});

test('facade proportions grade from the configured centre and are flat without one', () => {
    const anchorLat = 45.8131;
    const anchorLon = 15.9772;
    const atAnchor = { x: 0, z: 0, anchorLat, anchorLon };
    const periphery = facadeProportions({ ...atAnchor, x: 10000, centre: BUILT_IN_CITY_CENTRE });

    // Built-in centre at the anchor: centre proportions (tall floors, wide pitch).
    assert.deepEqual(facadeProportions({ ...atAnchor, centre: BUILT_IN_CITY_CENTRE }), { floorH: 3.6, pitch: 3.0 });
    // Periphery: the standard proportions a far building takes today.
    assert.ok(Math.abs(periphery.floorH - 2.9) < 1e-9 && Math.abs(periphery.pitch - 2.7) < 1e-9);
    // A centre configured 10 km away grades the same spot as periphery.
    const elsewhere = { lat: anchorLat + 0.09, lon: anchorLon, label: 'X', title: 'X' };
    assert.deepEqual(facadeProportions({ ...atAnchor, centre: elsewhere }), periphery);
    // No centre: every building, even at the old centre, takes exactly the periphery values.
    assert.deepEqual(facadeProportions({ ...atAnchor, centre: null }), periphery);
});

// ── massiveCurtainBuildingIds ────────────────────────────────────────────

test('massiveCurtainBuildingIds: not configured keeps the three built-in ids', (t) => {
    configure(t, { id: 'product-world' });
    assert.deepEqual([...resolveMassiveCurtainBuildingIds(getLocation())], [
        '23b2322d-0fc4-4302-9447-ba8ff8341a05',
        'a1501102-aa07-45a8-b7ce-7d4d9fd2bc2e',
        'c4302cd3-f4a4-41c4-9ef1-84bb4afd9018',
    ]);
    assert.deepEqual([...resolveMassiveCurtainBuildingIds(undefined)], [...BUILT_IN_MASSIVE_CURTAIN_BUILDING_IDS]);
});

test('massiveCurtainBuildingIds: a configured list replaces the built-in ids, as strings', (t) => {
    configure(t, { massiveCurtainBuildingIds: ['hall-a', 42, ' hall-b '] });
    const ids = resolveMassiveCurtainBuildingIds(getLocation());
    assert.deepEqual([...ids], ['hall-a', '42', 'hall-b']);
    assert.equal(ids.has('23b2322d-0fc4-4302-9447-ba8ff8341a05'), false);
    // The same profile array resolves to the same Set (built once per configuration).
    assert.equal(resolveMassiveCurtainBuildingIds(getLocation()), ids);
});

test('massiveCurtainBuildingIds: an empty list or null means no building', () => {
    assert.equal(resolveMassiveCurtainBuildingIds({ massiveCurtainBuildingIds: [] }).size, 0);
    assert.equal(resolveMassiveCurtainBuildingIds({ massiveCurtainBuildingIds: null }).size, 0);
});

test('massiveCurtainBuildingIds: a non-array or a bad id throws a TypeError naming the field', () => {
    for (const massiveCurtainBuildingIds of ['hall-a', 42, { a: 1 }, new Set(['hall-a']), [''], [null], [Number.NaN]]) {
        assert.throws(
            () => resolveMassiveCurtainBuildingIds({ massiveCurtainBuildingIds }),
            (error) => error instanceof TypeError && /worldProfile\.massiveCurtainBuildingIds/.test(error.message),
            String(massiveCurtainBuildingIds),
        );
    }
});

// ── legacyBuildingCarves ─────────────────────────────────────────────────

// The city id the existing built-in rule in prefetched-records.js accepts.
const BUILT_IN_CARVE_CITY = 'zagreb';

test('legacyBuildingCarves: not configured keeps the city-id rule', (t) => {
    configure(t, { id: 'product-world' });
    const setting = getLocation().legacyBuildingCarves;
    assert.equal(setting, undefined);
    assert.equal(shouldLoadLegacyGdiCarves(BUILT_IN_CARVE_CITY, setting), true);
    assert.equal(shouldLoadLegacyGdiCarves(` ${BUILT_IN_CARVE_CITY.toUpperCase()} `, setting), true);
    assert.equal(shouldLoadLegacyGdiCarves('split', setting), false);
    assert.equal(shouldLoadLegacyGdiCarves(null, setting), false);
    assert.equal(shouldLoadLegacyGdiCarves(BUILT_IN_CARVE_CITY), true);
});

test('legacyBuildingCarves: true loads the carves for any city', (t) => {
    configure(t, { legacyBuildingCarves: true });
    assert.equal(shouldLoadLegacyGdiCarves('split', getLocation().legacyBuildingCarves), true);
    assert.equal(shouldLoadLegacyGdiCarves(null, getLocation().legacyBuildingCarves), true);
});

test('legacyBuildingCarves: false or null switches the carves off', (t) => {
    configure(t, { legacyBuildingCarves: false });
    assert.equal(shouldLoadLegacyGdiCarves(BUILT_IN_CARVE_CITY, getLocation().legacyBuildingCarves), false);
    assert.equal(shouldLoadLegacyGdiCarves(BUILT_IN_CARVE_CITY, null), false);
});

test('legacyBuildingCarves: a non-boolean throws a TypeError naming the field', () => {
    for (const value of ['yes', 1, 0, {}]) {
        assert.throws(
            () => shouldLoadLegacyGdiCarves(BUILT_IN_CARVE_CITY, value),
            (error) => error instanceof TypeError && /worldProfile\.legacyBuildingCarves/.test(error.message),
            String(value),
        );
    }
});
