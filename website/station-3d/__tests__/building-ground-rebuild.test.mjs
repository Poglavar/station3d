import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { createProposalTerrainBacklog } from '../core/proposal-terrain.js';
import { isLivePlanTile, isProposalBuildingTileKey } from '../core/proposal-building-features.js';
import * as THREE from 'three';
import { createCooperativeBuildTask } from '../core/cooperative-build-task.js';
import { statedBuildingSteps } from '../core/stated-building.js';
import { createGeometryBatcher } from '../core/geometry-batch.js';
import { createAggregateGate } from '../core/aggregate-gate.js';
import { createMutableBoundsGrid } from '../core/bounds-grid.js';
import { buildLandmarkWalkIndex, landmarkSupportY, landmarkWallFootprint } from '../core/landmark-walk-surfaces.js';
import { resolveWalkAgainstBuildingWalls } from '../core/walk-building-collision.js';
import { buildingEntityMetadata } from '../core/entity-metadata.js';
import { finiteOrNull } from '../core/math.js';
import { createBuildingGroundDependencyCache } from '../core/building-ground-dependencies.js';
import { buildingFootprintShape } from '../core/building-pipeline.js';
import { takeNextTileRebuild } from '../core/regional-tile-rebuild.js';
import {
    composeFoundationGroundSampler, buildFoundationSkirtPositionsCooperative,
    foundationSegmentsForMeshFeatureCooperative, foundationSegmentsFromFootprint, prepareFoundationSkirtBuffersCooperative,
} from '../core/foundation-skirt.js';
import {
    foundationFormationWaitAllowanceMs, pendingRoadFormationChangeTouches, roadFormationWaitExpired,
} from '../core/road-formation-dependency.js';

// Exercise the real world adapter without constructing a renderer or scene.
const source = readFileSync(new URL('../world/buildings.js', import.meta.url), 'utf8');
const adapter = source.slice(source.indexOf('function* prepareChangedFoundation('),
    source.indexOf('// One tile per frame keeps a border crossing'));
const samplers = source.slice(source.indexOf('function createBuildingFoundationGroundSampler('),
    source.indexOf('function createFoundationSkirtMesh('));
// The shared formation wait clock, keyed on the published generation.
const waitClock = source.slice(source.indexOf('let formationWaitPublishedRevision'),
    source.indexOf('\n}\n', source.indexOf('function formationWaitStartMs(')) + 3);

function fixture({ tracked = true, samples = 4, formationChanges = null } = {}) {
    const jobs = [], replacements = [];
    let clock = 0;
    const dependencies = createBuildingGroundDependencyCache({ checksPerStep: 1 });
    if (tracked) {
        const capture = dependencies.begin('0_0');
        for (let x = 0; x < samples; x++) capture.record(0, 10, x, 0, 2);
        capture.seal();
    }
    const payload = { features: [], streetFacingFeatures: [] };
    let y = 2, pendingRoad = false;
    const terrain = {
        revision: 1,
        evidenceSceneYAtLocal: () => y,
        roadFormation: { revision: 1, hasPendingBuild: () => pendingRoad, sceneYAtLocal: () => null,
            ...(formationChanges ? { surfaceGeometrySourceRevision: 1, getChangesSince: () => formationChanges } : {}) },
        railFormation: { revision: 1, hasPendingBuild: () => false, sceneYAtLocal: () => null },
    };
    const context = vm.createContext({
        finiteOrNull,
        livePlotOwner: null, isLivePlanTile, isProposalBuildingTileKey, livePlanMeshesVisible: true, proposalBuildingMeshesVisible: true,
        terrainReference: terrain,
        terrainBuildingRebuildCheck: null,
        terrainBuildingRebuildQueue: [{ tileKey: '0_0', payload }],
        streamedBuildingTiles: new Map([['0_0', payload]]), loadedBuildingIds: new Set(),
        tileVisualReplacements: new Map(), tileBuildJobs: new Map(),
        buildingGroundDependencies: dependencies,
        MAX_ACTIVE_BUILDING_REPLACEMENTS: 2, DETAILED_BUILDING_TILE_M: 100,
        currentBuildLocalX: 0, currentBuildLocalZ: 0,
        takeNextTileRebuild, composeFoundationGroundSampler, buildFoundationSkirtPositionsCooperative,
        FRAME_CHUNK_REPEAT_ITEM: 'repeat', FRAME_CHUNK_WAIT_ITEM: 'wait',
        tileBuildPriority: () => 1,
        advanceBuildingRoadFormationDependency: () => 'defer',
        performance: { now: () => clock },
        FOUNDATION_FORMATION_REACH_M: 24,
        tileLocalBounds: (tx, tz, size) => ({ minX: tx * size, minZ: tz * size, maxX: (tx + 1) * size, maxZ: (tz + 1) * size }),
        pendingRoadFormationChangeTouches, roadFormationWaitExpired, foundationFormationWaitAllowanceMs,
        getFrameChunkWorkMotionState: () => 'stationary',
        beginTileVisualReplacement: key => { replacements.push(key); return true; },
        enqueueTileFeatures: () => {},
        buildQueue: {
            enqueue(items, advance, options) {
                const job = { items, advance, options };
                jobs.push(job);
                return job;
            },
        },
    });
    vm.runInContext(waitClock + '\n' + samplers + '\n' + adapter, context);
    const drain = () => vm.runInContext('drainTerrainBuildingRebuild()', context);
    function step() {
        const job = jobs[0];
        assert.ok(job, 'the adapter must submit checks through the bounded building queue');
        const outcome = job.advance(job.items[0]);
        if (outcome === undefined) { jobs.shift(); job.options.onComplete(); }
        return outcome;
    }
    function finish() {
        for (let i = 0; jobs.length && i < 50; i++) assert.notEqual(step(), 'wait');
        assert.equal(jobs.length, 0);
    }
    return { context, terrain, payload, dependencies, replacements, jobs, drain, step, finish,
        setHeight: next => { y = next; }, setPendingRoad: value => { pendingRoad = value; },
        setClock: next => { clock = next; } };
}

