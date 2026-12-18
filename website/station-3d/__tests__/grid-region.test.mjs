// The exact grid region builder: whatever it accepts is stored as is, so it
// must reproduce the filled region of its rings exactly, holes included.
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildGridRegionSteps, segmentMeetsPixel } from '../core/grid-region.js';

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
