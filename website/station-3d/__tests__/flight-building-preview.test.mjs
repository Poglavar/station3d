import test from 'node:test';
import assert from 'node:assert/strict';
import { flightBuildingPreview } from '../core/flight-building-preview.js';
import { compileFarBuildingRenderPacket } from '../core/compilers/far-building-render-packet.js';

const ring = [[1, 2], [1.0001, 2], [1.0001, 2.0001], [1, 2.0001], [1, 2]];
const feature = (id, patch = {}) => ({ properties: {
    object_id: id, geometry_kind: 'mesh', z_min: 110, eave_height_m: 12,
    footprint: { type: 'MultiPolygon', coordinates: [[ring]] }, ...patch,
} });
const options = { unavailable: () => false, owns: () => true,
    absoluteY: value => value - 100, foundationY: () => 10 };

test('the visual pilot keeps one surveyed footprint per ID and preserves the far packet identity', () => {
    const building = feature('building-7');
    const rows = flightBuildingPreview([building, building], options);
    assert.equal(rows.length, 1);
    const [{ feature: { geometry, properties }, farHeight, baseY }] = rows;
    assert.equal(geometry, building.properties.footprint);
    assert.equal(baseY, 10);
    assert.equal(farHeight, 12);
    const packet = compileFarBuildingRenderPacket({
        requestKey: 'preview:0_0', compilerId: 'far-buildings', compilerVersion: '1.2.0',
        sourceRevision: 'pilot', generation: 1,
        tile: { matrix: 'station3d-local-metre-v1', x: 0, y: 0, z: 0, originLon: 1, originLat: 2, sizeM: 100 },
        inputs: { anchorLon: 1, anchorLat: 2, tileOriginX: 0, tileOriginZ: 0,
            features: [{ objectId: properties.object_id, entityId: properties.object_id,
                nearKey: '0_0', geometry, heightM: farHeight, baseY, color: 0xffffff }] },
    });
    const [range] = packet.primitives[0].entityRanges;
    assert.equal(range.metadata.objectId, 'building-7');
    assert.equal(range.metadata.nearKey, '0_0');
    assert.deepEqual([...new Set(packet.primitives[0].positions.filter((_, i) => i % 3 === 1))].sort(),
        [10, 22]);
});

test('never seal holes, invent ground or revive masked, demolished or authored structures', () => {
    for (const patch of [
        { object_id: null }, { eave_low_confidence: true }, { eave_height_m: 0 }, { z_min: null },
        { material: 'glass' }, { geometry_kind: 'footprint' }, { __proposalBuilding: true },
        { __proposalTrackDemolished: true }, { footprint: null },
        { footprint: { type: 'Polygon', coordinates: [ring, ring] } },
        { footprint: { type: 'MultiPolygon', coordinates: [[ring], [ring]] } },
        { footprint: { type: 'Polygon', coordinates: [ring.slice(1)] } },
        { footprint: { type: 'Polygon', coordinates: [[...ring, [1, NaN], ring[0]]] } },
    ]) assert.deepEqual(flightBuildingPreview([feature(2, patch)], options), [], JSON.stringify(patch));
    for (const gate of [{ unavailable: () => true }, { owns: () => false },
        { absoluteY: () => null }, { foundationY: () => null }, { foundationY: () => 4 },
        { foundationY: () => 20 }]) {
        assert.deepEqual(flightBuildingPreview([feature(2)], { ...options, ...gate }), []);
    }
});

test('scan, foundation sampling and upload are bounded even in dense blocks', () => {
    const features = Array.from({ length: 200 }, (_, id) => feature(id, { eave_height_m: id + 5 }));
    let samples = 0;
    const rows = flightBuildingPreview(features, { ...options, foundationY: () => { samples++; return 10; } });
    assert.equal(samples, 16);
    assert.equal(rows.length, 16);
    assert.equal(rows[0].feature.properties.object_id, 127);
});