test('a terrain publication with identical foundation inputs retains the existing tile', () => {
    const f = fixture();
    f.terrain.revision++;
    assert.equal(f.drain(), true);
    assert.equal(f.context.terrainBuildingRebuildQueue.length, 0);
    assert.ok(f.context.terrainBuildingRebuildCheck, 'in-flight validation remains a world-drain obligation');
    assert.deepEqual(f.replacements, []);
    f.finish();
    assert.equal(f.context.terrainBuildingRebuildCheck, null);
    assert.equal(f.context.terrainBuildingRebuildQueue.length, 0);
    assert.equal(f.dependencies.snapshot().retainedChecks, 1);
    assert.deepEqual(f.replacements, []);
});

test('a skipped cross-tile building is reclaimed on eviction even without a ground publication', () => {
    const f = fixture();
    const c = f.context;
    c.terrainBuildingRebuildQueue.length = 0;
    c.streamedBuildingTiles.set('1_0', { skippedBuildingIds: new Set(['other']) });
    c.loadedBuildingIds.add('landmark:7');
    c.loadedBuildingIds.add('survey');
    c.noteSkippedBuilding('0_0', 'landmark:7');
    c.noteSkippedBuilding('0_0', 'survey');
    c.loadedBuildingIds.clear();
    c.queueReleasedBuildingClaims(new Set(['landmark:7']));
    c.queueReleasedBuildingClaims(new Set(['survey']));
    assert.deepEqual(Array.from(c.terrainBuildingRebuildQueue, task => task.tileKey), ['0_0']);
    c.tileBuildJobs.set('0_0', {});
    assert.equal(f.drain(), false, 'wait for current construction');
    c.tileBuildJobs.clear();
    assert.equal(f.drain(), true);
    assert.deepEqual(f.replacements, ['0_0'], 'identical heights cannot stand in for the missing owner');
});

test('ownership recovery coalesces with ground checks and skips an already recovered claim', () => {
    const f = fixture();
    const c = f.context;
    c.noteSkippedBuilding('0_0', 'survey');
    c.queueReleasedBuildingClaims(new Set(['survey']));
    assert.equal(c.terrainBuildingRebuildQueue.length, 1);
    c.loadedBuildingIds.add('survey');
    f.drain(); f.finish();
    assert.equal(f.dependencies.snapshot().retainedChecks, 1, 'keep the original ground obligation');
    c.queueReleasedBuildingClaims(new Set(['survey']));
    f.drain(); f.finish();
    assert.equal(f.dependencies.snapshot().retainedChecks, 1);
    assert.deepEqual(f.replacements, []);
    c.loadedBuildingIds.clear();
    c.queueReleasedBuildingClaims(new Set(['survey']));
    c.streamedBuildingTiles.delete('0_0');
    assert.equal(f.drain(), false, 'an evicted claimant must never be rebuilt');
});

