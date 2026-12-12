import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { createAggregateGate } from '../core/aggregate-gate.js';

// Exercise the real layer adapters with a manually advanced frame queue.
const near = readFileSync(new URL('../world/buildings.js', import.meta.url), 'utf8');
const far = readFileSync(new URL('../world/buildings-far.js', import.meta.url), 'utf8');
function declaration(source, name) {
    const start = source.indexOf(name);
    assert.ok(start >= 0, name);
    return source.slice(start, source.indexOf('\n}', start) + 2);
}

function fixture() {
    const repeat = Symbol('repeat');
    const builds = [], jobs = [], indexed = [], previews = [];
    const source = {
        subscribe(callbacks) { Object.assign(this, callbacks); },
        ensureAround() {},
    };
    const context = {
        anchorLat: 0, anchorLon: 0, DEG_TO_RAD: 1, EARTH_RADIUS_M: 1,
        BUILDING_SOURCE: 'mesh', PIPELINE_MESH: 'mesh', FACADE_WINDOWS: true,
        buildingPipelineForFeature: () => 'mesh', belongsInBuildingLayer: () => true,
        isBlockedBuildingObjectId: () => false, isFeatureMaskedByProposalBuildings: () => false,
        applyProposalCarve: a => a, dedupeTwinFeatures: a => a,
        localizeGdiFace: value => value,
        describeVerticalWallFace: () => ({ uMin: 0, uMax: 1, vMin: 0 }),
        buildLogicalFacadeSurfaces: () => [],
        buildSharedWallIndex: walls => { indexed.push(walls); return walls.length; },
        buildStreetFacingIndex: data => data, buildFacadeExposureIndex: data => data.length,
        FRAME_CHUNK_REPEAT_ITEM: repeat, DETAILED_BUILDING_STREAM_OPTIONS: {},
        startupTrace: { enabled: false }, architecturalPresentationKey: () => 'style',
        streamedBuildingTiles: new Map(), removeTile() {}, proposalsReady: () => Promise.resolve(),
        offerBuildingPreview: (key, rows) => previews.push([key, rows]),
        streetFacingFetchController: new AbortController(), createTileFacadeReads: f => f,
        fetchTileStreetFacing: () => ['street'], enqueueTileFeatures: (...args) => builds.push(args[5]),
        buildQueue: {
            enqueue(items, step, options) {
                const { promise, resolve } = Promise.withResolvers();
                const job = {
                    promise,
                    cancel() { options.onCancel(); resolve({ cancelled: true }); },
                    advance() {
                        if (step() === repeat) return options.describeItem();
                        resolve({ cancelled: false });
                        return null;
                    },
                };
                jobs.push(job);
                return job;
            },
            cancel(job) { job?.cancel(); },
        },
    };
    vm.runInNewContext([
        'function finishBuildingPreparation(', 'function* prepareBuildingContextTemplate(',
        'function* collectFacadeBoundaryFaces(', 'function* prepareBuildingInput(',
        'async function prepareStreamedBuildingTile(', 'function attachBuildingsTileSource(',
    ].map(name => declaration(near, name)).join('\n'), context);
    context.attachBuildingsTileSource({}, { getSource: () => source });
    return { source, builds, jobs, indexed, context, previews };
}

test('one large mesh yields inside its face list and preserves the synchronous template', async () => {
    const { source, builds, jobs, indexed, context } = fixture();
    const features = [
        { properties: { __proposalTrackDemolished: true } },
        { geometry: { type: 'MultiPolygon', coordinates: Array(270).fill([]) } },
        { properties: { object_id: 3 }, geometry: { type: 'MultiPolygon', coordinates: [[]] } },
    ];
    const delivered = source.onFetch(features, '0_0');
    await new Promise(resolve => setImmediate(resolve));
    const stages = [];
    for (let stage; (stage = jobs[0].advance());) {
        assert.equal(builds.length, 0);
        stages.push(stage);
    }
    await delivered;
    assert.deepEqual(stages, ['tile-filter', 'facade-faces', 'facade-faces',
        'facade-boundaries', 'shared-walls', 'street-facing']);
    const { safeFeatures, contextTemplate } = builds[0].preparedBuildingInput;
    assert.deepEqual(safeFeatures, features);
    assert.equal(contextTemplate.facadeObjectKeys.get(features[1]), 'anonymous-building:0');
    assert.equal(contextTemplate.sharedWallIndex, 271);
    assert.equal(contextTemplate.facadeExposureIndex, 271);
    assert.deepEqual(contextTemplate.streetFacingIndex, ['street']);
    context.finishBuildingPreparation(context.prepareBuildingInput(features, '0_0', ['street']));
    assert.deepEqual(indexed[0], indexed[1]);
});

