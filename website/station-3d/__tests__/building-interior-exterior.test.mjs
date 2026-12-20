// While the player is inside a building (world/building-interiors.js), its
// outside is hidden in the shared regional aggregates and its outline walls
// stop blocking, so the interior's own walls and door are the only ones;
// leaving restores both exactly. Runs the real functions from world/buildings.js.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { isLivePlanTile, isProposalBuildingTileKey } from '../core/proposal-building-features.js';
import * as THREE from 'three';
import { geoToLocal } from '../core/math.js';
import { createMutableBoundsGrid } from '../core/bounds-grid.js';
import { buildLandmarkWalkIndex, landmarkSupportY, landmarkWallFootprint } from '../core/landmark-walk-surfaces.js';
import { resolveWalkAgainstBuildingWalls } from '../core/walk-building-collision.js';
import { createGeometryBatcher } from '../core/geometry-batch.js';
import { buildingEntityMetadata } from '../core/entity-metadata.js';
import { isProposalBuildingObjectId, proposalBuildingFeaturesByTile } from '../core/proposal-building-features.js';

const source = readFileSync(new URL('../world/buildings.js', import.meta.url), 'utf8');

function load(names, context) {
    vm.createContext(context);
    for (const name of names) {
        const start = source.indexOf(`function ${name}(`);
        assert.ok(start >= 0, `missing ${name}`);
        const header = source.lastIndexOf('\n', start) + 1;
        const body = source.slice(header, source.indexOf('\n}', start) + 2).replace(/^export /, '');
        vm.runInContext(body, context);
    }
    return context;
}

const entity = objectId => ({ key: `gdi:building:${objectId}`, metadata: { objectId: String(objectId) } });

// One aggregate holding two buildings' triangles: '7' then '8'.
function aggregate() {
    const geometry = new THREE.BufferGeometry();
    const positions = new Float32Array([
        0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0, // building 7, two triangles
        5, 0, 0, 6, 0, 0, 5, 1, 0, // building 8
    ]);
    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    const mesh = new THREE.Mesh(geometry);
    mesh.userData.overtureAggregate = true;
    mesh.userData.ownerRanges = [
        { ownerKey: 's|gdi:building:7', entity: entity(7), start: 0, count: 6, bounds: { minY: 2 } },
        { ownerKey: 's|gdi:building:8', entity: entity(8), start: 6, count: 3, bounds: { minY: 9 } },
    ];
    return mesh;
}

function context() {
    const buildingsGroup = new THREE.Group();
    const mesh = aggregate();
    buildingsGroup.add(mesh);
    const ownMesh = new THREE.Mesh(new THREE.BufferGeometry());
    ownMesh.userData.objectId = 7;
    buildingsGroup.add(ownMesh);
    const grid = () => createMutableBoundsGrid({ cellM: 64, boundsOf: footprint => footprint });
    const c = load(['rangeBelongsTo', 'exteriorOwnsRange', 'exteriorOwnsFootprint', 'footprintExteriorHidden',
        'blankBuildingRanges', 'restoreBlankedRanges', 'setBuildingExteriorHidden', 'setPlannedTileHidden', 'setExteriorHidden',
        'buildingExteriorBaseY', 'getBuildingFootprintsNear', 'getLandmarkSupportYNear', 'registerLandmarkWalkSurfaces'], {
        livePlotOwner: null, isLivePlanTile, isProposalBuildingTileKey, livePlanMeshesVisible: true, proposalBuildingMeshesVisible: true,
        overtureTileScope: tileKey => String(tileKey ?? 'radius'),
        hiddenBuildingExteriors: new Map(),
        overtureAggregates: new Map([['bucket', { mesh }]]),
        buildingsGroup,
        closeFacadeDetails: new Map(),
        overlayOwnersByKey: new Map(),
        removeCloseFacadeDetail() {},
        buildingFootprints: new Map(),
        buildingFootprintIndex: grid(),
        authoritativeBuildingFootprints: new Map(),
        authoritativeBuildingFootprintIndex: grid(),
        footprintMatchesRenderedBounds: () => true,
        landmarkWallFootprint,
        landmarkSupportY,
        Number, Math, String, Array,
    });
    // Building 7's outline: a 4 m square whose west wall's outward side was
    // read the wrong way round from its mesh (it points into the building).
    const outline = {
        objectId: 7, minX: 0, maxX: 4, minZ: 0, maxZ: 4,
        segments: [{ ax: 0, az: 0, bx: 0, bz: 4, normalX: 1, normalZ: 0 }],
    };
    c.buildingFootprints.set(7, outline);
    c.buildingFootprintIndex.set(7, outline);
    return { c, mesh, ownMesh };
}

