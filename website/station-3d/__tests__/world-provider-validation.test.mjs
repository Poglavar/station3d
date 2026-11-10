// The provider configuration refuses half-specified bounds and base URLs that name another origin implicitly.
import test from 'node:test';
import assert from 'node:assert/strict';

import { createWorldProviderConfiguration } from '../core/api.js';

const configure = options => createWorldProviderConfiguration(options);

test('complete bounds are accepted, as numbers or as numeric strings', () => {
    assert.deepEqual(
        configure({ bounds: { west: 13.4, south: 42.3, east: 19.5, north: 46.6 } }).bounds,
        { west: 13.4, south: 42.3, east: 19.5, north: 46.6 },
    );
    assert.deepEqual(
        configure({ bounds: { west: '-10', south: '-5.5', east: '10', north: '5.5' } }).bounds,
        { west: -10, south: -5.5, east: 10, north: 5.5 },
    );
    assert.equal(configure({ bounds: null }).bounds, null);
});

test('a bounds box with a missing side is refused, not completed with zero', () => {
    for (const bounds of [
        { west: null, south: -5, east: 16, north: 46 },
        { west: -10, south: '', east: 16, north: 46 },
        { west: -10, south: -5, east: 16 },
        { west: -10, south: -5, east: [], north: 46 },
        { west: -10, south: -5, east: true, north: 46 },
        { west: -10, south: -5, east: 'east', north: 46 },
    ]) {
        assert.throws(() => configure({ bounds }), /bounds are invalid/, JSON.stringify(bounds));
    }
});

test('inverted or out-of-range bounds are refused', () => {
    assert.throws(() => configure({ bounds: { west: 10, south: 0, east: 5, north: 1 } }), /bounds are invalid/);
    assert.throws(() => configure({ bounds: { west: -200, south: 0, east: 5, north: 1 } }), /bounds are invalid/);
});

test('the base URL is root-relative or spelled out as HTTP(S)', () => {
    assert.equal(configure({ apiBaseUrl: '/world-api/' }).apiBaseUrl, '/world-api');
    assert.equal(configure({ apiBaseUrl: 'https://world.example/api' }).apiBaseUrl, 'https://world.example/api');
    assert.throws(() => configure({ apiBaseUrl: '//other.example/api' }), /root-relative or HTTP\(S\)/,
        'a protocol-relative URL names another origin');
    assert.throws(() => configure({ apiBaseUrl: 'ftp://world.example/api' }), /root-relative or HTTP\(S\)/);
    assert.throws(() => configure({ apiBaseUrl: 'world-api' }), /root-relative or HTTP\(S\)/);
});
