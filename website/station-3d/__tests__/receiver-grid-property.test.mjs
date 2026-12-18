// Seeded random receivers and cuts through the real terrain receiver path: no
// accepted input may fail the generation, and what is stored must be a clean
// mesh of exactly the cut region (winding, coverage, no overlap, no crack and
// no T-junction), also near-coincident edges, slivers and far origins.
import test from 'node:test';
import assert from 'node:assert/strict';
import { orient2d } from 'robust-predicates';
import { createTerrainCutoutTopologySteps } from '../core/terrain-cutout-topology.js';
import { clipReceiverGeometrySteps } from '../core/terrain-receiver-topology.js';
import { pointInRingNonZero } from '../core/mask-query.js';

const drain = steps => { for (;;) { const next = steps.next(); if (next.done) return next.value; } };
const limits = { maxSources: 64, maxSourceVertices: 4096, maxIndexEntries: 1 << 20, maxCellCandidates: 256,
    maxOperandVertices: 4096, maxIntersections: 4096, maxOutputTriangles: 8192 };
function random(seed) {
    return () => { seed |= 0; seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed);
        t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
}
// A small terrain lattice, n x n cells of size m, wound like the engine's tiles.
function lattice(n, m, height) {
    const positions = [], indices = [];
    for (let z = 0; z <= n; z++) for (let x = 0; x <= n; x++) positions.push(x * m, height(x * m, z * m), z * m);
    for (let z = 0; z < n; z++) for (let x = 0; x < n; x++) {
        const a = z * (n + 1) + x, b = a + 1, c = a + n + 1, d = c + 1;
        indices.push(a, c, b, b, c, d);
    }
    return { positions: new Float32Array(positions), indices: new Uint32Array(indices) };
}
const cross = (a, b, c) => (b.x - a.x) * (c.z - a.z) - (b.z - a.z) * (c.x - a.x);
function segmentDistance(p, a, b) {
    const dx = b.x - a.x, dz = b.z - a.z, t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.z - a.z) * dz) / (dx * dx + dz * dz || 1)));
    return Math.hypot(a.x + t * dx - p.x, a.z + t * dz - p.z);
}
// Cut rings: rectangles, triangles, thin slivers and near-copies of another
// ring's edges, so the Boolean and the grid meet almost-coincident geometry.
function cutRings(rand, size, n) {
    const rings = [], count = 1 + Math.floor(rand() * 4);
    for (let i = 0; i < count; i++) {
        const kind = rand(), cx = rand() * size, cz = rand() * size;
        if (kind < .35) {
            const w = .01 + rand() * size / 3, h = .01 + rand() * size / 3;
            rings.push([{ x: cx, z: cz }, { x: cx + w, z: cz }, { x: cx + w, z: cz + h }, { x: cx, z: cz + h }]);
        } else if (kind < .6) {
            rings.push([0, 1, 2].map(() => ({ x: cx + (rand() - .5) * size / 2, z: cz + (rand() - .5) * size / 2 })));
        } else if (kind < .8) {
            // A sliver: nearly collinear points, micrometres to millimetres wide.
            const angle = rand() * Math.PI, length = rand() * size / 2, width = 10 ** (-6 + rand() * 3);
            const ux = Math.cos(angle), uz = Math.sin(angle);
            rings.push([{ x: cx, z: cz }, { x: cx + ux * length, z: cz + uz * length },
                { x: cx + ux * length / 2 - uz * width, z: cz + uz * length / 2 + ux * width }]);
        } else if (kind < .9) {
            // A thin wedge along a source edge: two corners on a lattice
            // line or diagonal, the third micrometres off it, so cut points
            // and chain points of shared edges crowd one another.
            const along = rand() < .5, cell = size / n, k = Math.floor(rand() * (n + 1)) * cell;
            const s0 = rand() * size, s1 = rand() * size, s2 = (s0 + s1) / 2, off = 10 ** (-7 + rand() * 4) * (rand() < .5 ? -1 : 1);
            const at = (s, d) => along ? { x: k + d, z: s } : { x: s, z: k - s + d };
            rings.push([at(s0, 0), at(s1, 0), at(s2, off)]);
        } else if (rings.length) {
            // A near-copy of an earlier ring, shifted by a few nanometres.
            const shift = (rand() - .5) * 1e-8;
            rings.push(rings[Math.floor(rand() * rings.length)].map(p => ({ x: p.x + shift, z: p.z - shift })));
        }
    }
    return rings;
}

