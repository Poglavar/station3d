import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { createAggregateGate } from '../core/aggregate-gate.js';
import { localizeGdiFace } from '../core/gdi-face-localization.js';
import { buildSharedWallIndex, wallFaceIsShortCopy } from '../world/facade-surfaces.js';

// Exercise the real layer adapters with a manually advanced frame queue.
const near = readFileSync(new URL('../world/buildings.js', import.meta.url), 'utf8');
const far = readFileSync(new URL('../world/buildings-far.js', import.meta.url), 'utf8');
function declaration(source, name) {
    const start = source.indexOf(name);
    assert.ok(start >= 0, name);
    return source.slice(start, source.indexOf('\n}', start) + 2);
}

test('a detached building checks published and staged walls without copying the tile', () => {
    const ctx = {};
    vm.runInNewContext(['createTransactionalBuildContext', 'mergeTransactionalBuildContext',
        'registerWallFace', 'shouldSkipDuplicateWallFace']
        .map(name => declaration(near, 'function ' + name + '(')).join('\n'), ctx);
    let reads = 0, writes = 0;
    const committed = new Set(['old']);
    const tile = {
        wallFaceRegistry: {
            has: key => committed.has(key),
            add(key) { writes++; committed.add(key); },
            *[Symbol.iterator]() { reads++; yield* committed; },
        },
        contactAoContributions: [], roofDrainageContributions: [],
    };
    const abandoned = ctx.createTransactionalBuildContext(tile);
    ctx.registerWallFace(abandoned.wallFaceRegistry, { signature: 'cancelled' });
    const active = ctx.createTransactionalBuildContext(tile);
    const contains = signature => ctx.shouldSkipDuplicateWallFace(active.wallFaceRegistry, { signature });
    assert.equal(contains('old'), true);
    assert.equal(contains('cancelled'), false);
    assert.equal(contains('new'), false);
    ctx.registerWallFace(active.wallFaceRegistry, { signature: 'new' });
    ctx.registerWallFace(active.wallFaceRegistry, { signature: 'new' });
    assert.equal(contains('new'), true);
    assert.deepEqual([...committed], ['old']);
    ctx.mergeTransactionalBuildContext(tile, active);
    assert.deepEqual([...committed], ['old', 'new']);
    assert.equal(reads, 0, 'no scan of the growing set of already committed faces');
    assert.equal(writes, 1, 'only this building’s new faces are committed');
});

test('standing still reuses pending building scores until the view or travel focus changes', () => {
    let calls = 0;
    const ctx = { classifyViewPriority: () => ({ score: ++calls }),
        currentBuildLocalX: 0, currentBuildLocalZ: 0, currentBuildViewHeadingDeg: NaN,
        currentBuildViewFovDeg: 90, currentBuildTravelFocus: null, buildViewRevision: 0 };
    vm.runInNewContext(['setBuildFocus', 'currentBuildingView', 'classifyBuildingWorkItem']
        .map(name => declaration(near, 'function ' + name + '(')).join('\n'), ctx);
    const item = {};
    const score = (...args) => {
        ctx.setBuildFocus(...args);
        return ctx.classifyBuildingWorkItem(item).score;
    };
    assert.equal(score(0, 0), 1);
    assert.equal(score(0, 0), 1);
    assert.equal(score(1, 0), 2);
    assert.equal(score(1, 1), 3);
    assert.equal(score(1, 1, 180), 4);
    assert.equal(score(1, 1, 180, 75), 5);
    assert.equal(score(1, 1, 180, 75), 5);
    const focus = { x: 20, z: 30, airborne: true };
    assert.equal(score(1, 1, 180, 75, focus), 6);
    focus.x = -20;
    assert.equal(score(1, 1, 180, 75, focus), 7, 'a reversal can reuse a mutable focus');
    assert.equal(score(1, 1, 180, 75), 8);
});

test('phase diagnostics keep the first five tied samples without sorting every short stage', () => {
    const ctx = { buildingBuildPhaseStats: new Map() };
    vm.runInNewContext(declaration(near, 'function noteBuildingBuildPhase('), ctx);
    const record = (objectId, ms) => ctx.noteBuildingBuildPhase({ phase: 'stage', ms, metadata: { objectId } });
    for (let id = 0; id < 5; id++) record(id, 1);
    const stats = ctx.buildingBuildPhaseStats.get('stage');
    let sorts = 0;
    stats.slowest.sort = function (...args) { sorts++; return Array.prototype.sort.apply(this, args); };
    record(5, 1);
    record(6, 0.1);
    assert.equal(sorts, 0);
    record(7, 51);
    assert.deepEqual(Array.from(stats.slowest, row => row.objectId), [7, 0, 1, 2, 3]);
    assert.equal(stats.count, 8);
    assert.equal(stats.cpuMs, 57.1);
    assert.equal(stats.over50ms, 1);
});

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
        initialNearTileKeys: new Set(['1_0']), setTimeout, clearTimeout,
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
        'async function prepareStreamedBuildingTile(', 'function applyLateFacades(', 'function attachBuildingsTileSource(',
    ].map(name => declaration(near, name)).join('\n'), context);
    context.attachBuildingsTileSource({}, { getSource: () => source });
    return { source, builds, jobs, indexed, context, previews };
}

