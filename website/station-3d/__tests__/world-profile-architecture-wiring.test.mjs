// Pins the two world-profile settings that let a product choose regional presentation directly
// (worldProfile.architecture and worldProfile.tramOverhead) while the location-id rules stay the fallback.
import test from 'node:test';
import assert from 'node:assert/strict';

import { configureWorldProvider } from '../core/api.js';
import { getLocation } from '../core/locations.js';
import {
    getLowRiseFacadeStyle,
    getPitchedRoofStyle,
    hasFlatRoof,
    newBuildWindowStyles,
    resolveArchitecture,
    resolveFacadeWindowStyle,
} from '../core/building-architectural-style.js';
import {
    ownedElectrificationSpans,
    resolveTramOverhead,
    stageCellGeometry,
} from '../core/electrification-cells.js';

const BASE_WINDOW = Object.freeze({ frame: '#ffffff', mullion: '#ffffff', glass: '#000000' });

// ─── worldProfile.architecture ─────────────────────────────────────────────

test('architecture not configured: the location-id rules decide', () => {
    // Matching ids keep their regional recipe and flat-roof threshold.
    assert.equal(getPitchedRoofStyle('split').profile, 'kanalica');
    assert.equal(getPitchedRoofStyle('sjeverna-dalmacija').profile, 'kanalica');
    assert.notEqual(getLowRiseFacadeStyle('split', 2), null);
    assert.notEqual(resolveFacadeWindowStyle('split', BASE_WINDOW, 0), BASE_WINDOW);
    assert.equal(hasFlatRoof('rijeka', 7), true);
    assert.equal(hasFlatRoof('rijeka', 6), false);
    // A non-matching id keeps the continental recipe and no height-based flat roofs.
    assert.equal(getPitchedRoofStyle('product-world').profile, 'flat-tile');
    assert.equal(getLowRiseFacadeStyle('product-world', 2), null);
    assert.equal(resolveFacadeWindowStyle('product-world', BASE_WINDOW, 0), BASE_WINDOW);
    assert.equal(hasFlatRoof('product-world', 30), false);
    assert.deepEqual(resolveArchitecture('product-world', undefined), {
        dalmatian: false,
        flatRoofMinFloors: null,
    });
    assert.notEqual(newBuildWindowStyles('split'), newBuildWindowStyles('product-world'));
});

test('architecture configured: the stated style and threshold win over any id', () => {
    const dalmatian = { style: 'dalmatian' };
    assert.equal(getPitchedRoofStyle('product-world', dalmatian).profile, 'kanalica');
    assert.notEqual(getLowRiseFacadeStyle('product-world', 2, dalmatian), null);
    assert.equal(newBuildWindowStyles('product-world', dalmatian), newBuildWindowStyles('split'));
    const tinted = resolveFacadeWindowStyle('product-world', BASE_WINDOW, 0, dalmatian);
    assert.notEqual(tinted.frame, BASE_WINDOW.frame);
    assert.equal(tinted.frame, tinted.mullion);

    const continental = { style: 'continental' };
    assert.equal(getPitchedRoofStyle('split', continental).profile, 'flat-tile');
    assert.equal(getLowRiseFacadeStyle('split', 2, continental), null);
    assert.equal(resolveFacadeWindowStyle('split', BASE_WINDOW, 0, continental), BASE_WINDOW);

    // A threshold applies anywhere; null switches the height rule off even for its built-in id.
    assert.equal(hasFlatRoof('product-world', 4, { flatRoofMinFloors: 5 }), false);
    assert.equal(hasFlatRoof('product-world', 5, { flatRoofMinFloors: 5 }), true);
    assert.equal(hasFlatRoof('rijeka', 30, { flatRoofMinFloors: null }), false);
    // Unknown floors never read as a tower, whatever the threshold.
    assert.equal(hasFlatRoof('product-world', undefined, { flatRoofMinFloors: 1 }), false);
});

test('architecture configured in part: each part left out keeps its own id rule', () => {
    // Style stated, threshold left to the id.
    assert.equal(hasFlatRoof('rijeka', 7, { style: 'dalmatian' }), true);
    assert.equal(getPitchedRoofStyle('rijeka', { style: 'dalmatian' }).profile, 'kanalica');
    // Threshold stated, style left to the id.
    assert.equal(getPitchedRoofStyle('split', { flatRoofMinFloors: 9 }).profile, 'kanalica');
    assert.equal(getPitchedRoofStyle('rijeka', { flatRoofMinFloors: 9 }).profile, 'flat-tile');
    assert.equal(hasFlatRoof('rijeka', 8, { flatRoofMinFloors: 9 }), false);
});