function replacingTile() {
    const c = fixture().context;
    const grid = () => createMutableBoundsGrid({ cellM: 64, boundsOf: footprint => footprint });
    Object.assign(c, {
        buildingsGroup: null, cancelTileBuildJob() {}, aggregateGate: { forget() {} },
        dropOvertureTileState() {}, setDetailed() {}, setDetailedTile() {},
        buildingEntrances: new Map(), buildingEntranceIndex: new Map(),
        buildingFootprints: new Map(), buildingFootprintIndex: grid(), authoritativeBuildingFootprintIndex: grid(),
        unregisterRoofActivityOwner() {}, roofActivityOwnerId: id => id,
        tileBuildings: new Map([['0_0', new Set(['part', 'removed'])]]),
        landmarkSupportY, landmarkWallFootprint, hiddenBuildingExteriors: new Map(),
    });
    for (const name of ['registerLandmarkWalkSurfaces', 'getLandmarkSupportYNear', 'getBuildingFootprintsNear',
        'releaseTileBuildingRecords', 'beginTileVisualReplacement', 'finishTileVisualReplacement',
        'releaseTileReplacementResources', 'clearTileVisualReplacements', 'removeTile', 'footprintExteriorHidden']) {
        const start = source.indexOf('function ' + name + '(');
        vm.runInContext(source.slice(start, source.indexOf('\n}', start) + 2), c);
    }
    const index = buildLandmarkWalkIndex(new Float32Array([
        0, 4, -2, 0, 4, 2, 0, 12, 2, 0, 4, -2, 0, 12, 2, 0, 12, -2,
        -3, 4, -2, -3, 4, 2, 1, 4, 2, -3, 4, -2, 1, 4, 2, 1, 4, -2,
    ]));
    c.registerLandmarkWalkSurfaces('part', index, '0_0');
    const wall = { objectId: 'removed', tileKey: '0_0', minX: 8, maxX: 9, minZ: 0, maxZ: 1, segments: [] };
    c.buildingFootprints.set('removed', wall);
    c.buildingFootprintIndex.set('removed', wall);
    c.loadedBuildingIds.add('part');
    c.loadedBuildingIds.add('removed');
    return c;
}

test('a visual rebuild releases construction IDs but keeps the visible wall and floor until handoff', () => {
    const c = replacingTile();
    const blocked = () => resolveWalkAgainstBuildingWalls(-1, 0, 1, 0, 4,
        c.getBuildingFootprintsNear(-1, 0, 3, { minY: 3, maxY: 7 })).blocked;
    assert.equal(blocked(), true);
    assert.equal(c.getLandmarkSupportYNear(-1, 0, 5), 4);
    assert.equal(c.beginTileVisualReplacement('0_0'), true);
    assert.equal(c.loadedBuildingIds.size, 0);
    assert.equal(blocked(), true);
    assert.equal(c.getLandmarkSupportYNear(-1, 0, 5), 4);
    assert.equal(c.getBuildingFootprintsNear(8, 0, 1).length, 1);
    const old = c.buildingFootprints.get('part');
    c.registerLandmarkWalkSurfaces('part', old.landmarkWalk, '0_0');
    const fresh = c.buildingFootprints.get('part');
    assert.notEqual(fresh, old);
    c.finishTileVisualReplacement('0_0');
    assert.equal(c.buildingFootprints.get('part'), fresh);
    assert.equal(blocked(), true);
    assert.equal(c.getBuildingFootprintsNear(8, 0, 1).length, 0);
    assert.equal(c.buildingFootprints.has('removed'), false);
});

test('eviction and session cleanup retire only the old footprints, preserving a neighbour takeover', () => {
    for (const evict of [true, false]) {
        const c = replacingTile();
        c.beginTileVisualReplacement('0_0');
        const part = c.buildingFootprints.get('part');
        assert.ok(part);
        c.registerLandmarkWalkSurfaces('part', part.landmarkWalk, '1_0');
        c.loadedBuildingIds.add('part');
        if (evict) c.removeTile('0_0');
        else c.clearTileVisualReplacements();
        assert.equal(c.buildingFootprints.get('part').tileKey, '1_0');
        assert.equal(c.getLandmarkSupportYNear(-1, 0, 5), 4);
        assert.equal(c.buildingFootprints.size, 1);
        assert.equal(c.getBuildingFootprintsNear(8, 0, 1).length, 0);
    }
});

test('evicting a replacement transfers skipped footprints and keeps a new owner detailed', () => {
    const f = fixture();
    const c = f.context;
    const demoted = [];
    Object.assign(c, {
        buildingsGroup: null, cancelTileBuildJob() {}, releaseTileReplacementResources() {},
        aggregateGate: { forget() {} }, dropOvertureTileState() {}, setDetailedTile() {},
        setDetailed(id, value) { if (!value) demoted.push(id); },
        tileBuildings: new Map([['1_0', new Set([7])]]),
        buildingEntrances: new Map(), buildingEntranceIndex: new Map(),
        buildingFootprints: new Map(), buildingFootprintIndex: new Map(),
        unregisterRoofActivityOwner() {}, roofActivityOwnerId: id => id,
    });
    for (const name of ['addBuildingFeatureOverture', 'releaseTileBuildingRecords', 'removeTile']) {
        const start = source.indexOf('function ' + name + '(');
        vm.runInContext(source.slice(start, source.indexOf('\n}', start) + 2), c);
    }
    c.terrainBuildingRebuildQueue.length = 0;
    for (const id of [7, 8, 9]) {
        c.loadedBuildingIds.add(id);
        assert.equal(c.addBuildingFeatureOverture({ properties: { object_id: id } }, 0, 0, '0_0'), 0);
    }
    // The old generation of 1_0 also had 8 and 9. Another tile now owns 9.
    c.loadedBuildingIds.delete(8);
    c.tileVisualReplacements.set('1_0', { retainedDetailedIds: new Set([7, 8, 9]) });
    c.terrainBuildingRebuildQueue.push({ tileKey: '1_0', payload: {} });
    c.removeTile('1_0');
    assert.deepEqual(demoted, [7, 8]);
    assert.deepEqual([...f.payload.releasedBuildingIds], [7, 8]);
    assert.deepEqual(Array.from(c.terrainBuildingRebuildQueue, task => task.tileKey), ['0_0']);
    f.drain();
    assert.deepEqual(f.replacements, ['0_0']);
});

