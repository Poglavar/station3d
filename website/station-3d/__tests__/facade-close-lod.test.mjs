import test from 'node:test';
import assert from 'node:assert/strict';
import { ShaderLib } from 'three';
import { facadeRectPainter, prepareFacadeOverlay, sampleCloseFacade, trimNearbyFacadeFringe } from '../world/facade-sampling.js';

import {
    CLOSE_FACADE_MAX_OWNERS,
    closeFacadeTextureScale,
    createCloseFacadeRecordIndex,
    distanceSqToFacadeBounds,
    selectCloseFacadeRecords,
} from '../core/facade-close-lod.js';

test('close facade detail preserves only the inspectable nearest ring', () => {
    assert.equal(CLOSE_FACADE_MAX_OWNERS, 8);
    const records = new Map(Array.from({ length: 12 }, (_unused, index) => [
        `facade-${index}`,
        { bounds: { minX: index + 1, maxX: index + 1.5, minZ: 0, maxZ: 1 } },
    ]));
    assert.deepEqual(
        selectCloseFacadeRecords(records, new Set(), 0, 0).map(({ key }) => key),
        Array.from({ length: 8 }, (_unused, index) => `facade-${index}`),
    );
});

test('close facade distance is measured to the facade bounds, not its centre', () => {
    const bounds = { minX: 10, maxX: 30, minZ: -2, maxZ: 2 };
    assert.equal(distanceSqToFacadeBounds(bounds, 15, 0), 0);
    assert.equal(distanceSqToFacadeBounds(bounds, 4, 0), 36);
    assert.equal(distanceSqToFacadeBounds(bounds, 4, 6), 52);
});

test('explicit zero removes even active close owners instead of restoring the default eight', () => {
    const records = new Map([['near', { bounds: { minX: 0, maxX: 1, minZ: 0, maxZ: 1 } }]]);
    assert.deepEqual(selectCloseFacadeRecords(records, new Set(['near']), 0, 0, { maxOwners: 0 }), []);
    const index = createCloseFacadeRecordIndex();
    index.set('near', records.get('near'));
    assert.deepEqual(index.select(new Set(['near']), 0, 0, { maxOwners: 0 }), []);
    assert.equal(index.select(new Set(), 0, 0, { maxOwners: null }).length, 1,
        'a missing budget is not a deliberate zero');
});

test('close facade selection uses hysteresis and caps the nearest owners', () => {
    const records = new Map([
        ['nearest', { bounds: { minX: 5, maxX: 6, minZ: 0, maxZ: 1 } }],
        ['enter', { bounds: { minX: 27, maxX: 28, minZ: 0, maxZ: 1 } }],
        ['hysteresis', { bounds: { minX: 35, maxX: 36, minZ: 0, maxZ: 1 } }],
        ['outside', { bounds: { minX: 41, maxX: 42, minZ: 0, maxZ: 1 } }],
    ]);
    const active = new Set(['hysteresis', 'outside']);
    assert.deepEqual(
        selectCloseFacadeRecords(records, active, 0, 0, { maxOwners: 3 })
            .map(({ key }) => key),
        ['nearest', 'enter', 'hysteresis'],
    );
    assert.deepEqual(
        selectCloseFacadeRecords(records, active, 0, 0, { maxOwners: 2 })
            .map(({ key }) => key),
        ['nearest', 'enter'],
    );
});

test('a broad glass front keeps a detail slot across a plaza without increasing the owner cap', () => {
    const index = createCloseFacadeRecordIndex({ cellM: 20 });
    const bounds = { minX: -66, maxX: 66, minZ: 57, maxZ: 58 };
    const front = (bays, glassTower) => ({ bounds, segments: [{ bays, floors: 10, glassTower }] });
    index.set('glass', front(29, true));
    index.set('oversize', front(90, true));
    index.set('plaster', front(29, false));
    index.set('narrow', front(8, true));
    const keys = (z, active = [], maxOwners = 8) =>
        index.select(new Set(active), 0, z, { maxOwners }).map(({ key }) => key);
    assert.deepEqual(keys(0), ['glass']);
    assert.deepEqual(keys(-12), []);
    assert.deepEqual(keys(-12, ['glass']), ['glass']);
    assert.deepEqual(keys(-25, ['glass']), []);
    for (let i = 1; i <= 10; i++) {
        index.set('near' + i, { bounds: { minX: i, maxX: i + 1, minZ: -1, maxZ: 0 } });
    }
    assert.equal(keys(0).length, 8);
    assert.deepEqual(keys(0, [], 3), ['near1', 'near2', 'glass']);
    assert.deepEqual(keys(0, ['glass'], 0), []);
});

test('streamed facade selection queries only the local immutable-record neighborhood', () => {
    const index = createCloseFacadeRecordIndex({ cellM: 20 });
    let farBoundsReads = 0;
    for (let item = 0; item < 1000; item++) {
        const record = {};
        Object.defineProperty(record, 'bounds', {
            enumerable: true,
            get() {
                farBoundsReads += 1;
                const x = 1000 + item * 2;
                return { minX: x, maxX: x + 1, minZ: 1000, maxZ: 1001 };
            },
        });
        index.set(`far-${item}`, record);
    }
    index.set('near', { bounds: { minX: 4, maxX: 5, minZ: 0, maxZ: 1 } });
    index.set('active-exit', { bounds: { minX: 34, maxX: 35, minZ: 0, maxZ: 1 } });
    farBoundsReads = 0;

    assert.deepEqual(
        index.select(new Set(['active-exit']), 0, 0).map(({ key }) => key),
        ['near', 'active-exit'],
    );
    assert.equal(farBoundsReads, 0, 'far records are not revisited by a local query');
    assert.ok(index.stats().candidates < index.stats().records);

    index.delete('near');
    assert.deepEqual(
        index.select(new Set(['active-exit']), 0, 0).map(({ key }) => key),
        ['active-exit'],
    );
    index.clear();
    assert.deepEqual(index.select(new Set(), 0, 0), []);
});