test('architecture malformed: throws a TypeError naming the setting', () => {
    const named = /worldProfile\.architecture/;
    assert.throws(() => getPitchedRoofStyle('split', { style: 'gothic' }), { name: 'TypeError', message: named });
    assert.throws(() => getPitchedRoofStyle('split', { style: 'Dalmatian' }), { name: 'TypeError', message: named });
    for (const flatRoofMinFloors of [0, -3, 6.5, '7', Number.NaN, Infinity]) {
        assert.throws(
            () => hasFlatRoof('rijeka', 10, { flatRoofMinFloors }),
            { name: 'TypeError', message: named },
            `flatRoofMinFloors ${String(flatRoofMinFloors)} must be rejected`,
        );
    }
    assert.throws(() => resolveArchitecture('split', null), { name: 'TypeError', message: named });
    assert.throws(() => resolveArchitecture('split', 'dalmatian'), { name: 'TypeError', message: named });
});

test('a configured world profile carries both settings through to the active location', (t) => {
    t.after(() => configureWorldProvider());
    configureWorldProvider({
        id: 'product',
        apiBaseUrl: '/world-api',
        worldProfile: {
            id: 'product-world',
            architecture: { style: 'dalmatian', flatRoofMinFloors: 8 },
            tramOverhead: 'street-spans',
        },
    });
    const location = getLocation();
    assert.equal(getPitchedRoofStyle(location.id, location.architecture).profile, 'kanalica');
    assert.equal(hasFlatRoof(location.id, 8, location.architecture), true);
    assert.equal(resolveTramOverhead(location.tramOverhead, location.id), 'street-spans');
});

// ─── worldProfile.tramOverhead ─────────────────────────────────────────────

// One straight 240 m single-track tram line along +X, entirely inside one
// 600 m cell, running down the middle of a 6 m road (|z - 10| < 3).
const TRACK_Z = 10;
function tramSegment() {
    return {
        properties: { osmId: 'synthetic-tram' },
        len: 240,
        uStart: 0,
        x1: 10,
        x2: 250,
        z1: TRACK_Z,
        z2: TRACK_Z,
        yStart: 0,
        yEnd: 0,
        startJoinX: 0,
        endJoinX: 0,
        startJoinZ: 1,
        endJoinZ: 1,
        angle: 0,
        startTrackCenterOffsetsM: [0],
    };
}
const overheadTram = {
    trackModeFor: () => 'tram',
    resolveAtDistance: () => ({ status: 'overhead' }),
};
const roadbedAt = (_x, z) => Math.abs(z - TRACK_Z) < 3;

function supportsFor(options) {
    const cells = ownedElectrificationSpans([tramSegment()], overheadTram, options);
    assert.equal(cells.size, 1, 'the synthetic line sits in one cell');
    const [spans] = cells.values();
    assert.equal(spans.length, 6, 'six 40 m bays');
    const { supports, linePositions } = stageCellGeometry(spans, { roadbedAt });
    return { supports, linePositions, spans };
}

function supportStations(supports) {
    return supports.map(support => Math.round(support.x)).sort((a, b) => a - b);
}

// Street spans: a pole every third bay, set off the road; poles: one beside every bay.
const STREET_SPAN_STATIONS = [10, 130];
const POLE_STATIONS = [10, 50, 90, 130, 170, 210];

test('tram overhead not configured: the location-id rule decides', () => {
    const matching = supportsFor({ locationId: 'zagreb' });
    assert.deepEqual(supportStations(matching.supports), STREET_SPAN_STATIONS);
    assert.ok(matching.supports.every(support => support.profile === 'tram-side-l'));
    assert.ok(matching.supports.every(support => Math.abs(support.mastPoints[0].z - TRACK_Z) >= 3));

    const other = supportsFor({ locationId: 'split' });
    assert.deepEqual(supportStations(other.supports), POLE_STATIONS);
    assert.ok(other.supports.every(support => support.profile === undefined));

    // The contact wire is continuous either way: only the masts differ.
    assert.equal(matching.linePositions.length, other.linePositions.length);
    assert.equal(resolveTramOverhead(undefined, 'zagreb'), 'street-spans');
    assert.equal(resolveTramOverhead(undefined, 'ZAGREB'), 'street-spans');
    assert.equal(resolveTramOverhead(undefined, 'product-world'), 'poles');
});

test('tram overhead configured: the stated mode wins over any id', () => {
    const streetSpans = supportsFor({ locationId: 'product-world', tramOverhead: 'street-spans' });
    assert.deepEqual(supportStations(streetSpans.supports), STREET_SPAN_STATIONS);
    assert.ok(streetSpans.spans.every(span => span.tramOverhead === 'street-spans'));

    const poles = supportsFor({ locationId: 'zagreb', tramOverhead: 'poles' });
    assert.deepEqual(supportStations(poles.supports), POLE_STATIONS);
    assert.ok(poles.spans.every(span => span.tramOverhead === 'poles'));
});

test('tram overhead malformed: throws a TypeError naming the setting', () => {
    const named = { name: 'TypeError', message: /worldProfile\.tramOverhead/ };
    for (const tramOverhead of ['facades', 'Poles', null, true, 3]) {
        assert.throws(() => resolveTramOverhead(tramOverhead, 'zagreb'), named);
        // The span owner validates before it owns a single span.
        assert.throws(
            () => ownedElectrificationSpans([tramSegment()], overheadTram, { locationId: 'zagreb', tramOverhead }),
            named,
        );
    }
});
