import test from 'node:test';
import assert from 'node:assert/strict';
import {
    buildExactTerrainPartsSupportSteps,
    sampleTerrainColliderGrid,
    terrainColliderTriangleHasEvidence,
} from '../core/terrain-collider-grid.js';

const grid = { columns: 2, rows: 1, startX: 0, startZ: 0, step: 10,
    sample: (x, z) => x === 20 ? null : x + z };

test('a bounded level edge preserves evidenced road triangles inside the vehicle bubble', () => {
    const heights = sampleTerrainColliderGrid({ ...grid, bounded: true });
    assert.equal(terrainColliderTriangleHasEvidence(heights, 0, 3, 1), true);
    assert.equal(terrainColliderTriangleHasEvidence(heights, 1, 3, 4), true);
    assert.equal(terrainColliderTriangleHasEvidence(heights, 1, 4, 2), false);
    assert.equal(terrainColliderTriangleHasEvidence(heights, 2, 4, 5), false);
    assert.equal(heights[4], 20, 'height comes from terrain even above the car');
});

test('streamed terrain still holds until every sample is published', () => {
    assert.equal(sampleTerrainColliderGrid(grid), null);
    assert.equal(sampleTerrainColliderGrid({ ...grid, bounded: true, sample: () => null }), null);
    assert.ok(sampleTerrainColliderGrid({ ...grid, sample: () => 0 }));
});

test('buildExactTerrainPartsSupportSteps clips non-road embankment without intruding over depressed underpass asphalt', () => {
    // Embankment shelf at z=6..14 (y=115.6) next to a depressed underpass carriageway at z=0..6 (y=109.8)
    const embankment = {
        offsetX: 0,
        offsetZ: 0,
        minRadiusM: 0,
        bounds: { minX: -10, maxX: 10, minZ: 6, maxZ: 14 },
        // Deliberately clockwise winding on one triangle to verify upward rewinding
        positions: new Float32Array([
            -10, 115.6, 6,
             10, 115.6, 6,
             10, 115.6, 14,
            -10, 115.6, 14,
        ]),
        indices: new Uint32Array([0, 1, 2, 0, 2, 3]),
    };
    const outerAsphalt = {
        offsetX: 0,
        offsetZ: 0,
        minRadiusM: 106,
        bounds: { minX: -120, maxX: 120, minZ: 0, maxZ: 6 },
        positions: new Float32Array([
            -5, 109.8, 0,
             5, 109.8, 0,
             5, 109.8, 6,
            110, 109.8, 0,
            120, 109.8, 0,
            120, 109.8, 6,
        ]),
        indices: new Uint32Array([0, 2, 1, 3, 5, 4]),
    };
    const steps = buildExactTerrainPartsSupportSteps({
        parts: [embankment, outerAsphalt],
        bounds: { minX: -140, maxX: 140, minZ: -140, maxZ: 140 },
        centerX: 0,
        centerZ: 0,
        originX: 0,
        originZ: 0,
        limits: { maxTriangles: 1000, maxTrianglesPerMesh: 2, maxMeshes: 8 },
    });
    let next;
    do { next = steps.next(); } while (!next.done);
    const result = next.value;
    assert.ok(result);
    // 2 embankment triangles + 1 outer-ring asphalt triangle (inner asphalt excluded by minRadiusM=106)
    assert.equal(result.triangles, 3);
    assert.equal(result.meshes.length, 2, 'expected 2 chunks at maxTrianglesPerMesh=2');

    // Every emitted triangle has upward-facing normal and ZERO vertices in z < 6 within x=[-10..10]
    for (const mesh of result.meshes) {
        const tx = mesh.translation.x;
        const tz = mesh.translation.z;
        for (let i = 0; i < mesh.indices.length; i += 3) {
            const a = mesh.indices[i] * 3;
            const b = mesh.indices[i + 1] * 3;
            const c = mesh.indices[i + 2] * 3;
            const ax = mesh.vertices[a] + tx, az = mesh.vertices[a + 2] + tz;
            const bx = mesh.vertices[b] + tx, bz = mesh.vertices[b + 2] + tz;
            const cx = mesh.vertices[c] + tx, cz = mesh.vertices[c + 2] + tz;
            const ny = (bz - az) * (cx - ax) - (bx - ax) * (cz - az);
            assert.ok(ny >= 0, `expected upward normalY >= 0, got ${ny}`);
            const mx = (ax + bx + cx) / 3;
            const mz = (az + bz + cz) / 3;
            if (Math.abs(mx) < 20) {
                assert.ok(mz >= 6, `embankment terrain must never intrude into underpass carriageway z<6, got mz=${mz}`);
            }
        }
    }
});