test('entering a shared model never collapses the source of the next publication', () => {
    const { c } = context();
    Object.assign(c, { aggregateGate: { noteCommitted() {} }, publishGeometryMemory() {} });
    load(['commitOvertureAggregate'], c);
    const batch = createGeometryBatcher();
    const points = x => Float32Array.of(x, 0, 0, x + 1, 0, 0, x, 1, 0);
    for (const id of [7, 8]) batch.addPart('shared', id, {
        ownerObjectId: String(id), attributes: { position: points(id) },
    });
    function publish() {
        const job = batch.beginAssembly('shared', { shareSourceStorage: true });
        job.step(Infinity);
        const output = job.result();
        const mesh = new THREE.Mesh(new THREE.BufferGeometry());
        mesh.geometry.setAttribute('position', new THREE.BufferAttribute(output.attributes.position, 3));
        mesh.userData.ownerRanges = output.ranges;
        c.commitOvertureAggregate('shared', mesh, output);
        return mesh.geometry.attributes.position;
    }
    const first = publish(), original = first.array;
    c.setBuildingExteriorHidden(7, true);
    assert.notEqual(first.array, original);
    assert.deepEqual(original.slice(0, 9), points(7));
    assert.notDeepEqual(first.array, original);
    const next = publish();
    assert.deepEqual(next.array, first.array);
    assert.deepEqual(batch.assemble('shared').attributes.position, original);
    c.setBuildingExteriorHidden(7, false);
    assert.deepEqual(next.array, original);
    assert.deepEqual(first.array, original);
});

test('a plan hides only the matching ranges, including late arrivals, then restores them immediately', () => {
    const { c, mesh, ownMesh } = context();
    const calls = [];
    let showing = true;
    const footprint = { objectId: 7, minX: 2, maxX: 8, minZ: 2, maxZ: 8, outline: {},
        replacedByPlan: false, syncVisibility: id => calls.push(id) };
    c.authoritativeBuildingFootprintIndex.set(7, footprint);
    Object.assign(c, {
        anchorLat: 45, anchorLon: 16, geoToLocal, livePlotRestores: new WeakMap(),
        streamedBuildingTiles: new Map([['0_0', { features: [7, 8].map(object_id => ({ properties: { object_id } })) }]]),
        isFeatureMaskedByProposalBuildings: f => showing && (f.geometry === footprint.outline || f.properties?.object_id === 7),
    });
    load(['collectLivePlotOwners', 'syncLivePlotMesh', 'refreshPlannedBuildingPlots'], c);
    const plots = [{ aabb: { minLon: 16.00001, maxLon: 16.0001, minLat: 44.9999, maxLat: 44.99999 } }];
    const original = mesh.geometry.attributes.position.array.slice();
    c.refreshPlannedBuildingPlots(plots, true);
    assert.equal(footprint.replacedByPlan, true);
    assert.equal(ownMesh.visible, false);
    assert.equal(c.footprintExteriorHidden({ objectId: 7 }), true);
    const later = aggregate();
    c.buildingsGroup.add(later);
    c.syncLivePlotMesh(later);
    for (const item of [mesh, later]) {
        const positions = item.geometry.attributes.position.array;
        assert.ok(positions.slice(0, 18).every(value => value === 0));
        assert.deepEqual(positions.slice(18), original.slice(18));
    }
    showing = false;
    c.refreshPlannedBuildingPlots(plots, false);
    assert.equal(footprint.replacedByPlan, false);
    assert.equal(ownMesh.visible, true);
    assert.equal(c.footprintExteriorHidden({ objectId: 7 }), false);
    assert.deepEqual(calls, [7, 7]);
    for (const item of [mesh, later]) assert.deepEqual(item.geometry.attributes.position.array, original);
});