test('eviction during dependency wait or preparation cannot publish into a later visit', async () => {
    const { source, jobs, builds, indexed, previews } = fixture();
    const first = source.onFetch([], '0_0');
    source.onEvict('0_0');
    await first;
    assert.equal(jobs.length, 0);
    const second = source.onFetch([], '0_0');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(jobs[0].advance(), 'tile-filter');
    source.onEvict('0_0');
    const third = source.onFetch([{ id: 'current' }], '0_0');
    await second;
    await new Promise(resolve => setImmediate(resolve));
    while (jobs[1].advance()) {}
    await third;
    assert.equal(indexed.length, 1);
    assert.deepEqual(builds.map(tile => tile.features[0].id), ['current']);
    assert.deepEqual(previews, [['0_0', builds[0].preparedBuildingInput.safeFeatures]]);
});

test('a budget boundary after queueing cannot lose the first aggregate completion', () => {
    const aggregateGate = createAggregateGate();
    const publications = [];
    let queued = false;
    const context = {
        aggregateGate, DETAILED_BUILDING_TILE_M: 100, tileLocalBounds: () => ({}),
        withTileBuildingSource: (source, run) => run(), createContactAoFinalizationTask: () => null,
        addRoofDrainageBatch() {}, publishTileVisualReplacementAggregates() {},
        queueTileAggregates() { queued = true; return new Set(['walls', 'roofs']); },
        startupTrace: { enabled: false }, finishTileVisualReplacement() {}, tileBuildings: new Map(),
        publishDetailedTile: key => publications.push(key), noteInitialNearTileReady() {},
        logStreetFacingSummary() {},
    };
    const start = near.indexOf('function createBuildingTileFinalizationWorkItem(');
    vm.runInNewContext(near.slice(start, near.indexOf('function createStaticContactAo', start)), context);
    const item = context.createBuildingTileFinalizationWorkItem({ tileKey: '0_0', featureWorkItems: [] });
    for (let visit = 0; visit < 10 && !queued; visit++) item.step();
    assert.ok(queued);
    aggregateGate.noteAssembled('walls');
    while (!item.isDone()) item.step();
    assert.deepEqual(publications, []);
    aggregateGate.noteAssembled('roofs');
    assert.deepEqual(publications, ['0_0']);
});

test('terrain retries include interrupted distant tiles and ignore superseded proposal waits', async () => {
    const streamedFarTiles = new Map([['0_0', []], ['2_0', []], ['3_0', []]]);
    const built = [];
    const context = {
        enabled: true, farGroup: {}, FAR_TILE_M: 100, farBuildFocusX: 0, farBuildFocusZ: 0,
        streamedFarTiles, terrainFarRebuildQueue: [], proposalsReady: () => Promise.resolve(),
        buildFarTile: (features, key) => built.push(key),
    };
    vm.runInNewContext(['function farTileIntersectsTerrainChange(', 'function queueTerrainFarRebuild(',
        'function onFarTileFetch('].map(name => declaration(far, name)).join('\n'), context);
    const change = { bounds: [{ minX: 30, maxX: 50, minZ: 10, maxZ: 40 }] };
    context.queueTerrainFarRebuild(change, new Set(['2_0']));
    context.queueTerrainFarRebuild(change, new Set(['2_0']));
    assert.deepEqual(context.terrainFarRebuildQueue.map(task => task.tileKey), ['0_0', '2_0']);
    const pending = context.terrainFarRebuildQueue.map(task => context.onFarTileFetch(task.features, task.tileKey));
    streamedFarTiles.set('2_0', []);
    await Promise.all(pending);
    assert.deepEqual(built, ['0_0']);
});
