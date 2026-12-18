import test from 'node:test';
import assert from 'node:assert/strict';

import { createTerrainCutoutTopologySteps, triangulateReceiverPolygonsSteps } from '../core/terrain-cutout-topology.js';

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

test('receiver storage discards an unrepresentable densified-edge sliver', () => {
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
    const stored = complete(topology.prepareReceiverStorageSteps({
        bounds: { minX: 2400, minZ: 1600, maxX: 2800, maxZ: 2000 },
        storageOrigin: { x: 2400, z: 1600 },
        now: () => 0,
    }));
    const result = complete(stored.clipTriangleSteps(
        { x: 2670, y: 0, z: 1685 },
        { x: 2685, y: 0, z: 1685 },
        { x: 2677.5, y: 0, z: 1705 },
        { storageOrigin: { x: 2400, z: 1600 }, now: () => 0 },
    ));

    assert.equal(result.unchanged, true);
    assert.equal(result.triangles, null);
});

// Captured from a surface opening at a tram tunnel ramp (planner proposal 42,
// zagreb.lol, 2026-12-18): a volume clip's convex pieces, several of them
// zero-width slivers, in a receiver whose coordinate scale is 81.8 m. The
// union rounds intersections onto the Boolean lattice and returned a ring with
// a one-unit notch whose last edge crossed it. The roundoff pass kept it (its
// tolerance, 32 ulps of 81.8 m, is finer than one lattice unit), earcut dropped
// the notch, and the boundary proof rejected the whole ground generation.
const LATTICE_NOTCH_PIECES = [[[0.44416872337517077,2.1099286939293123],[0.3562401099662651,2.1065896484697006],[0.4432945991498798,2.13294741096999]],[[0.43607377076813236,1.7512086447733708],[0.4523119679192149,1.8954888734453164],[0.4523119679192149,1.895488873445295]],[[0.4765849064061456,2.111159682393378],[0.44416872337517077,2.1099286939293123],[0.4432945991498798,2.13294741096999],[0.4802979590809855,2.1441510350670683]],[[0.7365272135271539,2.1210308625100325],[0.4765849064061456,2.111159682393378],[0.4802979590809855,2.1441510350670683],[0.7327466675034913,2.2205857274362373]],[[0.4841378332350814,2.11144650104157],[0.7365272135271539,2.1210308625100325],[0.7365272135271539,2.121030862509876],[0.4841378332350814,2.111446501041563]],[[1.0288779406182016,2.132132736292064],[0.7365272135271539,2.1210308625098833],[0.7327466675034913,2.2205857274362373],[1.022191049971056,2.3082217168225014]],[[0.9753346759833619,1.3695276312232778],[0.9167555853256033,0.8490385327812788],[0.9167555853256033,0.8490385327812859]],[[1.3212362861175677,2.1432348993795145],[1.0288779406182016,2.132132736292064],[1.022191049971056,2.3082217168225014],[1.3116429751100895,2.3958599899272173]],[[1.240300312106882,1.137305006476545],[1.1718519923790467,0.529125469631893],[1.1718519923790467,0.5291254696319001]],[[1.3212362861175677,2.1432348993795216],[1.3116429751100895,2.3958599899272173],[1.6010950434636868,2.4834983063934644],[1.6135947762695366,2.1543370679600855]],[[1.5534723879747077,0.050540329505992077],[1.6301958496273983,0.053453864888219016],[1.5937728881835938,0]],[[1.6135947762695366,2.1543370679600855],[1.6010950434636868,2.4834983063934644],[1.8905469686027203,2.57113657949818],[1.9059531217689027,2.165439231047543]],[[1.7820386446775842,0.777636521906139],[1.9140963307121837,1.9510003480548193],[1.9140963307121837,1.9510003480547766]],[[1.9059531217689027,2.165439231047543],[1.8905469686027203,2.57113657949818],[3.723968505859375,3.1262474060058594],[3.1001841290896692,2.2107895609132058]],[[2.2436385853981875,2.1782626689523923],[2.2307277193149417,2.177772385219903],[3.1001841290896692,2.2107895609132058],[3.100184129089655,2.2107895609131916]]];

test('receiver union does not hand triangulation a one-lattice-unit notch', () => {
    const polygons = LATTICE_NOTCH_PIECES.map(ring => [ring]);
    const triangles = complete(triangulateReceiverPolygonsSteps({
        polygons,
        limits: { maxOperandVertices: 65536, maxIntersections: 65536, maxOutputTriangles: 16384 },
        coordinateScale: 81.78741455078125,
        now: () => 0,
    }));
    const area = triangles.reduce((sum, [a, b, c]) => sum
        + Math.abs((b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])) / 2, 0);
    const pieces = polygons.reduce((sum, [ring]) => {
        let twice = 0;
        for (let i = 0; i < ring.length; i++) {
            const p = ring[i], q = ring[(i + 1) % ring.length];
            twice += p[0] * q[1] - p[1] * q[0];
        }
        return sum + Math.abs(twice) / 2;
    }, 0);
    assert.ok(triangles.length > 0);
    assert.ok(Math.abs(area - pieces) < 1e-9, `triangles cover ${area} m², the pieces ${pieces} m²`);
});