test('switching off live plans removes only their exterior walls and walkable floors', () => {
    const { c } = context();
    const live = { tileKey: 'proposal|live|planned|2' };
    assert.equal(c.footprintExteriorHidden(live), false);
    c.livePlanMeshesVisible = false;
    assert.equal(c.footprintExteriorHidden(live), true);
    assert.equal(c.footprintExteriorHidden({ tileKey: 'proposal|0|1' }), false);
    assert.equal(c.footprintExteriorHidden({ tileKey: '0_1' }), false);
    c.livePlanMeshesVisible = true;
    assert.equal(c.footprintExteriorHidden(live), false);
});

function checkBatchedOwners(tile, features) {
    const { c } = context();
    const batcher = createGeometryBatcher();
    let bucket;
    Object.assign(c, {
        buildingEntityMetadata, isProposalBuildingObjectId, tileVisualReplacements: new Map(), OVERTURE_REGION_TILES: 2,
        buildingsGroup: new THREE.Group(), isShared: () => false, facadeOverlayBindings: new Map(),
        passageBaseMaterialByMesh: new Map(), overtureMaterialExcluded: () => false,
        overtureColorFamilyFor: () => null, overtureMaterialIds: new Map(), nextOvertureMaterialId: 0,
        retainBuildingFacadeMaterial: () => null,
        publishBuildingAggregatePart({ bucketKey, ownerKey, part }) {
            bucket = bucketKey;
            batcher.addPart(bucketKey, ownerKey, part);
        },
    });
    load(['overtureRegionForScope', 'captureBuildingMeshesForBatching'], c);
    const material = new THREE.MeshBasicMaterial();
    for (const [i, feature] of features.entries()) {
        const geometry = new THREE.BufferGeometry();
        geometry.setAttribute('position', new THREE.Float32BufferAttribute([0, 0, 0, 1, 0, 0, 0, 3, 1], 3));
        const mesh = new THREE.Mesh(geometry, material);
        mesh.position.y = i ? 8 : 5;
        c.buildingsGroup.add(mesh);
        c.captureBuildingMeshesForBatching(feature, tile, 0);
    }
    const job = batcher.beginAssembly(bucket, { includeOwnerBounds: true, includeBounds: true });
    job.step(Infinity);
    const { attributes, ranges } = job.result();
    const mesh = new THREE.Mesh(new THREE.BufferGeometry(), material);
    mesh.geometry.setAttribute('position', new THREE.BufferAttribute(attributes.position, 3));
    mesh.userData.ownerRanges = ranges;
    c.overtureAggregates.set(bucket, { mesh });
    const ids = features.map(feature => feature.properties.object_id);
    assert.deepEqual(ids.map(id => c.buildingExteriorBaseY({ objectIds: [id] })), [5, 8]);
    assert.equal(ranges[0].entity, null, 'no invented survey identity');
    const before = attributes.position.slice();
    assert.equal(c.setBuildingExteriorHidden(ids[0], true), 1);
    assert.deepEqual([...attributes.position.slice(0, 9)], [0, 5, 0, 0, 5, 0, 0, 5, 0]);
    assert.deepEqual(attributes.position.slice(9), before.slice(9));
    c.setBuildingExteriorHidden(ids[0], false);
    assert.deepEqual(attributes.position, before);
}

test('two planned outlines in one batch keep distinct floors and can be hidden and restored independently', () => {
    const outlines = [0, .0002].map(x => ({
        ring: [[x, 0], [x + .0001, 0], [x, .0001], [x, 0]], heightM: 8,
    }));
    const [[tile, features]] = proposalBuildingFeaturesByTile(outlines, { anchorLat: 0, anchorLon: 0 });
    checkBatchedOwners(tile, features);
});

test('model parts sharing the same finish and child index keep distinct owners without survey metadata', () => {
    checkBatchedOwners('0_0', [105, 107].map(id => ({
        properties: { source: 'model', object_id: id, material: { kind: 'stone' } },
    })));
});

