// Terrain cuts too thin for the receiver's Float32 grid: they store as
// nothing, never as a failed generation.
import test from 'node:test';
import assert from 'node:assert/strict';

import { createTerrainCutoutTopologySteps } from '../core/terrain-cutout-topology.js';
import { clipReceiverGeometrySteps } from '../core/terrain-receiver-topology.js';

const limits = Object.freeze({
    maxSources: 16,
    maxSourceVertices: 128,
    maxIndexEntries: 256,
    maxCellCandidates: 32,
    maxOperandVertices: 256,
    maxIntersections: 256,
    maxOutputTriangles: 256,
});

function complete(generator) {
    let step = generator.next();
    while (!step.done) step = generator.next();
    return step.value;
}

test('a remote cut preserves thin uncut faces at their original precision', () => {
    const ring = [{ x: 999, z: -1 }, { x: 1001, z: -1 }, { x: 1001, z: 1 }, { x: 999, z: 1 }];
    const topology = complete(createTerrainCutoutTopologySteps({ layers: [{ operation: 'subtract', regions: [{ ring }] }], limits }));
    const cut = face => complete(clipReceiverGeometrySteps({
        geometry: { positions: new Float32Array([...face, 1000, 0, 0, 1000, 0, 10, 1010, 0, 0]),
            indices: new Uint32Array([0, 1, 2, 3, 4, 5]) },
        topology, maxVertices: 128, maxTriangles: 128,
    }));
    const unit = 2 ** -14;
    for (const face of [
        [0, 0, 0, 0, 0, 1, .00002, 0, 0],
        [0, 0, 0, unit, 0, .51 * unit, 2 * unit, 0, 1.49 * unit],
    ]) {
        const result = cut(face);
        assert.equal(result.topology.changedTriangles, 1);
        assert.deepEqual(result.positions.slice(0, 9), new Float32Array(face));
        assert.deepEqual([...result.indices.slice(0, 3)], [0, 1, 2]);
    }
    // Coincident corners in the original input still preserve connectivity.
    assert.equal(cut([0, 0, 0, 0, 0, 1, 0, 0, 0]).topology.degenerateSourceTriangles, 1);
});

test('a snapped corner shared across a UV split still checks its uncut neighbour', () => {
    const ring = [{ x: 999, z: -1 }, { x: 1001, z: -1 }, { x: 1001, z: 1 }, { x: 999, z: 1 }];
    const topology = complete(createTerrainCutoutTopologySteps({ layers: [{ operation: 'subtract', regions: [{ ring }] }], limits }));
    const cut = x => complete(clipReceiverGeometrySteps({
        geometry: {
            positions: new Float32Array([x, 0, 0, x, 0, 1, .00002, 0, 0, .00002, 0, 0, 1000, 0, 10, 1010, 0, 0]),
            indices: new Uint32Array([0, 1, 2, 3, 4, 5]),
            topologyVertexIds: new Uint32Array([0, 1, 2, 2, 4, 5]),
        },
        topology, maxVertices: 128, maxTriangles: 128,
    }));
    const result = cut(-1);
    assert.equal(result.positions[6], 0);
    assert.equal(result.positions[9], result.positions[6]);
    for (const x of [0, .00001]) {
        assert.throws(() => cut(x), error => error.code === 'ground-topology-precision' && error.details.sourceTriangle === 0);
    }
});

test('a densified-edge sliver leaves the receiver whole', () => {
    // Three almost collinear points of a densified road edge (captured
    // 2026-09): its area is far below one grid cell of a 400 m tile.
    const ring = [
        { x: 2678.1632784448675, z: 1695.30124944512 },
        { x: 2676.922174318891, z: 1692.4546918279325 },
        { x: 2677.5427187524847, z: 1693.8779706365262 },
    ];
    const topology = complete(createTerrainCutoutTopologySteps({
        layers: [{ operation: 'subtract', regions: [{ ring }] }],
        limits,
        now: () => 0,
    }));
    const geometry = { positions: new Float32Array([270, 0, 85, 285, 0, 85, 277.5, 0, 105]), indices: new Uint32Array([0, 2, 1]) };
    const result = complete(clipReceiverGeometrySteps({ geometry, topology, originX: 2400, originZ: 1600,
        maxVertices: 64, maxTriangles: 64, now: () => 0 }));
    let area = 0;
    for (let i = 0; i < result.indices.length; i += 3) {
        const [a, b, c] = Array.from(result.indices.subarray(i, i + 3), n => [result.positions[n * 3], result.positions[n * 3 + 2]]);
        const twice = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
        assert.ok(twice < 0, 'every stored face faces upward');
        area -= twice / 2;
    }
    assert.ok(Math.abs(area - 150) < 1e-6, `the receiver keeps its ${area} m²`);
});