test('tile indexes share numeric wall records and only the strict render pass signs vertices', () => {
    const { context: ctx } = fixture();
    Object.assign(ctx, {
        localizeGdiFace, WALL_FACE_NORMAL_QUANT: 0.05, WALL_FACE_D_QUANT: 0.1,
        WALL_FACE_UV_QUANT: 0.05, WALL_FACE_PLANAR_EPS_M: 0.08,
    });
    vm.runInNewContext(['canonicalizeWallPlane', 'describeVerticalWallFace',
        'quantizeWallFaceKey', 'quantizeWallFaceUv', 'makeWallFaceSignature']
        .map(name => declaration(near, 'function ' + name + '(')).join('\n'), ctx);
    const sign = ctx.makeWallFaceSignature;
    let signed = 0;
    ctx.makeWallFaceSignature = (...args) => { signed++; return sign(...args); };
    const wall = (id, h, gap = 0) => ({
        properties: { object_id: id },
        geometry: { type: 'MultiPolygon', coordinates: [[[
            [0, 0, 0], [4, 0, 0], [4, 0, h], [0, gap, h], [0, 0, 0],
        ]]] },
    });
    const features = [wall(1, 3), wall(2, 8), wall(3, 5, 0.2)];
    const walls = [];
    const boundaries = ctx.collectFacadeBoundaryFaces(features, 0, 0, new Map(), walls).next().value;
    assert.equal(signed, 0);
    assert.equal(walls.length, 3);
    assert.equal(boundaries.length, 2, 'the warped ring stays out of the strict boundary pass');
    assert.equal(boundaries[0], walls[0]);
    assert.equal(boundaries[1], walls[1]);
    assert.ok(walls.every(w => !('signature' in w) && !('key' in w)));
    assert.equal(wallFaceIsShortCopy(buildSharedWallIndex(walls), walls[0], 1), true);
    const verts = localizeGdiFace(features[0].geometry.coordinates[0], 0, 0, 0, 1, 1);
    const strict = ctx.describeVerticalWallFace(verts, { identify: true });
    assert.equal(signed, 1);
    assert.equal(strict.signature, '0.00|1.00|0.0|0.00,0.00;0.00,3.00;4.00,0.00;4.00,3.00');
    assert.equal(ctx.describeVerticalWallFace(verts.reverse(), { identify: true }).signature, strict.signature);
});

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
        aggregateGate, DETAILED_BUILDING_TILE_M: 100, tileLocalBounds: () => ({}), buildingNowMs: () => 0,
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

test('a late read does not occupy delivery and refreshes only if already used by this visit', async () => {
    for (const timing of ['before-wall', 'after-wall', 'unrelated', 'evicted']) {
        const { source, jobs, builds, context } = fixture();
        const { resolve, promise } = Promise.withResolvers();
        const refreshes = [];
        context.createTileFacadeReads = () => () => promise;
        context.attachBuildingsTileSource({}, { getSource: () => source });
        context.queueRegionalBuildingRebuild = key => refreshes.push(key);
        const feature = { properties: { object_id: 14 }, geometry: { type: 'MultiPolygon', coordinates: [[]] } };
        const job = source.onFetch([feature], '1_0');
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(jobs.length, 1, 'preparation starts while the street request is unresolved');
        while (jobs[0].advance()) {}
        await job;
        const tile = builds[0], slot = tile.pendingFacades;
        assert.equal(slot.index, null);
        const nextIndex = { objectCount: 1, byObject: new Map([['14', []]]) };
        context.buildStreetFacingIndex = () => nextIndex;
        if (timing === 'after-wall') slot.checked.add('14');
        if (timing === 'unrelated') slot.checked.add('15');
        resolve([feature]);
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(jobs.length, 2);
        if (timing === 'evicted') {
            source.onEvict('1_0');
            context.streamedBuildingTiles.set('1_0', { architectureId: 'new' });
        }
        jobs[1].advance();
        assert.deepEqual(refreshes, timing === 'after-wall' ? ['style'] : []);
        assert.equal(slot.index, ['before-wall', 'unrelated'].includes(timing) ? nextIndex : null);
        assert.equal(tile.preparedBuildingInput.contextTemplate.streetFacingIndex === nextIndex, timing !== 'evicted');
    }
});

test('coverage joins a pending neighbouring upload even when the dirty set was already taken', () => {
    const context = {
        overtureTileScope: key => key, overtureRegionForScope: () => 'shared',
        overtureScopeOwners: new Map([['0_0', new Map([['walls'], ['roof'], ['old']])]]),
        pendingOvertureBucketSet: new Set(['walls', 'other']),
        activeOvertureAssembly: { bucketKey: 'roof' },
        overtureDirtyTiles: new Set(),
    };
    vm.runInNewContext(declaration(near, 'function queueTileAggregates('), context);
    assert.deepEqual([...context.queueTileAggregates('0_0')], ['walls', 'roof']);
});
