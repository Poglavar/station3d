// Planned buildings: the provider request around the session start, and the provider's outlines
// becoming one building proposal — drawn only at a known height.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
    createPlannedBuildingSwitch, nearestPlannedBuilding, plannedBuildingsProposal, plannedBuildingsUrl, plannedMeshFeatures, plannedModelUrl, plannedSceneOutline,
} from '../core/planned-buildings.js';
import { buildingPipelineForFeature, PIPELINE_MESH, PIPELINE_STATED } from '../core/building-pipeline.js';
import { isLivePlanTile, LIVE_PLAN_TILE_PREFIX, proposalBuildingFeaturesByTile } from '../core/proposal-building-features.js';

const provider = (plannedBuildings, apiBaseUrl = 'https://world.example/api/') => ({
    apiBaseUrl,
    worldProfile: { id: 'example', plannedBuildings },
});
const square = [[[16, 45.8], [16.001, 45.8], [16.001, 45.801], [16, 45.801], [16, 45.8]]];

test('the request covers ±radius around the start, below the provider base', () => {
    const url = new URL(plannedBuildingsUrl(provider({ endpoint: '/plans/future-buildings', radiusM: 1113.2 }), 45, 16));
    assert.equal(url.origin + url.pathname, 'https://world.example/api/plans/future-buildings');
    const [west, south, east, north] = url.searchParams.get('bbox').split(',').map(Number);
    assert.ok(Math.abs(south - 44.99) < 1e-6 && Math.abs(north - 45.01) < 1e-6, 'latitude ±0.01° for 1,113.2 m');
    assert.ok(Math.abs((east - west) / 2 - 0.01 / Math.cos(Math.PI / 4)) < 1e-6, 'longitude widened by 1/cos(lat)');
    const defaults = new URL(plannedBuildingsUrl(provider({ endpoint: 'plans' }), 45, 16)).searchParams.get('bbox').split(',').map(Number);
    assert.ok(Math.abs((defaults[3] - defaults[1]) / 2 * 111320 - 1500) < 1, 'default radius 1,500 m');
});

test('no request when the world offers no planned buildings or the start is unknown', () => {
    assert.equal(plannedBuildingsUrl(provider(undefined), 45, 16), null);
    assert.equal(plannedBuildingsUrl(provider({ endpoint: '' }), 45, 16), null);
    assert.equal(plannedBuildingsUrl(provider({ endpoint: 'plans' }, null), 45, 16), null);
    assert.equal(plannedBuildingsUrl(provider({ endpoint: 'plans' }), null, 16), null, 'a missing latitude is not 0');
    assert.equal(plannedBuildingsUrl(provider({ endpoint: 'plans' }), 45, Number.NaN), null);
    assert.equal(plannedBuildingsUrl(null, 45, 16), null);
});

test('outlines with a known height become one building proposal; unknown heights are left out', () => {
    const proposal = plannedBuildingsProposal({
        type: 'FeatureCollection',
        features: [
            { type: 'Feature', geometry: { type: 'Polygon', coordinates: square }, properties: { kind: 'estimated', storeys: 9, height_m: 33 } },
            { type: 'Feature', geometry: { type: 'MultiPolygon', coordinates: [square] }, properties: { height_m: 21 } },
            { type: 'Feature', geometry: { type: 'Polygon', coordinates: square }, properties: { kind: 'projection', height_m: null } },
            { type: 'Feature', geometry: { type: 'Polygon', coordinates: square }, properties: { height_m: 0 } },
            { type: 'Feature', geometry: { type: 'Point', coordinates: [16, 45.8] }, properties: { height_m: 10 } },
            { type: 'Feature', geometry: null, properties: { height_m: 10 } },
        ],
    });
    assert.equal(proposal.goal, 'buildings');
    assert.deepEqual(proposal.geometry.buildings.map(feature => feature.properties.height), [33, 21]);
    assert.equal(proposal.geometry.buildings[1].geometry.type, 'MultiPolygon');
    assert.equal(proposal.geometry.buildings[0].properties.storeys, 9);
    assert.equal(plannedBuildingsProposal({ features: [] }), null);
    assert.equal(plannedBuildingsProposal(null), null);
});