test('random terrain cuts store a clean mesh of exactly the cut region', () => {
    const rand = random(0x5eed42);
    let cases = 0, cut = 0;
    for (let round = 0; round < 120; round++) {
        const n = 1 + Math.floor(rand() * 3), m = [4, 20, 37.5][Math.floor(rand() * 3)], size = n * m;
        const slope = rand() * .3;
        const source = lattice(n, m, (x, z) => slope * x - slope * .5 * z);
        const originX = [0, 2400, -15000.75][Math.floor(rand() * 3)], originZ = [0, 1600, 8000.125][Math.floor(rand() * 3)];
        const rings = cutRings(rand, size, n);
        const world = rings.map(ring => ring.map(p => ({ x: p.x + originX, z: p.z + originZ })));
        const topology = drain(createTerrainCutoutTopologySteps({ layers: world.map(ring => ({ operation: 'subtract', regions: [{ ring }] })), limits }));
        const result = drain(clipReceiverGeometrySteps({ geometry: source, topology, originX, originZ,
            maxVertices: 1 << 16, maxTriangles: 1 << 16 }));
        cases++; if (result.topology?.changedTriangles) cut++;
        const p = result.positions, at = i => ({ x: p[i * 3], z: p[i * 3 + 2] });
        const faces = [];
        for (let i = 0; i < result.indices.length; i += 3) faces.push([0, 1, 2].map(k => result.indices[i + k]));
        const unit = result.topology?.gridUnit ?? 2 ** -20;
        // 1. Every stored face keeps the source's upward winding.
        for (const face of faces) assert.ok(cross(...face.map(at)) < 0, `round ${round}: a stored face lost its winding`);
        // 2. No T-junction: no stored vertex lies inside a stored edge.
        const used = [...new Set(result.indices)];
        for (const face of faces) for (let e = 0; e < 3; e++) {
            const a = at(face[e]), b = at(face[(e + 1) % 3]);
            for (const v of used) {
                if (v === face[e] || v === face[(e + 1) % 3]) continue;
                const q = at(v);
                if (q.x < Math.min(a.x, b.x) || q.x > Math.max(a.x, b.x) || q.z < Math.min(a.z, b.z) || q.z > Math.max(a.z, b.z)) continue;
                if (q.x === a.x && q.z === a.z || q.x === b.x && q.z === b.z) continue;
                assert.notEqual(orient2d(a.x, a.z, b.x, b.z, q.x, q.z), 0, `round ${round}: a T-junction`);
            }
        }
        // 3. No crack: an edge without its opposite lies on the tile's border
        //    or on a cut boundary.
        const directed = new Set(faces.flatMap(f => [0, 1, 2].map(e => `${f[e]}>${f[(e + 1) % 3]}`)));
        const border = [[{ x: 0, z: 0 }, { x: size, z: 0 }], [{ x: size, z: 0 }, { x: size, z: size }],
            [{ x: size, z: size }, { x: 0, z: size }], [{ x: 0, z: size }, { x: 0, z: 0 }]];
        const cutEdges = rings.flatMap(ring => ring.map((a, i) => [a, ring[(i + 1) % ring.length]]));
        for (const key of directed) {
            const [i, j] = key.split('>').map(Number);
            if (directed.has(`${j}>${i}`)) continue;
            const mid = { x: (at(i).x + at(j).x) / 2, z: (at(i).z + at(j).z) / 2 };
            const near = [...border, ...cutEdges].some(([a, b]) => segmentDistance(mid, a, b) <= 4 * unit + 1e-7);
            assert.ok(near, `round ${round}: an open edge inside the stored region`);
        }
        // 4. Coverage and no overlap, away from every boundary.
        for (let s = 0; s < 60; s++) {
            const q = { x: rand() * size, z: rand() * size };
            if ([...border, ...cutEdges].some(([a, b]) => segmentDistance(q, a, b) <= 8 * unit + 1e-6)) continue;
            const expected = !rings.some(ring => pointInRingNonZero(q.x, q.z, ring));
            const hits = faces.filter(face => { const [a, b, c] = face.map(at);
                return cross(a, b, q) <= 0 && cross(b, c, q) <= 0 && cross(c, a, q) <= 0; }).length;
            assert.equal(hits, expected ? 1 : 0, `round ${round}: coverage at ${q.x},${q.z}`);
        }
    }
    assert.ok(cut > cases / 2, `most rounds cut their receiver (${cut}/${cases})`);
});
