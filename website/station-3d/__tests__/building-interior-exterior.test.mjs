// While the player is inside a building (world/building-interiors.js), its
// outside is hidden in the shared regional aggregates and its outline walls
// stop blocking, so the interior's own walls and door are the only ones;
// leaving restores both exactly. Runs the real functions from world/buildings.js.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import * as THREE from 'three';
import { createMutableBoundsGrid } from '../core/bounds-grid.js';
import { buildLandmarkWalkIndex, landmarkWallFootprint } from '../core/landmark-walk-surfaces.js';
import { resolveWalkAgainstBuildingWalls } from '../core/walk-building-collision.js';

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
        { ownerKey: 's|gdi:building:7', entity: entity(7), start: 0, count: 6 },
        { ownerKey: 's|gdi:building:8', entity: entity(8), start: 6, count: 3 },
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
    const c = load(['rangeBelongsTo', 'blankBuildingRanges', 'restoreBlankedRanges', 'setBuildingExteriorHidden',
        'getBuildingFootprintsNear', 'registerLandmarkWalkSurfaces'], {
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