test('close facade texture scaling is bounded to a frame-sized canvas', () => {
    assert.ok(Math.abs(closeFacadeTextureScale(416, 392)
        - Math.sqrt(256_000 / (416 * 392))) < 1e-12);
    assert.equal(closeFacadeTextureScale(3000, 1000), 1);
    assert.equal(closeFacadeTextureScale(100, 100), 2);
    assert.equal(closeFacadeTextureScale(416, 3032), 1);
    assert.equal(closeFacadeTextureScale(0, 392), 1);
});

test('a large window wall can improve on the atlas within the same upload budget', () => {
    const scale = closeFacadeTextureScale(624, 620, { allowDownscale: true });
    assert.ok(scale > 0.5 && scale < 1);
    assert.ok(Math.floor(624 * scale) * Math.floor(620 * scale) <= 256_000);
    assert.ok(Math.floor(624 * scale) > 192);
});

test('adjacent frame, glass and lighting rectangles meet on a texel boundary at fractional scales', () => {
    const calls = [];
    const ctx = { fillRect(...rect) { calls.push(rect); } };
    const paint = facadeRectPainter(ctx, 1.33, 1.34);
    paint(6.7, 7.8, 2, 32.5);
    paint(8.7, 7.8, 17.3, 32.5);
    const [frame, glass] = calls;
    for (const [x, y, w, h] of calls) {
        for (const edge of [x * 1.33, (x + w) * 1.33, y * 1.34, (y + h) * 1.34]) {
            assert.ok(Math.abs(edge - Math.round(edge)) < 1e-8);
        }
    }
    assert.ok(Math.abs(frame[0] + frame[2] - glass[0]) < 1e-8);
    facadeRectPainter(ctx, 1, 1)(6.7, 7.8, 2, 32.5);
    assert.deepEqual(calls.at(-1), [6.7, 7.8, 2, 32.5], 'ordinary atlas painting is unchanged');
    facadeRectPainter(ctx, 2, 2, true)(6.7, 7.8, 2, 32.5);
    assert.deepEqual(calls.at(-1), [6.5, 7.5, 2.5, 33], 'outer frame covers the base night texture');
});

test('only the base punched overlay keeps native sample depth on a precise reversed buffer', () => {
    const shader = () => ({ ...ShaderLib.standard, reversedDepthBuffer: true });
    const base = shader();
    trimNearbyFacadeFringe(base);
    assert.match(base.vertexShader, /if \(isPerspectiveMatrix\(projectionMatrix\)\) \{\s*gl_Position\.z \+= projectionMatrix\[3\]\.z \* 0\.00001;/);
    assert.doesNotMatch(base.fragmentShader, /gl_FragDepth/);
    assert.match(base.fragmentShader, /facadeCoverage/);
    assert.match(base.fragmentShader, /occupancy = uRooms.x/);
    for (const [glass, close] of [[false, true], [true, false], [true, true]]) {
        const detailed = shader();
        prepareFacadeOverlay(detailed, glass, close);
        assert.doesNotMatch(detailed.vertexShader, /gl_Position.z \+=/);
        assert.match(detailed.fragmentShader, /gl_FragDepth \+=/);
    }
    // At inspection distance the high-resolution layer's 2 mm advantage
    // survives quantization. The base bias resolves even at grazing edges.
    const near = 0.5, far = 2000, d = near * far / (far - near);
    for (const w of [0.51, 1, 10, 30, 100, 750]) {
        const wall = d / w - near / (far - near);
        const punched = wall + d * 0.00001 / w;
        assert.ok(Math.fround(punched) > Math.fround(wall));
        if (w <= 30) assert.ok(Math.fround(punched) < Math.fround(d / (w - 0.002) - near / (far - near)));
    }
});

test('the installed standard shader samples aligned close colour and night masks while retaining alpha tests', () => {
    const glass = { ...ShaderLib.standard };
    prepareFacadeOverlay(glass, true);
    assert.match(glass.fragmentShader, /textureGrad\(map, facadeUv/);
    assert.match(glass.fragmentShader, /textureGrad\(emissiveMap, facadeUv/);
    assert.match(glass.fragmentShader, /occupancy = uRooms.y/);
    const close = { ...ShaderLib.standard };
    sampleCloseFacade(close);
    assert.match(close.fragmentShader, /textureGrad\(map, facadeUv, facadeDx, facadeDy\)/);
    assert.match(close.fragmentShader, /textureGrad\(emissiveMap, facadeUv, facadeDx, facadeDy\)/);
    assert.match(close.fragmentShader, /#include <alphatest_fragment>/);
    const base = { ...ShaderLib.standard };
    trimNearbyFacadeFringe(base);
    for (const [shader, extra] of [[base, '0.0'], [close, '0.002']]) {
        assert.equal(shader.vertexShader, ShaderLib.standard.vertexShader);
        assert.match(shader.fragmentShader, /#include <logdepthbuf_fragment>\s+#ifdef USE_LOGARITHMIC_DEPTH_BUFFER/);
        assert.ok(shader.fragmentShader.includes('min(fwidth(vFragDepth), 0.04)'));
        assert.ok(shader.fragmentShader.includes(`max(slopeM, 0.002) + ${extra};`));
        assert.match(shader.fragmentShader, /gl_FragDepth -=/);
    }
    assert.match(base.fragmentShader, /facadeNear/);
    assert.match(base.fragmentShader, /#include <map_fragment>/);
    assert.match(base.fragmentShader, /#include <alphatest_fragment>/);
});
