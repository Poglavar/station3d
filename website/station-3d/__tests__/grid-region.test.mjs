// The exact grid region builder: whatever it accepts is stored as is, so it
// must reproduce the filled region of its rings exactly, holes included.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { orient2d } from 'robust-predicates';
import { buildGridRegionSteps, segmentMeetsPixel, withoutSpikes } from '../core/grid-region.js';

const drain = steps => { for (;;) { const next = steps.next(); if (next.done) return next.value; } };
const area = triangles => triangles.reduce((sum, [a, b, c]) => sum + ((b[0]-a[0])*(c[1]-a[1]) - (b[1]-a[1])*(c[0]-a[0])) / 2, 0);
const ringArea = ring => ring.reduce((sum, p, i) => { const q = ring[(i + 1) % ring.length]; return sum + (p[0]*q[1] - p[1]*q[0]) / 2; }, 0);
// Sutherland–Hodgman, a double-precision reference for two convex rings.
function convexIntersection(subject, clip) {
    const sign = Math.sign(ringArea(clip));
    let out = subject;
    for (let i = 0; i < clip.length; i++) {
        const a = clip[i], b = clip[(i + 1) % clip.length], input = out; out = [];
        const side = p => sign * ((b[0]-a[0])*(p[1]-a[1]) - (b[1]-a[1])*(p[0]-a[0]));
        for (let j = 0; j < input.length; j++) {
            const p = input[j], q = input[(j + 1) % input.length], sp = side(p), sq = side(q);
            if (sp >= 0) out.push(p);
            if (sp * sq < 0) { const t = sp / (sp - sq); out.push([p[0] + (q[0]-p[0])*t, p[1] + (q[1]-p[1])*t]); }
        }
    }
    return out;
}
const integer = triangles => triangles.every(face => face.every(p => Number.isInteger(p[0]) && Number.isInteger(p[1])));

test('a pixel is met by segments touching its closed square only', () => {
    assert.equal(segmentMeetsPixel([0, 0], [4, 0], [2, 0]), true);
    assert.equal(segmentMeetsPixel([0, .5], [4, .5], [2, 0]), true);
    assert.equal(segmentMeetsPixel([0, .51], [4, .51], [2, 0]), false);
    assert.equal(segmentMeetsPixel([1, 1.6], [3, -1.6], [2, 0]), true);
});

test('a triangle with a hole one unit wide keeps its hole', () => {
    // Codex 2026-12-18: Clipper64 NonZero union filled this hole outright.
    const rings = [[[-100, -100], [100, -100], [100, 200], [-100, 200]], [[0, 0], [0, 100], [1, 0]]];
    const { triangles } = drain(buildGridRegionSteps({ rings }));
    assert.ok(integer(triangles) && triangles.every(face => area([face]) > 0));
    assert.equal(area(triangles), 200 * 300 - 50);
});

test('snap rounding never crosses edges where the integer Boolean did', () => {
    // Codex 2026-12-18: Clipper64's difference of these integer triangles
    // returned a self-crossing ring. Here B's reversed ring subtracts under
    // NonZero only where it is not covered twice; use explicit pieces instead:
    // the region A ∪ B must come out as one simple, exactly bounded patch.
    const A = [[60000, 200000], [10000, 200000], [100000, 100000]];
    const B = [[99998, 100002], [200000, 90000], [110000, 200000]];
    const { triangles } = drain(buildGridRegionSteps({ rings: [A, B] }));
    assert.ok(integer(triangles) && triangles.every(face => area([face]) > 0));
    // Snap rounding moves each edge by at most half a unit: the union area
    // changes by at most half a unit per unit of perimeter.
    const exact = Math.abs(ringArea(A)) + Math.abs(ringArea(B)) - Math.abs(ringArea(convexIntersection(A, B)));
    const perimeter = [A, B].flatMap(r => r.map((p, i) => Math.hypot(r[(i+1)%3][0]-p[0], r[(i+1)%3][1]-p[1]))).reduce((s, v) => s + v);
    assert.ok(Math.abs(area(triangles) - exact) <= perimeter / 2, `${area(triangles)} vs ${exact}`);
});

test('the captured one-lattice-unit notch triangulates on a coarse grid', () => {
    // Proposal 42, 2026-12-18: an 8-point ring whose notch crossed the next
    // edge. At grid resolution it is a plain polygon.
    const notch = [[0, 0], [10.4, 0], [10.4, 3.2], [5.2, 3.2], [5.2000000001, 3.1999999], [5.19999, 3.2000001], [0, 3.2]];
    const { triangles } = drain(buildGridRegionSteps({ rings: [notch] }));
    assert.ok(integer(triangles) && triangles.every(face => area([face]) > 0));
    assert.equal(area(triangles), 10 * 3);
});

