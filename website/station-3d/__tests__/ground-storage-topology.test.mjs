// Ground cutting decides its topology on the coordinates it stores. These cases
// each failed a whole ground generation on Float32 storage before that rule.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createSurfaceOpeningReadSteps } from '../core/surface-opening-read.js';
import { clipReceiverOpeningsSteps } from '../core/receiver-opening-geometry.js';
import { createReceiverFootprintSteps } from '../core/receiver-footprint.js';
import { createSurfaceOpeningTopologySteps } from '../core/surface-opening-topology.js';
import { clipReceiverGeometrySteps } from '../core/terrain-receiver-topology.js';

const drain = steps => { for (;;) { const next = steps.next(); if (next.done) return next.value; } };
const fixture = name => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'));

// Planner proposal 42 on zagreb.lol (2026-12-18): a tram tunnel portal's
// entrance openings cut a road carriageway. One clipped face had two vertices
// 0.03 µm apart that stored as one Float32 point, and the generation failed.
test('portal openings through a road receiver store every face they accept', () => {
    const f = fixture('ground-portal-42-road-openings.json');
    const geometry = { positions: new Float32Array(f.geometry.positions), indices: new Uint32Array(f.geometry.indices),
        uvs: new Float32Array(f.geometry.uvs), normals: new Float32Array(f.geometry.normals) };
    const read = drain(createSurfaceOpeningReadSteps({ ...f.read }));
    const clipped = drain(clipReceiverOpeningsSteps({ geometry, openingRead: read, claim: f.claim, bounds: f.bounds,
        maxVertices: f.maxVertices, maxTriangles: f.maxTriangles }));
    assert.notEqual(clipped, geometry);
    const source = drain(createReceiverFootprintSteps({ positions: geometry.positions, indices: geometry.indices, maxTriangles: 4096 }));
    const cut = drain(createReceiverFootprintSteps({ ...clipped, maxTriangles: 65536 }));
    assert.ok(cut.area > 0 && cut.area < source.area, `cut ${cut.area} m² of ${source.area} m²`);
});

const storedFaces = receiver => {
    const P = receiver.positions, I = receiver.indices, faces = [];
    for (let i = 0; i < I.length; i += 3) faces.push([0, 1, 2].map(k => [P[I[i + k] * 3], P[I[i + k] * 3 + 1], P[I[i + k] * 3 + 2]]));
    return faces;
};
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];

// Codex 2026-12-18: two cuts cross one shared edge 0.2 grid units apart and
// round to (1,0,0) and (1,1,0), the same point in both faces' projection. The
// edge's faces must agree on one stored point instead of failing as a seam.
test('two cut points on one edge that share a projected grid point are stored once', () => {
    const u = 2 ** -24, A = [0, 0, 0], B = [8 * u, 6 * u, 0];
    const geometry = { positions: new Float32Array([...A, ...B, 0, 0, 1, 0, 0, -1]), indices: new Uint32Array([0, 1, 2, 1, 0, 3]) };
    const ring = [{ x: -2, z: -2 }, { x: 2, z: -2 }, { x: 2, z: 2 }, { x: -2, z: 2 }];
    const topology = drain(createSurfaceOpeningTopologySteps({ regions: [{ ring, minY: .45 * u, maxY: .6 * u }],
        limits: { maxRegions: 4, maxSourceVertices: 64, maxCandidates: 4, maxFragments: 64 } }));
    const receiver = drain(clipReceiverGeometrySteps({ geometry, topology, maxVertices: 64, maxTriangles: 64 }));
    assert.equal(receiver.topology.changedTriangles, 2);
    for (const [face, [a0, b0, c0]] of [[A, B, [0, 0, 1]], [B, A, [0, 0, -1]]].entries()) {
        const sourceNormal = cross(sub(b0, a0), sub(c0, a0)), source = face;
        for (let at = receiver.sourceTriangleOffsets[face]; at < receiver.sourceTriangleOffsets[face + 1]; at += 3) {
            const [a, b, c] = [0, 1, 2].map(k => { const i = receiver.indices[at + k]; return [...receiver.positions.subarray(i * 3, i * 3 + 3)]; });
            const n = cross(sub(b, a), sub(c, a));
            assert.ok(n[1] * sourceNormal[1] > 0, `face ${source} keeps its orientation in its projection`);
        }
    }
    // Both faces use the same stored points along the shared edge.
    const onEdge = face => new Set(storedFaces({ positions: receiver.positions,
        indices: receiver.indices.subarray(receiver.sourceTriangleOffsets[face], receiver.sourceTriangleOffsets[face + 1]) })
        .flat().filter(p => p[2] === 0).map(p => p.join(',')));
    assert.deepEqual([...onEdge(0)].sort(), [...onEdge(1)].sort());
});