test('a model reference is carried as an absolute mesh URL; outlines keep masking and falling back', () => {
    const proposal = plannedBuildingsProposal({
        features: [
            { type: 'Feature', geometry: { type: 'Polygon', coordinates: square }, properties: { height_m: 23.4, model_url: 'buildings/towers/x/mesh' } },
            { type: 'Feature', geometry: { type: 'Polygon', coordinates: square }, properties: { height_m: 94.5, model_url: 'https://models.example/x.json' } },
            { type: 'Feature', geometry: { type: 'Polygon', coordinates: square }, properties: { height_m: 10, model_url: 42 } },
        ],
    }, { apiBaseUrl: 'https://world.example/api/' });
    assert.deepEqual(proposal.geometry.buildings.map(feature => feature.properties.meshUrl),
        ['https://world.example/api/buildings/towers/x/mesh', 'https://models.example/x.json', undefined]);
    assert.deepEqual(proposal.geometry.buildings.map(feature => feature.properties.height), [23.4, 94.5, 10]);
    assert.equal(plannedModelUrl('buildings/towers/x/mesh', null), null, 'a path with no base is no model');
    assert.equal(plannedModelUrl('  ', 'https://world.example/api'), null);
});

test('a ready-made model is carried only with both its id and its version', () => {
    const outline = properties => ({ type: 'Feature', geometry: { type: 'Polygon', coordinates: square }, properties: { height_m: 23.4, ...properties } });
    const proposal = plannedBuildingsProposal({ features: [
        outline({ model_id: 'x', model_version: 'abc-1' }), outline({ model_id: 'x' }), outline({ model_id: 7, model_version: 'abc-1' }),
    ] });
    assert.deepEqual(proposal.geometry.buildings.map(feature => feature.properties.model), [{ id: 'x', version: 'abc-1' }, undefined, undefined]);
});

test('a modelled mesh answer becomes namespaced proposal-building features with their stated material', () => {
    const triangle = [[[[16, 45.8, 120], [16.0001, 45.8, 120], [16, 45.8001, 125], [16, 45.8, 120]]]];
    const features = plannedMeshFeatures({
        landmark_id: 'heinzelova-70a',
        features: [
            { type: 'Feature', geometry: { type: 'MultiPolygon', coordinates: triangle },
                properties: { source: 'landmark', object_id: '17', z_min: 111.06, material: { kind: 'solid', color: 'eceee9' } } },
            { type: 'Feature', geometry: { type: 'MultiPolygon', coordinates: triangle },
                properties: { object_id: '20', z_min: 111.06, material: { kind: 'glass' } } },
            { type: 'Feature', geometry: { type: 'MultiPolygon', coordinates: triangle }, properties: { object_id: '18' } },
            { type: 'Feature', geometry: { type: 'Polygon', coordinates: square }, properties: { object_id: '19', material: {} } },
        ],
    }, 'https://world.example/api/buildings/towers/heinzelova-70a/mesh');
    assert.equal(features.length, 2, 'invalid parts are dropped');
    assert.ok(features.every(f => buildingPipelineForFeature(f.properties) === PIPELINE_STATED));
    assert.deepEqual(features[0].properties, {
        source: 'planned', object_id: 'heinzelova-70a:17', z_min: 111.06,
        material: { kind: 'solid', color: 'eceee9' }, __proposalBuilding: true,
    });
    assert.equal(plannedMeshFeatures({ features: [] }, 'u'), null);
    assert.equal(plannedMeshFeatures(null, 'u'), null);
});

test('a plain planned volume keeps its shape and enters the survey facade pipeline', () => {
    const geometry = { type: 'MultiPolygon', coordinates: [
        [[[16, 45, 100], [16.0002, 45, 100], [16.0002, 45, 120], [16, 45, 100]]],
    ] };
    for (const material of [undefined, { kind: 'solid' }, { kind: 'concrete' }]) {
        const [part] = plannedMeshFeatures({ features: [{ geometry, properties: {
            object_id: 14, z_min: 100, material,
        } }] }, 'volume');
        assert.equal(part.geometry, geometry);
        assert.equal(part.properties.z_min, 100);
        assert.equal(part.properties.__proposalBuilding, true);
        assert.equal(buildingPipelineForFeature(part.properties, 'overture'), PIPELINE_MESH);
    }
    for (const material of [{ kind: 'solid', texture: {} }, { kind: 'litGlass' }, { kind: 'stone', emissive: 'ffaa00' }]) {
        const [part] = plannedMeshFeatures({ features: [{ geometry, properties: { object_id: 14, z_min: 100, material } }] }, 'model');
        assert.equal(part.properties.material, material);
    }
});

test('outlines with a storey count retain it in a separate live comparison bucket', () => {
    const options = { anchorLat: 45.8, anchorLon: 16 };
    const buildings = [{ ring: square[0], heightM: 33, storeys: 9 }];
    const [[live, [feature]]] = proposalBuildingFeaturesByTile(buildings, { ...options, tilePrefix: LIVE_PLAN_TILE_PREFIX });
    const [regular] = proposalBuildingFeaturesByTile(buildings, options).keys();
    assert.equal(isLivePlanTile(live), true);
    assert.equal(isLivePlanTile(regular), false);
    assert.equal(feature.properties.storeys, 9);
});

