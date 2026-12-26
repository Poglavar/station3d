// A road-tile request made with ?format=bin is answered in RTL1 or, by a provider without it, in GeoJSON.
import test from 'node:test';
import assert from 'node:assert/strict';

import {
    ROAD_TILE_MAGIC,
    ROAD_TILE_VERSION,
    decodeRoadTile,
    decodeRoadTileResponse,
} from '../core/road-tile-binary.js';

const bytes = text => new TextEncoder().encode(text).buffer;

// An RTL1 tile with no features: the 28-byte header and nothing after it.
function emptyBinaryTile() {
    const buffer = new ArrayBuffer(28);
    const view = new DataView(buffer);
    view.setUint32(0, ROAD_TILE_MAGIC, true);
    view.setUint32(4, ROAD_TILE_VERSION, true);
    return buffer;
}

test('a binary tile is decoded as before', () => {
    assert.deepEqual(decodeRoadTileResponse(emptyBinaryTile()), { type: 'FeatureCollection', features: [] });
    assert.deepEqual(decodeRoadTileResponse(emptyBinaryTile()), decodeRoadTile(emptyBinaryTile()));
});

test('a provider without the binary format may answer with GeoJSON', () => {
    const collection = {
        type: 'FeatureCollection',
        features: [{
            type: 'Feature',
            properties: { osm_id: 7, highway_type: 'residential' },
            geometry: { type: 'Polygon', coordinates: [[[2.35, 48.85], [2.351, 48.85], [2.351, 48.851], [2.35, 48.85]]] },
        }],
    };
    assert.deepEqual(decodeRoadTileResponse(bytes(JSON.stringify(collection))), collection);
    assert.deepEqual(
        decodeRoadTileResponse(bytes('{"type":"FeatureCollection","features":[]}')).features,
        [],
    );
});

test('bytes that are neither format still fail, so garbage is never drawn', () => {
    assert.throws(() => decodeRoadTileResponse(bytes('<!doctype html><html><body>Not found</body></html>')),
        /not a road tile buffer/);
    assert.throws(() => decodeRoadTileResponse(new Uint8Array([1, 2, 3]).buffer),
        /too small to hold a header/);
    assert.throws(() => decodeRoadTileResponse(bytes('{"error":"bbox too large for this service"}')),
        /neither an RTL1 buffer nor a GeoJSON FeatureCollection/);
    assert.throws(() => decodeRoadTileResponse(bytes('"just a string, long enough to pass the header size"')),
        /neither an RTL1 buffer nor a GeoJSON FeatureCollection/);
});

test('a binary tile of an unsupported version is still refused', () => {
    const buffer = emptyBinaryTile();
    new DataView(buffer).setUint32(4, 99, true);
    assert.throws(() => decodeRoadTileResponse(buffer), /version 99 is not supported/);
});
