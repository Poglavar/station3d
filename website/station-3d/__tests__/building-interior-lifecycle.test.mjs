// Run the entry and teardown paths with a controllable provider. A fetch can
// finish after cancellation, even when the response body was already received.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import * as requests from '../core/building-interior-request.js';
import { geoToLocal, localToGeo } from '../core/math.js';

const read = path => readFileSync(new URL(path, import.meta.url), 'utf8');
const world = read('../world/building-interiors.js');
const mode = read('../modes/cab.js');
const answer = { status: 'full', storeys: { levels: [{ key: 0, elevationM: 0, heightM: 3, planKey: 'ground' }] },
    published: [{ key: 'ground', widthM: 5, depthM: 5, registration: { corners: [[0, 0], [1, 0], [1, 1], [0, 1]] },
        outline: [[0, 0], [5, 0], [5, 5], [0, 5]], parts3d: [{ kind: 'wall' }] }] };

function harness(fetch) {
    const disposed = [], draws = [], timers = new Set();
    const c = vm.createContext({
        ...requests, geoToLocal, localToGeo, performance, AbortController, AbortSignal, fetch,
        setTimeout(callback) { timers.add(callback); return callback; },
        clearTimeout: callback => timers.delete(callback),
        getWorldProvider: () => ({ apiBaseUrl: '/api', worldProfile: {
            buildingInteriors: { endpoint: 'object/{objectId}', buildingEndpoint: 'plans/{buildingId}' },
        } }),
        getBuildingShellSource: () => ({}), planBuildingShell: () => ({ levels: [0] }),
        terrainEvidenceSceneYAt: () => 0, buildingExteriorBaseY: () => 0,
        PLANS_WAIT_MS: 10000, OPENING_DOOR_TOAST_MS: 20000,
        state: {}, showCabToast() {}, hideCabToast() {}, t: s => s, log() {},
        draw(key) {
            draws.push(key);
            return { objectId: key, spawn: { x: 0, y: 0, z: 0, yaw: 0 }, dispose: () => disposed.push(key) };
        },
    });
    const enter = world.slice(world.indexOf('async function loadPlans('), world.indexOf('function enterByPlans('));
    const leave = world.slice(world.indexOf('export function leaveBuilding('));
    vm.runInContext(`
        let active = null;
        function enterByPlans({ key }) { return active = draw(key); }
        function enterAsShell(key) { return active = draw('shell-' + key); }
        ${enter.replace(/^export /gm, '')}
        ${leave.replace(/^export /gm, '')}
        const api = { enterBuilding, enterPlannedBuilding, leaveBuilding };
    `, c);
    const cab = mode.slice(mode.indexOf('async function enterBuildingInterior('), mode.indexOf("// A building lift's button"));
    vm.runInContext(cab.replace("import('../world/building-interiors.js')", 'Promise.resolve(api)'), c);
    return {
        c, disposed, draws, timers,
        open() { return c.state.cabState = { anchorLon: 0, anchorLat: 0, walkMode: { lon: 0, lat: 0, y: 0 } }; },
        active: () => vm.runInContext('active', c),
    };
}

const planned = id => ({ planned: { buildingId: id, exterior: { tileKey: id } } });
const surveyed = { objectId: 'A', doorX: 0, doorZ: 0 };
const response = data => ({ ok: true, json: async () => data });
const tick = () => new Promise(resolve => setImmediate(resolve));

for (const [kind, target] of [['surveyed', surveyed], ['planned', planned('A')]]) {
    test(`late ${kind} plans cannot replace or dispose a later session's interior`, async () => {
        const late = Promise.withResolvers();
        let signal;
        const h = harness((url, options) => {
            if (url.endsWith('/B')) return response(answer);
            signal = options.signal;
            return late.promise;
        });
        const a = h.open();
        const waiting = h.c.enterBuildingInterior(a, target);
        await tick();
        h.c.leaveBuildingInterior(a);
        assert.equal(signal.aborted, true);
        const b = h.open();
        await h.c.enterBuildingInterior(b, planned('B'));
        late.resolve(response(answer));
        await waiting;
        assert.deepEqual(h.draws, ['B']);
        assert.deepEqual(h.disposed, []);
        assert.equal(h.active(), b.buildingInterior);
        h.c.leaveBuildingInterior(b);
        assert.deepEqual(h.disposed, ['B']);
    });
}

test('closing a walk cancels the provider retry timer without entering an empty shell', async () => {
    let calls = 0;
    const h = harness(() => { calls++; return response({ status: 'pending', retry_after_s: 2 }); });
    const cab = h.open();
    const waiting = h.c.enterBuildingInterior(cab, surveyed);
    await tick();
    assert.equal(h.timers.size, 1);
    h.c.leaveBuildingInterior(cab);
    await waiting;
    assert.equal(h.timers.size, 0);
    assert.equal(calls, 1);
    assert.deepEqual(h.draws, []);
});
