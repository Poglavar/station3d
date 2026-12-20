// Characterize the real passage registration/removal orchestration: a tile
// publishes its final cut set once, not once per accepted road/building pair.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { passageCutBand } from '../world/passage-geometry.js';
import { makeFaceAccumulator, recoverFaces, extractOuterFootprintRing } from '../world/building-facade.js';
import { createBoundsGrid } from '../core/bounds-grid.js';
import { FRAME_CHUNK_REPEAT_ITEM } from '../core/frame-chunk-queue.js';

function deliveryFixture(proposalsReady = () => Promise.resolve()) {
    const source = readFileSync(new URL('../world/courtyard-passages.js', import.meta.url), 'utf8');
    const part = (from, to) => source.slice(source.indexOf(from), source.indexOf(to, source.indexOf(from) + 1));
    const outputs = [], jobs = new Set();
    const queue = {
        enqueue(items, advance, options) {
            const { promise, resolve } = Promise.withResolvers();
            const job = { advance, priority: options.priority, promise, resolve };
            jobs.add(job);
            return job;
        },
        cancel(job) { jobs.delete(job); job.resolve(); },
        dispose() { for (const job of jobs) queue.cancel(job); },
    };
    let ms = 0;
    const sandbox = {
        createFrameChunkQueue: () => queue, FRAME_CHUNK_REPEAT_ITEM, createBoundsGrid,
        proposalsReady, isFeatureDemolishedByProposalTrack: f => f.removed, getLegacyBuildingCarve: () => null,
        loadedBuildingIds: new Set(), tileBuildingIds: new Map(), vehicleBuildingGridsByTile: new Map(),
        buildingSamplesByTile: new Map(), isPassageDebugBuilding: () => false,
        supportsGeneratedCourtyardPassages: f => !f.authored, indexedMesh: g => g.part,
        anchorLat: 0, DEG_TO_RAD: 1, EARTH_RADIUS_M: 1, performance: { now: () => (ms += 0.4) },
        getTerrainReference: () => ({ absoluteToSceneY: z => z - 10 }),
        makeFaceAccumulator, recoverFaces, extractOuterFootprintRing,
        pairBuildingsAgainstCustomTrackCuts: () => {}, pairBuildingsAgainstRoads: bs => outputs.push(bs),
        removeTileCustomTrackPatches: () => {}, removeTilePassages: () => {},
    };
    runInNewContext(
        part('function recordTileId', 'function extractRoadSamples')
        + part('function convexHullXZ', 'function buildPassageVolume')
        + part('function removeTileSamples', 'function clearAllPassages'), sandbox,
    );
    function advance() {
        const [job] = [...jobs].sort((a, b) => b.priority - a.priority);
        if (job.advance() !== FRAME_CHUNK_REPEAT_ITEM) queue.cancel(job);
    }
    function drain() {
        for (let i = 0; jobs.size && i < 100; i++) advance();
        assert.equal(jobs.size, 0, 'every admitted delivery must finish');
    }
    return { delivery: sandbox.createPassageDelivery(), sandbox, outputs, jobs, advance, drain };
}

function model(id, copies = 1) {
    const local = [0, 12, 0, 0, 12, 4, 3, 12, 4, 3, 12, 0, 0, 21, 0];
    const indices = Array(copies).fill([0, 1, 2, 0, 2, 3, 0, 1, 4]).flat();
    return {
        properties: { object_id: id, z_min: 12 }, authored: true,
        geometry: { type: 'MultiPolygon', part: { local, indices } },
    };
}

test('detached footprint work keeps first ownership and publishes vehicle support in one step', async () => {
    const { delivery, sandbox, jobs, advance, drain, outputs } = deliveryFixture();
    const first = delivery.onFetch([model(7), model(9, 500), model(9), { ...model(10), removed: true }], 'first');
    const second = delivery.onFetch([model(9), model(8)], 'second');
    await new Promise(setImmediate);
    assert.equal(jobs.size, 2);
    for (let i = 0; i < 5; i++) advance();
    assert.equal(sandbox.loadedBuildingIds.size, 0);
    assert.equal(sandbox.vehicleBuildingGridsByTile.size, 0);
    assert.equal(outputs.length, 0);
    drain();
    await Promise.all([first, second]);
    assert.deepEqual(outputs.map(bs => Array.from(bs, b => b.buildingId)), [['7', '9'], ['8']]);
    const [small, large] = outputs[0];
    assert.deepEqual(large.ring, small.ring);
    assert.equal(large.baseSceneY, 2);
    assert.equal(large.topY, 9);
    assert.equal(large.supportsGeneratedPassages, false);
    assert.ok(sandbox.vehicleBuildingGridsByTile.get('first').candidatesInBox(0, 0, 3, 4).includes(large));
    delivery.onEvict('first');
    assert.deepEqual([...sandbox.loadedBuildingIds], ['8']);
    delivery.dispose();
});