test('internal partition edges with T junctions cancel', () => {
    const rings = [[[0, 0], [10, 0], [10, 10], [0, 10]], [[10, 0], [20, 0], [20, 10], [10, 10], [10, 5]]];
    const { triangles } = drain(buildGridRegionSteps({ rings }));
    assert.equal(area(triangles), 200);
});

test('a fixed route is followed exactly', () => {
    const rings = [[[0, 0], [10, 0], [10, 10]]];
    const route = [[0, 0], [4, 1], [10, 0]];
    const { triangles } = drain(buildGridRegionSteps({ rings, fixedRoute: (r, e) => e === 0 ? route : null }));
    assert.equal(area(triangles), 50 - 5);
    const edges = new Set(triangles.flatMap(([a, b, c]) => [[a, b], [b, c], [c, a]].map(([p, q]) => `${p}>${q}`)));
    assert.ok(edges.has('0,0>4,1') && edges.has('4,1>10,0'));
});

// Captured from a surface opening at a tram tunnel ramp (planner proposal 42,
// zagreb.lol, 2026-12-18): a volume clip's convex pieces in metres, several of
// them zero-width slivers, in a receiver whose coordinates reach 81.8 m. On
// the 2^-40 m Boolean lattice their union had a one-unit notch whose last edge
// crossed it, earcut dropped the notch and the whole ground generation failed.
// On that receiver's Float32 grid (2^-17 m) the same region is a plain one.
const LATTICE_NOTCH_PIECES = [[[0.44416872337517077,2.1099286939293123],[0.3562401099662651,2.1065896484697006],[0.4432945991498798,2.13294741096999]],[[0.43607377076813236,1.7512086447733708],[0.4523119679192149,1.8954888734453164],[0.4523119679192149,1.895488873445295]],[[0.4765849064061456,2.111159682393378],[0.44416872337517077,2.1099286939293123],[0.4432945991498798,2.13294741096999],[0.4802979590809855,2.1441510350670683]],[[0.7365272135271539,2.1210308625100325],[0.4765849064061456,2.111159682393378],[0.4802979590809855,2.1441510350670683],[0.7327466675034913,2.2205857274362373]],[[0.4841378332350814,2.11144650104157],[0.7365272135271539,2.1210308625100325],[0.7365272135271539,2.121030862509876],[0.4841378332350814,2.111446501041563]],[[1.0288779406182016,2.132132736292064],[0.7365272135271539,2.1210308625098833],[0.7327466675034913,2.2205857274362373],[1.022191049971056,2.3082217168225014]],[[0.9753346759833619,1.3695276312232778],[0.9167555853256033,0.8490385327812788],[0.9167555853256033,0.8490385327812859]],[[1.3212362861175677,2.1432348993795145],[1.0288779406182016,2.132132736292064],[1.022191049971056,2.3082217168225014],[1.3116429751100895,2.3958599899272173]],[[1.240300312106882,1.137305006476545],[1.1718519923790467,0.529125469631893],[1.1718519923790467,0.5291254696319001]],[[1.3212362861175677,2.1432348993795216],[1.3116429751100895,2.3958599899272173],[1.6010950434636868,2.4834983063934644],[1.6135947762695366,2.1543370679600855]],[[1.5534723879747077,0.050540329505992077],[1.6301958496273983,0.053453864888219016],[1.5937728881835938,0]],[[1.6135947762695366,2.1543370679600855],[1.6010950434636868,2.4834983063934644],[1.8905469686027203,2.57113657949818],[1.9059531217689027,2.165439231047543]],[[1.7820386446775842,0.777636521906139],[1.9140963307121837,1.9510003480548193],[1.9140963307121837,1.9510003480547766]],[[1.9059531217689027,2.165439231047543],[1.8905469686027203,2.57113657949818],[3.723968505859375,3.1262474060058594],[3.1001841290896692,2.2107895609132058]],[[2.2436385853981875,2.1782626689523923],[2.2307277193149417,2.177772385219903],[3.1001841290896692,2.2107895609132058],[3.100184129089655,2.2107895609131916]]];