test('live plans share a pending request, install once and toggle cached geometry in place', async () => {
    const calls = [], changes = [];
    const layer = createPlannedBuildingSwitch({
        load: pose => { calls.push(pose); return 'outlines'; },
        install: data => calls.push(data),
        display: value => calls.push(value),
        changed: state => changes.push([state.enabled, state.loading]),
    });
    const pose = { lat: 45, lon: 16 };
    assert.deepEqual(calls, []);
    layer.set(true, pose);
    layer.set(false);
    layer.set(true);
    await layer.ready;
    layer.set(false);
    layer.set(true);
    layer.set(true);
    assert.deepEqual(calls, [pose, 'outlines', true, false, true]);
    assert.deepEqual(changes, [[true, true], [false, false], [true, true], [true, false], [false, false], [true, false]]);
});

test('a disabled or disposed session ignores a late plan and disposal aborts the request', async () => {
    for (const close of [false, true]) {
        let signal, finish;
        const calls = [];
        const layer = createPlannedBuildingSwitch({
            load: (_, s) => { signal = s; return new Promise(resolve => { finish = resolve; }); },
            install: () => calls.push('install'), display: () => calls.push('display'),
            changed: status => calls.push(status.enabled),
        });
        layer.set(true);
        await Promise.resolve();
        if (close) layer.dispose();
        else layer.set(false);
        finish('data');
        await layer.ready;
        assert.equal(signal.aborted, close);
        assert.deepEqual(calls, close ? [true] : [true, false]);
    }
});

test('missing plans and network errors leave the switch off and allow retry', async () => {
    let count = 0, status;
    const layer = createPlannedBuildingSwitch({
        load() {
            if (++count === 1) throw Error('offline');
            return count === 2 ? null : 'data';
        },
        install() {}, display() {}, changed: state => { status = state; },
    });
    for (const expected of [false, false, true]) {
        layer.set(true);
        await layer.ready;
        assert.equal(status.enabled, expected);
        assert.equal(status.loading, false);
        assert.equal(!!status.error, !expected);
    }
});

test('mesh-backed outlines leave the solid extrusion unless picked out as the fallback, with stable ids', () => {
    const buildings = [
        { ring: square[0], heightM: 23.4, meshUrl: 'm' },
        { ring: square[0], heightM: 9 },
        { ring: square[0], heightM: 94.5, meshUrl: 'm' },
        { ring: square[0], heightM: 30, modelUrl: 'g.glb' },
    ];
    const ids = byTile => [...byTile.values()].flat().map(feature => feature.properties.object_id).sort();
    const options = { anchorLat: 45.8, anchorLon: 16 };
    assert.deepEqual(ids(proposalBuildingFeaturesByTile(buildings, options)), ['proposal-building:1']);
    assert.deepEqual(ids(proposalBuildingFeaturesByTile(buildings, { ...options, select: b => b.meshUrl === 'm' })),
        ['proposal-building:0', 'proposal-building:2']);
});

test('a planned building keeps its building id, and a walker at its outline or a balcony depth from it can enter it', () => {
    const proposal = plannedBuildingsProposal({ features: [
        { type: 'Feature', geometry: { type: 'Polygon', coordinates: square }, properties: { height_m: 40, building_id: 'b7' } },
        { type: 'Feature', geometry: { type: 'Polygon', coordinates: square }, properties: { height_m: 12 } },
    ] });
    assert.deepEqual(proposal.geometry.buildings.map(b => b.properties.buildingId ?? null), ['b7', null]);
    const toScene = (lon, lat) => ({ x: lon, z: lat });
    const tower = { buildingId: 'b7', ...plannedSceneOutline([[0, 0], [20, 0], [20, 20], [0, 20]], toScene) };
    const unnamed = { buildingId: null, ...plannedSceneOutline([[30, 0], [40, 0], [40, 10], [30, 10]], toScene) };
    assert.equal(nearestPlannedBuilding([tower, unnamed], 10, 10, 1.5), null, 'far inside, on a floor or the roof');
    assert.equal(nearestPlannedBuilding([tower, unnamed], 21, 10, 1.5).building, tower, 'on a balcony, at the facade');
    assert.equal(nearestPlannedBuilding([tower, unnamed], 22, 10, 1.5), null, 'beyond reach');
    assert.equal(nearestPlannedBuilding([tower, unnamed], 35, 5, 2.5), null, 'a building without an id cannot be entered');
});