test('eviction cancels both a pending carve verdict and an in-progress footprint for a reused tile key', async () => {
    const gate = Promise.withResolvers();
    const { delivery, sandbox, jobs, advance, drain, outputs } = deliveryFixture(() => gate.promise);
    const old = delivery.onFetch([model(5)], 'a');
    delivery.onEvict('a');
    const replacement = delivery.onFetch([model(7), model(8, 500)], 'a');
    gate.resolve();
    await old;
    assert.equal(jobs.size, 1);
    for (let i = 0; i < 5; i++) advance();
    delivery.onEvict('a');
    await replacement;
    assert.equal(jobs.size, 0);
    assert.equal(sandbox.loadedBuildingIds.size, 0);
    const fresh = delivery.onFetch([model(7)], 'a');
    await new Promise(setImmediate);
    drain();
    await fresh;
    assert.deepEqual(outputs.map(bs => Array.from(bs, b => b.buildingId)), [['7']]);
    const last = delivery.onFetch([model(9, 500)], 'b');
    await new Promise(setImmediate);
    advance();
    delivery.dispose();
    await last;
    assert.equal(jobs.size, 0);
    assert.equal(outputs.length, 1);
});

function fixture() {
    const source = readFileSync(new URL('../world/courtyard-passages.js', import.meta.url), 'utf8');
    const registrations = source.slice(source.indexOf('function getAllPassageOBBs()'),
        source.indexOf('export const courtyardPassagesLayer ='));
    const allPublications = [], shaderPublications = [], removed = [];
    const sandbox = {
        MAX_PASSAGES: 200, VISIBLE_PASSAGES: 24, PASSAGE_HEIGHT_M: 5, PASSAGE_CUT_END_OVERHANG_M: 0.8,
        roadOBBs: new Map(), passageById: new Map(), tilePassages: new Map(),
        customTrackOpenCutOBBs: [], customTrackPatchById: new Map(), customTrackPatchIdsByTile: new Map(),
        buildingSamplesByTile: new Map(), roadSamplesByTile: new Map(), vehicleBuildingGridsByTile: new Map(),
        loadedRoadIds: new Set(), loadedBuildingIds: new Set(), tileRoadIds: new Map(), tileBuildingIds: new Map(),
        cutVolumesRevision: 0, playerLocalX: 0, playerLocalZ: 0, lastSyncedPlayerX: 0, lastSyncedPlayerZ: 0,
        passageCutBand, isPassageDebugBuilding: () => false, boxesOverlap: () => true,
        spawnPassageMesh: id => ({ id }), disposePassageMesh: mesh => removed.push(mesh.id),
        removeCustomTrackPatch() {},
        buildPassageVolume: (_building, road) => ({
            centerX: road.obb.centerX, centerZ: road.obb.centerZ,
            baseSceneY: 0, halfHeight: 2, halfDepth: 1, halfWidth: 1,
        }),
        setAllBuildingPassageCutVolumes: (entries, revision) => allPublications.push({ entries, revision }),
        setBuildingPassageVolumes: entries => shaderPublications.push(entries),
    };
    runInNewContext(registrations, sandbox);
    const roads = Array.from({ length: 200 }, (_, index) => ({
        roadId: `road:${index}`, tileKey: 'roads:0', alongX: 1, alongZ: 0,
        obb: { centerX: index * 2, centerZ: 0, alongX: 1, alongZ: 0, halfDepth: 1 },
    }));
    const buildings = [{ buildingId: 'building:0', tileKey: 'buildings:0' }];
    sandbox.roadSamplesByTile.set('roads:0', roads);
    sandbox.buildingSamplesByTile.set('buildings:0', buildings);
    return { sandbox, roads, buildings, allPublications, shaderPublications, removed };
}

for (const delivery of ['roads', 'buildings']) {
    test(`${delivery} delivery publishes one complete courtyard cut set, and duplicates publish nothing`, () => {
        const f = fixture();
        const pair = () => delivery === 'roads'
            ? f.sandbox.pairRoadsAgainstBuildings(f.roads)
            : f.sandbox.pairBuildingsAgainstRoads(f.buildings);
        pair();
        assert.equal(f.sandbox.passageById.size, 200);
        assert.equal(f.allPublications.length, 1);
        assert.equal(f.shaderPublications.length, 1);
        assert.equal(f.allPublications[0].entries.length, 200);
        assert.equal(f.allPublications[0].revision, 200);
        assert.equal(f.shaderPublications[0].length, 24);
        assert.deepEqual(Array.from(f.shaderPublications[0], entry => entry.centerX),
            Array.from({ length: 24 }, (_, index) => index * 2));
        pair();
        assert.equal(f.allPublications.length, 1, 'an unchanged replay has no publication');
    });
}

for (const removal of ['tile', 'session']) {
    test(`${removal} removal publishes the final empty courtyard cut set once`, () => {
        const f = fixture();
        f.sandbox.pairRoadsAgainstBuildings(f.roads);
        f.allPublications.length = 0; f.shaderPublications.length = 0;
        if (removal === 'tile') f.sandbox.removeTilePassages('roads:0');
        else f.sandbox.clearAllPassages();
        assert.equal(f.sandbox.passageById.size, 0);
        assert.equal(f.removed.length, 200);
        assert.equal(new Set(f.removed).size, 200, 'each mesh is disposed exactly once');
        assert.equal(f.allPublications.length, 1);
        assert.equal(f.shaderPublications.length, 1);
        assert.equal(f.allPublications[0].entries.length, 0);
        assert.equal(f.shaderPublications[0].length, 0);
    });
}