test('the captured tram ramp pieces triangulate on their receiver grid', () => {
    const unit = 2 ** -17;
    const rings = LATTICE_NOTCH_PIECES.map(ring => {
        const scaled = ring.map(([x, z]) => [x / unit, z / unit]);
        return ringArea(scaled) < 0 ? scaled.reverse() : scaled;
    });
    const { triangles } = drain(buildGridRegionSteps({ rings }));
    assert.ok(triangles.length > 0 && integer(triangles) && triangles.every(face => area([face]) > 0));
    // The pieces only touch, so their union is their sum; snap rounding moves
    // every edge by at most half a unit.
    const exact = rings.reduce((sum, ring) => sum + ringArea(ring), 0);
    const perimeter = rings.flatMap(r => r.map((p, i) => Math.hypot(r[(i+1)%r.length][0]-p[0], r[(i+1)%r.length][1]-p[1]))).reduce((a, b) => a + b);
    assert.ok(Math.abs(area(triangles) - exact) <= perimeter / 2, `${area(triangles)} vs ${exact}`);
});

test('the triangulation proof rejects equal-area overlapping triangles', () => {
    // Run the real proof over deliberately corrupt triangulator output: two
    // copies of half the square have the right total area but cover the
    // wrong ground. Deleting the directed-boundary check makes this fail.
    const source = readFileSync(new URL('../core/grid-region.js', import.meta.url), 'utf8')
        .replace(/^import .*;\n/gm, '').replace(/^export /gm, '');
    const triangulate = runInNewContext(`${source}\ntriangulateSteps`, { earcut: () => [0, 1, 2, 0, 1, 2], orient2d });
    assert.throws(() => drain(triangulate([[[0, 0], [6, 0], [6, 6], [0, 6]]], function* () {})),
        { code: 'ground-grid-triangulation' });
});

test('paths that run back along themselves reach Clipper without their spikes', () => {
    // A sliver of the Grić terrain operands (captured 2026-09) collapsed onto
    // the grid as this path; clipper2-ts 2.0.1-18 never returns from its union.
    const xy = points => points.map(([x, y]) => ({ x, y }));
    assert.deepEqual(withoutSpikes(xy([[10, 0], [5, 0], [0, 0], [0, 10], [0, 0], [5, 0]])), []);
    assert.deepEqual(withoutSpikes(xy([[0, 0], [10, 0], [10, 10], [10, 20], [10, 10], [0, 10]])), xy([[0, 0], [10, 0], [10, 10], [0, 10]]));
    // A turn back across the closing join; collinear points that go on are kept.
    assert.deepEqual(withoutSpikes(xy([[5, 0], [10, 0], [10, 10], [0, 10], [0, 0], [-3, 0]])), xy([[5, 0], [10, 0], [10, 10], [0, 10], [0, 0]]));
    assert.equal(drain(buildGridRegionSteps({ rings: [[[10, 0], [5, 0], [0, 0], [0, 10], [0, 0], [5, 0]], [[20, 20], [30, 20], [30, 30]]] })).triangles.length, 1);
});

test('a fixed route that passes a hot pixel without visiting it is reported, not filled', () => {
    // Proposal 42, km 1+450: a degenerate fragment runs A to B and back. Its
    // way out is the straight chain A-B, its way back another edge's chain
    // through C, 0.17 grid units off A-B. Unreported, the sliver A-B-C
    // survives noding and Clipper drops it, so the fill check fails.
    const A = [-3682221, 545478], B = [-3665413, 658881], C = [-3669674, 630131];
    const routes = [null, [A, B], [B, C, A]];
    const result = drain(buildGridRegionSteps({ rings: [[A, A, B]], fixedRoute: (r, e) => routes[e], extraPixels: [C] }));
    assert.equal(result.triangles, undefined);
    assert.deepEqual(result.missed.map(({ ring, edge, piece, pixel }) => [ring, edge, piece, pixel]), [[0, 1, 0, C]]);
    // Once the chain visits C, both routes coincide and nothing is filled.
    const visited = [null, [A, C, B], [B, C, A]];
    assert.deepEqual(drain(buildGridRegionSteps({ rings: [[A, A, B]], fixedRoute: (r, e) => visited[e], extraPixels: [C] })).triangles, []);
});

test('a hot pixel whose point is already on the route is not reported again', () => {
    // Split, 2026-12-18: the pixel's stored point had been merged into the
    // edge's own corner, which this face sees one pixel away. The receiver
    // lists such a pixel as visited; the fill check still proves the region.
    const A = [-3682221, 545478], B = [-3665413, 658881], C = [-3669674, 630131];
    const routes = [null, [A, B], [B, C, A]];
    const ask = visited => drain(buildGridRegionSteps({ rings: [[A, A, B]], fixedRoute: (r, e) => routes[e], extraPixels: [C], visited }));
    assert.equal(ask(new Set()).missed.length, 1);
    assert.throws(() => ask(new Set([C.join(',')])), { code: 'ground-grid-fill' }, 'an excused pixel never hides a wrong fill');
});
