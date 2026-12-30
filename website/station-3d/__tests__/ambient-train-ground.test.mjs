// A line whose ground has not loaded has no height: its trains must wait for the ground
// instead of running at sea level.
import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';

globalThis.window ??= globalThis;
globalThis.addEventListener ??= () => {};
globalThis.removeEventListener ??= () => {};
globalThis.location ??= new URL('http://localhost/');
globalThis.matchMedia ??= () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
// The layer adds its trains to the page's scene, which here is an empty group.
registerHooks({
    load(url, context, nextLoad) {
        const loaded = nextLoad(url, context);
        return url.endsWith('/scene/setup.js')
            ? { ...loaded, source: String(loaded.source).replace('export let scene;', 'export let scene = new THREE.Group();') }
            : loaded;
    },
});
const { ambientTrainsLayer, getAmbientTrainServiceDebug, getAmbientTrainPathDebug } = await import('../world/ambient-trains.js');

const LAT = 45.8;
const LON = 16;
const lonAt = x => LON + x / (111320 * Math.cos(LAT * Math.PI / 180));

function session(groundAt) {
    const listeners = new Set();
    return {
        listeners,
        ctx: {
            anchorLat: LAT, anchorLon: LON, useBakedCity: true, isWalkMode: () => true,
            terrain: {
                evidenceSceneYAtLocal: groundAt,
                onChange(listener) { listeners.add(listener); return () => listeners.delete(listener); },
            },
            otherTracks: [{
                type: 'Feature',
                properties: { source: 'user-line', lineId: 1, trackIds: [1], trackId: 1, trackType: 'g1435', trackCount: 2, trackArrangement: 'side-by-side' },
                geometry: { type: 'LineString', coordinates: [0, 500, 1000, 1500].map(x => [lonAt(x), LAT, 0]) },
            }],
            ambientTrainServices: [],
        },
    };
}

test('trains wait for ground that has not loaded, and are there once it has', (context) => {
    let loadedTo = 600;
    const { ctx, listeners } = session(x => (x <= loadedTo ? 118 : null));
    context.after(() => ambientTrainsLayer.endSession());
    ambientTrainsLayer.beginSession(ctx);
    assert.deepEqual(getAmbientTrainPathDebug(), [], 'no line at sea level');
    assert.equal(listeners.size, 1);

    loadedTo = 2000;
    listeners.forEach(listener => listener());
    ambientTrainsLayer.onFrame(null, { x: 0, z: 0 });
    const [path] = getAmbientTrainPathDebug();
    assert.ok(path, 'the line is prepared when its ground arrives');
    assert.ok(path.railY.every(y => y > 117 && y < 121), path.railY.join());

    ambientTrainsLayer.endSession();
    assert.equal(listeners.size, 0, 'nothing listens after the session');
});

test('a line whose ground is there from the start is prepared at once', (context) => {
    const { ctx } = session(() => 118);
    context.after(() => ambientTrainsLayer.endSession());
    ambientTrainsLayer.beginSession(ctx);
    assert.equal(getAmbientTrainPathDebug().length, 1);
    assert.ok(Array.isArray(getAmbientTrainServiceDebug()));
});