test('hiding a building collapses only its own triangles and switches off its own meshes; showing restores them', () => {
    const { c, mesh, ownMesh } = context();
    const before = mesh.geometry.attributes.position.array.slice();
    assert.equal(c.setBuildingExteriorHidden('7', true), 2, 'one aggregate range and one mesh');
    const after = mesh.geometry.attributes.position.array;
    for (let i = 3; i < 18; i += 3) {
        assert.deepEqual([...after.slice(i, i + 3)], [...after.slice(0, 3)], 'building 7 collapses to a point');
    }
    assert.deepEqual([...after.slice(18)], [...before.slice(18)], 'building 8 is untouched');
    assert.equal(ownMesh.visible, false);
    assert.equal(c.setBuildingExteriorHidden('7', false), 2);
    assert.deepEqual([...mesh.geometry.attributes.position.array], [...before]);
    assert.equal(ownMesh.visible, true);
    assert.equal(c.setBuildingExteriorHidden('7', false), 0, 'showing twice is a no-op');
});

test('an entered building\'s outline does not shut the player in; its interior walls do the blocking', () => {
    const { c } = context();
    const walkOut = () => resolveWalkAgainstBuildingWalls(1, 2, -2, 2, 0,
        c.getBuildingFootprintsNear(1, 2, 6, { minY: -1, maxY: 3 }));
    assert.equal(walkOut().blocked, true, 'outside, the wrongly-faced outline wall holds');
    c.setBuildingExteriorHidden('7', true);
    assert.equal(walkOut().blocked, false, 'inside, the hidden outline is no wall');
    // The interior's own west wall at x = 0, solid from y -1 to 4.
    const wall = buildLandmarkWalkIndex(new Float32Array([
        0, -1, 0, 0, -1, 4, 0, 4, 4, 0, -1, 0, 0, 4, 4, 0, 4, 0,
    ]));
    c.registerLandmarkWalkSurfaces('interior:7', wall, null);
    assert.equal(walkOut().blocked, true, 'the interior wall holds');
    c.setBuildingExteriorHidden('7', false);
});

test('a planned building\'s model, whose batched parts carry no object id, is hidden by its tile with its floors and walls', () => {
    const { c, mesh } = context();
    // Building 8's triangles are the model drawn as tile 's' (its parts' owner keys start 's|'
    // in the real batcher); here a model tile 'm' owns them instead, without an entity.
    mesh.userData.ownerRanges[1] = { ownerKey: 'm|i0', entity: null, start: 6, count: 3, bounds: { minY: 5.3 } };
    const before = mesh.geometry.attributes.position.array.slice();
    assert.equal(c.buildingExteriorBaseY({ tileKey: 'm' }), 5.3, 'the model stands where its lowest part does');
    assert.equal(c.buildingExteriorBaseY({ objectIds: ['7'] }), 2);
    assert.equal(c.buildingExteriorBaseY({ tileKey: 'elsewhere' }), null);
    // The model's balcony floor at y 5.3 with its facade wall at x = 10, registered under its
    // stated key on tile 'm'.
    const model = buildLandmarkWalkIndex(new Float32Array([
        10, 5.3, 0, 12, 5.3, 2, 10, 5.3, 2, 10, 5.3, 0, 12, 5.3, 0, 12, 5.3, 2,
        10, 5.3, 0, 10, 5.3, 2, 10, 8, 2, 10, 5.3, 0, 10, 8, 2, 10, 8, 0,
    ]));
    c.registerLandmarkWalkSurfaces('planned:m-part', model, 'm', 'model:part');
    const near = () => c.getBuildingFootprintsNear(11, 1, 4, { minY: 5, maxY: 8 }).filter(f => f.objectId === 'planned:m-part').length;
    assert.equal(near(), 1);
    assert.ok(Math.abs(c.getLandmarkSupportYNear(11, 1, 5.8) - 5.3) < 1e-6, 'its balcony carries the walker');
    assert.equal(c.setPlannedTileHidden('m', true), 1, 'one aggregate range');
    assert.deepEqual([...mesh.geometry.attributes.position.array.slice(0, 18)], [...before.slice(0, 18)], 'building 7 is untouched');
    const collapsed = mesh.geometry.attributes.position.array;
    for (let i = 21; i < 27; i += 3) assert.deepEqual([...collapsed.slice(i, i + 3)], [...collapsed.slice(18, 21)], 'the model collapses to a point');
    assert.equal(near(), 0, 'its walls are gone with it');
    assert.equal(c.getLandmarkSupportYNear(11, 1, 5.8), null, 'and its floors');
    c.setPlannedTileHidden('m', false);
    assert.deepEqual([...mesh.geometry.attributes.position.array], [...before]);
    assert.equal(near(), 1);
});