test('the actual world skirt records both ground and an initially absent tunnel roof', () => {
    const f = fixture({ tracked: false });
    const capture = f.dependencies.begin('0_0');
    f.context.capture = capture;
    vm.runInContext(`
        const segments = [
            { ax: 0, az: 0, bx: 4, bz: 0 },
            { ax: 4, az: 0, bx: 4, bz: 4 },
            { ax: 4, az: 4, bx: 0, bz: 0 },
        ];
        const skirt = createFoundationSkirtPositionsIterator(segments, 10, capture);
        while (!skirt.next().done) {}
        capture.seal();
    `, f.context);
    assert.ok(f.dependencies.snapshot().bytes > 0);
    f.terrain.railFormation.tunnelRoofInfoAt = () => ({ ceilingY: 8 });
    f.drain(); f.finish(); f.drain();
    assert.deepEqual(f.replacements, ['0_0'], 'adding a structural floor invalidates the surveyed foundation');
    const stage = source.slice(source.indexOf('function* stageBuildingFeatureGdi('),
        source.indexOf('function createGdiBuildingBuildTask('));
    assert.match(stage, /createFoundationSkirtPositionsIterator\(\s*foundationSegments,\s*foundationLiftY,\s*buildContext\?\.groundDependencies,/,
        'the survey transaction must supply the tile recorder to the real sampler');
});

test('a changed foundation enters the existing complete replacement path', () => {
    const f = fixture();
    f.setHeight(2.001);
    f.drain(); f.finish();
    assert.equal(f.context.terrainBuildingRebuildQueue.length, 1);
    assert.deepEqual(f.replacements, [], 'validation does not detach or replace visible meshes');
    f.drain();
    assert.deepEqual(f.replacements, ['0_0']);
    assert.equal(f.jobs.length, 0, 'the differing input needs no second validation');
});

test('a foundation refresh never projects a missing survey height as sea level', () => {
    const { context, payload, terrain } = fixture();
    const projected = [];
    terrain.absoluteToSceneY = y => { projected.push(y); return y; };
    context.tileBuildings = new Map();
    for (const z_min of [null, undefined, '', '  ', false, [], 0, '0', '12.5']) {
        payload.preparedBuildingInput = { safeFeatures: [{ properties: { object_id: 1, z_min } }] };
        const step = context.prepareChangedFoundation({ tileKey: '0_0', payload }, 0, null, {}).next();
        assert.equal(step.done, true);
        assert.equal(step.value, null);
    }
    assert.deepEqual(projected, [0, 0, 12.5]);
});

test('a changing slope updates only the surveyed skirt and preserves neighbouring picking ranges', () => {
    const f = fixture({ tracked: false });
    const { context: c, terrain, payload } = f;
    const material = new THREE.MeshStandardMaterial(), queued = [];
    const top = 10.123456, tileKey = '0_0';
    const features = [0, 10].map((x, i) => ({ properties: {
        object_id: i + 1, source: 'gdi', z_min: top,
        footprint: { type: 'Polygon', coordinates: [[[x, 0], [x + 4, 0], [x + 4, -4], [x, -4], [x, 0]]] },
    } }));
    payload.preparedBuildingInput = { safeFeatures: features };
    const ids = new Set([1, 2]);
    Object.assign(c, {
        THREE, buildingEntityMetadata, anchorLat: 0, anchorLon: 0, DEG_TO_RAD: 1, EARTH_RADIUS_M: 1,
        foundationSegmentsForMeshFeatureCooperative, prepareFoundationSkirtBuffersCooperative,
        tileBuildings: new Map([[tileKey, ids]]), buildingsGroup: new THREE.Group(),
        isBlockedBuildingObjectId: () => false, isFeatureMaskedByProposalBuildings: () => false,
        getFoundationSkirtMaterial: () => material, isShared: () => false,
        aggregateGate: createAggregateGate(), overtureBatcher: createGeometryBatcher(), overtureScopeOwners: new Map(),
        overtureBucketDescriptors: new Map(), overtureTileBuckets: new Map(), overtureDirtyTiles: new Set(),
        overtureMaterialIds: new WeakMap(), nextOvertureMaterialId: 0, overtureTileScope: key => key,
        overtureRegionForScope: () => tileKey, passageBaseMaterialByMesh: new WeakMap(),
        facadeOverlayBindings: new WeakMap(), overtureMaterialExcluded: () => false,
        facadeAtlasPart: () => null, overtureColorFamilyFor: () => null, retainBuildingFacadeMaterial: () => null,
        queueOvertureBuckets: keys => queued.push(...keys),
    });
    for (const name of ['createFoundationSkirtMesh', 'captureBuildingMeshesForBatching', 'publishBuildingAggregatePart']) {
        const start = source.indexOf('function ' + name + '(');
        vm.runInContext(source.slice(start, source.indexOf('\n}', source.indexOf(') {', start)) + 2), c);
    }
    let height = top;
    terrain.absoluteToSceneY = y => y;
    terrain.evidenceSceneYAtLocal = x => x >= 10 ? 6 : height;
    const drain = iterator => {
        let step;
        do { step = iterator.next(); } while (!step.done);
        return step.value;
    };
    const capture = f.dependencies.begin(tileKey);
    for (const [index, feature] of features.entries()) {
        const recorder = capture.foundation(index);
        const segments = drain(foundationSegmentsForMeshFeatureCooperative(feature, (x, y) => ({ x, z: -y })));
        const data = drain(c.createFoundationSkirtPositionsIterator(segments, top, recorder));
        const mesh = c.createFoundationSkirtMesh(segments, top, tileKey, index + 1, {
            geometryData: data, positionYOffsetY: -top,
        });
        if (mesh) {
            mesh.position.y += top;
            c.buildingsGroup.add(mesh);
            recorder.binding = c.captureBuildingMeshesForBatching(feature, tileKey, 0, 'gdi');
        } else recorder.binding = null;
    }
    capture.seal();
    const [bucket] = c.overtureBatcher.takeDirtyBuckets();
    const before = c.overtureBatcher.assemble(bucket);
    const refresh = y => {
        height = y;
        terrain.revision++;
        if (!c.terrainBuildingRebuildQueue.length) c.terrainBuildingRebuildQueue.push({ tileKey, payload });
        f.drain(); f.finish();
        assert.deepEqual(f.replacements, []);
        assert.equal(c.tileBuildings.get(tileKey), ids);
        assert.equal(c.buildingsGroup.children.length, 0);
        return c.overtureBatcher.assemble(bucket);
    };
    const sloping = refresh(5.1234);
    assert.deepEqual(queued, [bucket]);
    assert.equal(sloping.ranges.length, 2);
    assert.equal(sloping.ranges[0].entity.key, before.ranges[0].entity.key);
    assert.equal(sloping.ranges[1].entity.key, buildingEntityMetadata(features[0]).key);
    const outline = drain(foundationSegmentsForMeshFeatureCooperative(features[0], (x, y) => ({ x, z: -y })));
    const rebuilt = c.createFoundationSkirtMesh(outline, top, tileKey, 1, { positionYOffsetY: -top });
    rebuilt.geometry.translate(0, top, 0);
    for (const name of ['position', 'normal', 'uv']) {
        const offset = before.attributes[name].length;
        assert.deepEqual(sloping.attributes[name].slice(0, offset), before.attributes[name]);
        assert.deepEqual(sloping.attributes[name].slice(offset), rebuilt.geometry.getAttribute(name).array,
            'the changed part must match a fresh build down to float precision');
    }
    rebuilt.geometry.dispose();
    const [first, second] = [...c.overtureScopeOwners.get(tileKey).get(bucket)];
    c.overtureScopeOwners.get(tileKey).get(bucket).delete(second);
    assert.equal(c.commitChangedFoundations(tileKey, [first, second].map(ownerKey => ({
        previous: { ownerKey, bucketKey: bucket }, record: null,
    }))), false, 'a stale second owner must block the whole commit');
    assert.equal(c.overtureBatcher.hasOwner(bucket, first), true);
    assert.deepEqual(c.overtureBatcher.assemble(bucket).attributes, sloping.attributes);
    c.overtureScopeOwners.get(tileKey).get(bucket).add(second);
    const lower = refresh(3);
    // At ground 3 the buried edge is at zero. The normal pipeline stores
    // that edge in local Float32 space before baking the surveyed lift.
    const bakedZero = Math.fround(Math.fround(-top) + top);
    assert.equal(Math.min(...lower.attributes.position.filter((_, i) => i % 3 === 1)), bakedZero);
    assert.deepEqual(refresh(3).attributes, lower.attributes);
    assert.deepEqual(queued, [bucket, bucket], 'unchanged samples must not queue any assembly');
    assert.deepEqual(refresh(top).attributes, before.attributes);
    assert.equal(f.dependencies.snapshot().refreshedFoundations, 3);
    assert.deepEqual(queued, [bucket, bucket, bucket]);
    material.dispose();
});

test('a mixed tile replays the actual lifts and skirts of both parts of an extrusion', () => {
    const f = fixture({ tracked: false });
    const { context: c, payload, terrain, dependencies } = f;
    const rings = [0, 10].map(x => [[x, 0], [x + 4, 0], [x + 4, -4], [x, -4], [x, 0]]);
    const feature = { properties: { object_id: 7, height: 8, geometry_kind: 'footprint' },
        geometry: { type: 'MultiPolygon', coordinates: rings.map(ring => [ring]) } };
    payload.preparedBuildingInput = { safeFeatures: [{ properties: { geometry_kind: 'mesh' } }, feature] };
    const material = new THREE.MeshStandardMaterial();
    const lifts = [6, 8], roofs = [], facades = [];
    let queries = 0;
    terrain.evidenceFoundationSceneY = ring => { queries++; return lifts[rings.indexOf(ring)]; };
    Object.assign(c, {
        THREE, buildingFootprintShape, foundationSegmentsFromFootprint, prepareFoundationSkirtBuffersCooperative,
        DEG_TO_RAD: 1, EARTH_RADIUS_M: 1, buildingsGroup: new THREE.Group(), loadedBuildingIds: new Set(),
        recordTileBuilding() {}, tagNewChildren() {}, isGreenhouseBuilding: () => false,
        getOvertureWallMaterial: () => material, getFoundationSkirtMaterial: () => material,
        setPassageAwareMaterial() {}, floorsForHeight: () => 2, getLowRiseFacadeMaterial: () => null,
        isMassiveVolumeOverture: () => false, isXlCurtainBuilding: () => false, configuredArchitecture: () => undefined, architecturalLocationId: () => '',
        activePitchedRoofStyle: () => ({}), hasFlatRoof: () => true, isProposalBuildingObjectId: () => false,
        addOvertureFlatRoofCap: (...args) => roofs.push(args[5]),
        addOvertureFacadeMeshes: (...args) => facades.push(args[6]), captureBuildingMeshesForBatching() {},
    });
    for (const name of ['createBuildingMesh', 'localizeFootprintGeometry', 'createFoundationSkirtMesh',
        'addFoundationSkirt', 'addLowRiseStoneFacadeMesh', 'addBuildingFeatureOverture']) {
        const start = source.indexOf('function ' + name + '(');
        vm.runInContext(source.slice(start, source.indexOf('\n}', source.indexOf(') {', start)) + 2), c);
    }
    const capture = dependencies.begin('0_0');
    assert.equal(c.addBuildingFeatureOverture(feature, 0, 0, '0_0', capture, 1), 2);
    capture.seal();
    assert.equal(queries, 2, 'one rigid base read per polygon during construction');
    assert.deepEqual(roofs, lifts);
    assert.deepEqual(facades, lifts);
    const bodies = c.buildingsGroup.children.filter(m => !m.userData.buildingFoundationSkirt);
    assert.deepEqual(bodies.map(m => m.position.y), lifts);
    assert.equal(c.buildingsGroup.children.length, 4);
    f.drain(); f.finish();
    assert.equal(queries, 4);
    assert.equal(dependencies.snapshot().retainedMixedTiles, 1);
    assert.deepEqual(f.replacements, []);
    f.setHeight(1);
    c.terrainBuildingRebuildQueue.push({ tileKey: '0_0', payload });
    f.drain(); f.finish();
    assert.equal(dependencies.snapshot().mixedSharedChanges, 1, 'a changed skirt invalidates a fixed lift too');
    f.setHeight(2);
    lifts[1] = 9;
    c.terrainBuildingRebuildQueue[0].skipDependencyCheck = false;
    f.drain(); f.finish(); f.drain();
    assert.equal(dependencies.snapshot().mixedSharedChanges, 2);
    assert.deepEqual(f.replacements, ['0_0']);
    for (const mesh of c.buildingsGroup.children) mesh.geometry.dispose();
    material.dispose();
});

test('a publication between check slices rechecks and cannot retire the new obligation', () => {
    const f = fixture();
    f.drain(); assert.equal(f.step(), 'repeat');
    f.terrain.revision++;
    f.context.terrainBuildingRebuildQueue.push({ tileKey: '0_0', payload: f.payload });
    f.finish();
    assert.equal(f.dependencies.snapshot().retainedChecks, 0);
    assert.equal(f.context.terrainBuildingRebuildQueue.length, 1);
    f.setHeight(3);
    f.drain(); f.finish(); f.drain();
    assert.deepEqual(f.replacements, ['0_0']);
});

test('initial construction and pending road work finish before validation can query them', () => {
    const f = fixture();
    f.context.tileBuildJobs.set('0_0', {});
    assert.equal(f.drain(), false);
    assert.equal(f.context.terrainBuildingRebuildQueue.length, 1);
    assert.equal(f.jobs.length, 0);
    f.context.tileBuildJobs.delete('0_0');
    f.drain(); f.setPendingRoad(true);
    assert.equal(f.step(), 'wait');
    assert.equal(f.dependencies.snapshot().retainedChecks, 0);
    f.setPendingRoad(false); f.finish();
    assert.deepEqual(f.replacements, []);
});

test('a pending formation change holds a re-check only for the gate allowance, and only when it reaches the tile', () => {
    const near = fixture();
    near.drain(); near.setPendingRoad(true);
    assert.equal(near.step(), 'wait', 'a change of unknown reach is assumed to touch the tile');
    near.setClock(1999);
    assert.equal(near.step(), 'wait', 'the stationary allowance is two seconds');
    near.setClock(2001);
    assert.notEqual(near.step(), 'wait', 'an expired wait proceeds against the published ground');
    near.finish();
    assert.deepEqual(near.replacements, []);

    const far = fixture({ formationChanges: { full: false, bounds: [{ minX: 5000, minZ: 5000, maxX: 5100, maxZ: 5100 }] } });
    far.drain(); far.setPendingRoad(true);
    assert.notEqual(far.step(), 'wait', 'a pending change 5 km away never holds this tile');
    far.finish();
});

test('eviction or cancellation discards validation, while untracked tiles still rebuild', () => {
    const f = fixture();
    f.drain(); f.step();
    f.context.streamedBuildingTiles.delete('0_0');
    f.finish();
    assert.equal(f.context.terrainBuildingRebuildQueue.length, 0);
    assert.equal(f.dependencies.snapshot().retainedChecks, 0);
    assert.deepEqual(f.replacements, []);
    const cancelled = fixture();
    cancelled.drain(); cancelled.step();
    cancelled.jobs[0].options.onCancel();
    assert.equal(cancelled.context.terrainBuildingRebuildCheck, null);
    const untracked = fixture({ tracked: false });
    untracked.drain();
    assert.deepEqual(untracked.replacements, ['0_0']);
    assert.equal(untracked.jobs.length, 0);
});

test('initial ground gates construction once, while later publications use retained replacements', () => {
    let published = 0, builds = 0;
    const context = vm.createContext({
        initialBuildingGroundCoordinator: { snapshot: () => ({ published }) },
        deferredProposals: createProposalTerrainBacklog(),
        buildingTerrainEvidenceState: () => assert.fail('no proposals pending'),
        buildingVisibilityBounds: () => null, buildingNowMs: () => 0,
        withTileBuildingSource: (_source, fn) => fn(),
        buildingFeatureNeedsTerrainEvidence: () => false,
        BUILDING_SOURCE: 'gdi', terrainReference: null,
        createGdiBuildingBuildTask: () => { builds++; return { step: () => ({ done: true }) }; },
    });
    const start = source.indexOf('function createBuildingFeatureWorkItem(');
    const end = source.indexOf('function describeBuildingFeatureWorkItem(', start);
    vm.runInContext(source.slice(start, end), context);
    const item = vm.runInContext("createBuildingFeatureWorkItem({}, '0_0', {})", context);
    assert.equal(item.step(), 'defer');
    assert.equal(item.isInProgress(), false);
    assert.equal(builds, 0, 'no survey transaction or resource reservation starts on provisional ground');
    const frameStart = source.indexOf('// Check once per frame,');
    const frameEnd = source.indexOf('const viewHeadingDeg', frameStart);
    const advanceFrame = () => vm.runInContext(source.slice(frameStart, frameEnd), context);
    advanceFrame();
    assert.equal(item.step(), 'defer');
    published = 1; advanceFrame();
    assert.equal(item.step(), 'done');
    assert.equal(builds, 1);
    published = 0; advanceFrame();
    assert.equal(context.initialBuildingGroundCoordinator, null, 'the startup gate never rearms during play');
});

test('only visible or support work past the wait threshold requests time alongside ground', () => {
    const start = source.indexOf('const VISIBLE_BUILDING_WAIT_MS');
    const end = source.indexOf('function buildingActivityDetails(', start);
    const context = {};
    vm.runInNewContext(source.slice(start, end), context);
    const wantsTime = context.hasAgedVisibleBuildingWork;
    const item = (tier, done = false, pending = false) => ({
        enqueuedAtMs: 120, isDone: () => done, dependencyPending: () => pending,
        viewPriority: () => ({ tier }),
    });
    const job = { index: 1, items: [item('visible'), item('hidden'), item('peripheral'),
        item('support', true), item('visible', false, true)] };
    assert.equal(wantsTime(job, 1000), false);
    for (const tier of ['visible', 'support']) {
        job.items[1] = item(tier);
        assert.equal(wantsTime(job, 619), false);
        assert.equal(wantsTime(job, 620), true);
    }
});

test('initial stated parts stage once and keep scene, picking and support atomic across eviction', () => {
    const reservations = new Map(), loaded = new Set(), events = [];
    const group = new THREE.Group();
    const context = vm.createContext({
        THREE, createCooperativeBuildTask, statedBuildingSteps,
        initialBuildingGroundCoordinator: {}, initialNearTileKeys: new Set(['0_0', '0_1']),
        buildingVisibilityBounds: () => null, buildingNowMs: () => 0,
        classifyBuildingWorkItem: item => ({ score: item.feature.properties.score || 0 }),
        withTileBuildingSource: (_source, fn) => fn(), buildingFeatureNeedsTerrainEvidence: () => false,
        anchorLat: 0, anchorLon: 0, terrainReference: { absoluteToSceneY: y => y - 10 },
        reservedBuildingIds: reservations, loadedBuildingIds: loaded, buildingsGroup: group,
        statedMaterialFamily: () => ({ color: new THREE.Color(), material: new THREE.MeshBasicMaterial() }),
        statedTextureConfig: () => null, statedMaterialsDrawn: 0, noteBuildingBuildPhase() {},
        isBlockedBuildingObjectId: () => false, isFeatureMaskedByProposalBuildings: () => false,
        setPassageAwareMaterial() {}, tagNewChildren() {}, captureBuildingMeshesForBatching() {},
        registerLandmarkWalkSurfaces: () => events.push('support'),
        recordTileBuilding: tile => events.push(tile), registerBuildingEntityTree: () => events.push('entity'),
    });
    for (const [from, to] of [
        ['function createStatedBuildingTask(', 'function registerLandmarkWalkSurfaces('],
        ['function createBuildingFeatureWorkItem(', 'function describeBuildingFeatureWorkItem('],
        ['const DEPENDENCY_PENDING_PRIORITY_PENALTY', 'function buildingVisibilityBounds('],
    ]) vm.runInContext(source.slice(source.indexOf(from), source.indexOf(to, source.indexOf(from))), context);
    const geometry = { type: 'MultiPolygon', coordinates: [
        [[[0, 0, 12], [0.0001, 0, 12], [0, 0.0001, 12], [0, 0, 12]]],
    ] };
    const make = (key, props) => context.createBuildingFeatureWorkItem({
        properties: { id: 1, material: {}, z_min: 12, ...props }, geometry,
    }, key, {}, 'gdi');
    const owner = make('0_0'), duplicate = make('0_1');
    const rank = context.buildingWorkItemPriority;
    for (const blocked of [make('1_1'), make('0_0', { __proposalBuilding: true }),
        make('0_0', { __proposalTrackDemolished: true }), make('0_0', { material: null, score: 4e12 })]) {
        assert.ok(rank(owner) > rank(blocked));
        assert.equal(blocked.step(), 'defer');
        assert.equal(reservations.size, 0);
    }
    function advance(item) {
        for (let i = 0; i < 50; i++) {
            const result = item.step();
            if (result !== 'repeat') return result;
        }
        assert.fail('staging never yielded');
    }
    assert.equal(advance(owner), 'defer');
    assert.equal(reservations.size, 1);
    assert.ok(rank(duplicate) > rank(owner));
    assert.equal(duplicate.step(), 'defer');
    assert.equal(duplicate.lastPhase(), 'reservation-wait');
    assert.equal(owner.step(), 'defer', 'an extra probe must not publish the staged part');
    assert.equal(loaded.size + group.children.length + events.length, 0);
    const survivingOwner = make('0_1', { id: 2 });
    assert.equal(advance(survivingOwner), 'defer');
    owner.cancel('evicted');
    assert.equal(reservations.size, 1);
    context.initialBuildingGroundCoordinator = null;
    assert.ok(rank(survivingOwner) > rank(duplicate), 'staged owners resume before waiting siblings');
    assert.equal(advance(survivingOwner), 'done');
    assert.equal(reservations.size, 0);
    assert.equal(advance(duplicate), 'done');
    assert.equal(duplicate.step(), 'done');
    assert.equal(group.children.length, 2);
    assert.equal(group.children[0].position.y, 2);
    assert.equal(loaded.size, 2);
    assert.equal(reservations.size, 0);
    assert.deepEqual(events, ['support', '0_1', 'entity', 'support', '0_1', 'entity']);
});
