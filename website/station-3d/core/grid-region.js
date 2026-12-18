// Exact planar regions on a receiver's storage grid. Rings arrive in grid
// units as doubles; snap rounding puts every vertex and crossing on a grid
// point, the filled boundary is derived exactly from winding numbers, and the
// triangulation must reproduce that boundary. What is accepted here is what
// is stored: no later rounding can collapse, reverse or cross a face.
import { Clipper64, PolyTree64, ClipType, FillRule } from 'clipper2-ts';
import earcut from 'earcut';
import { orient2d } from 'robust-predicates';

const fail = (code, message, details = null) => { throw Object.assign(new Error(message), { code, details }); };
const keyOf = (u, v) => `${u},${v}`;
// One rounding rule for every grid coordinate: pixel c is [c-½, c+½).
export const gridRound = value => Math.round(value);

function* noStep() {}

// A uniform bucket index over boxes [minU, minV, maxU, maxV]. Coastlines reach
// thousands of segments; every pairwise question here asks only near boxes.
function createBoxIndex(boxes) {
    let minU = Infinity, minV = Infinity, maxU = -Infinity, maxV = -Infinity;
    for (const box of boxes) {
        minU = Math.min(minU, box[0]); minV = Math.min(minV, box[1]);
        maxU = Math.max(maxU, box[2]); maxV = Math.max(maxV, box[3]);
    }
    const count = Math.max(1, Math.ceil(Math.sqrt(boxes.length)));
    const size = Math.max((maxU - minU) / count, (maxV - minV) / count) || 1;
    const cell = (value, low) => Math.min(count - 1, Math.max(0, Math.floor((value - low) / size)));
    const buckets = new Map(), seen = new Int32Array(boxes.length);
    let stamp = 0;
    boxes.forEach((box, index) => {
        for (let i = cell(box[0], minU); i <= cell(box[2], minU); i++) for (let j = cell(box[1], minV); j <= cell(box[3], minV); j++) {
            const key = i * count + j;
            if (!buckets.has(key)) buckets.set(key, []);
            buckets.get(key).push(index);
        }
    });
    return {
        // Indices of boxes that may overlap `box`, each once.
        query(box) {
            const found = [];
            if (!boxes.length || box[2] < minU || box[0] > maxU || box[3] < minV || box[1] > maxV) return found;
            stamp++;
            for (let i = cell(box[0], minU); i <= cell(box[2], minU); i++) for (let j = cell(box[1], minV); j <= cell(box[3], minV); j++) {
                for (const index of buckets.get(i * count + j) || []) {
                    if (seen[index] === stamp) continue;
                    seen[index] = stamp;
                    const other = boxes[index];
                    if (other[2] < box[0] || other[0] > box[2] || other[3] < box[1] || other[1] > box[3]) continue;
                    found.push(index);
                }
            }
            return found;
        },
    };
}
const segmentBox = ([a, b]) => [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[0], b[0]), Math.max(a[1], b[1])];
const pointBox = p => [p[0], p[1], p[0], p[1]];

const properCrossing = (a, b, c, d) => {
    const o1 = orient2d(a[0], a[1], b[0], b[1], c[0], c[1]), o2 = orient2d(a[0], a[1], b[0], b[1], d[0], d[1]);
    const o3 = orient2d(c[0], c[1], d[0], d[1], a[0], a[1]), o4 = orient2d(c[0], c[1], d[0], d[1], b[0], b[1]);
    return o1 * o2 < 0 && o3 * o4 < 0 ? o3 / (o3 - o4) : null;
};

// Rounded endpoints plus rounded proper crossings of a set of segments. This
// is the hot pixel set of snap rounding for these segments.
export function* gridHotPixelsSteps(segments, { step = noStep, maxIntersections = Infinity } = {}) {
    const pixels = new Map();
    const add = (u, v) => { const key = keyOf(u, v); if (!pixels.has(key)) pixels.set(key, [u, v]); };
    for (const [a, b] of segments) {
        yield* step('grid-hot-pixels');
        add(gridRound(a[0]), gridRound(a[1])); add(gridRound(b[0]), gridRound(b[1]));
    }
    const index = createBoxIndex(segments.map(segmentBox));
    let crossings = 0;
    for (let i = 0; i < segments.length; i++) {
        yield* step('grid-hot-pixels');
        const [a, b] = segments[i];
        for (const j of index.query(segmentBox(segments[i]))) {
            if (j <= i) continue;
            const t = properCrossing(a, b, ...segments[j]);
            if (t === null) continue;
            // Count segment pairs before rounding can merge several crossings.
            if (++crossings > maxIntersections) fail('ground-generation-capacity', 'Grid region exceeds crossing capacity');
            add(gridRound(a[0] + (b[0] - a[0]) * t), gridRound(a[1] + (b[1] - a[1]) * t));
        }
    }
    return [...pixels.values()];
}

// Does segment a-b meet the closed pixel square of integer point c? Exact:
// the square's corners are half-integers and orient2d is exact on doubles.
export function segmentMeetsPixel(a, b, c) {
    const u0 = c[0] - .5, u1 = c[0] + .5, v0 = c[1] - .5, v1 = c[1] + .5;
    if (Math.max(a[0], b[0]) < u0 || Math.min(a[0], b[0]) > u1
        || Math.max(a[1], b[1]) < v0 || Math.min(a[1], b[1]) > v1) return false;
    let positive = false, negative = false;
    for (const [u, v] of [[u0, v0], [u1, v0], [u1, v1], [u0, v1]]) {
        const side = orient2d(a[0], a[1], b[0], b[1], u, v);
        if (side > 0) positive = true; else if (side < 0) negative = true; else return true;
    }
    return positive && negative;
}

const pixelBox = p => [p[0] - .5, p[1] - .5, p[0] + .5, p[1] + .5];

// Route one segment through the hot pixels it meets, in order along it.
function routeSegment(a, b, pixels, pixelIndex) {
    const du = b[0] - a[0], dv = b[1] - a[1], visits = [];
    for (const i of pixelIndex.query(segmentBox([a, b]))) {
        const pixel = pixels[i];
        if (segmentMeetsPixel(a, b, pixel)) visits.push({ pixel, t: (pixel[0] - a[0]) * du + (pixel[1] - a[1]) * dv });
    }
    visits.sort((p, q) => p.t - q.t || p.pixel[0] - q.pixel[0] || p.pixel[1] - q.pixel[1]);
    const route = [[gridRound(a[0]), gridRound(a[1])]];
    for (const { pixel } of visits) if (route.at(-1)[0] !== pixel[0] || route.at(-1)[1] !== pixel[1]) route.push(pixel);
    const end = [gridRound(b[0]), gridRound(b[1])];
    if (route.at(-1)[0] !== end[0] || route.at(-1)[1] !== end[1]) route.push(end);
    return route;
}

const onSegment = (p, a, b) => !(p[0] === a[0] && p[1] === a[1]) && !(p[0] === b[0] && p[1] === b[1])
    && p[0] >= Math.min(a[0], b[0]) && p[0] <= Math.max(a[0], b[0])
    && p[1] >= Math.min(a[1], b[1]) && p[1] <= Math.max(a[1], b[1])
    && orient2d(a[0], a[1], b[0], b[1], p[0], p[1]) === 0;

// Split every directed integer edge at every node lying exactly on it.
function* nodeEdgesSteps(edges, nodes, nodeIndex, step) {
    const out = [];
    for (const [a, b] of edges) {
        yield* step('grid-noding');
        const inside = nodeIndex.query(segmentBox([a, b])).map(i => nodes[i]).filter(p => onSegment(p, a, b));
        const du = b[0] - a[0], dv = b[1] - a[1];
        inside.sort((p, q) => ((p[0] - a[0]) * du + (p[1] - a[1]) * dv) - ((q[0] - a[0]) * du + (q[1] - a[1]) * dv));
        let previous = a;
        for (const p of inside) { out.push([previous, p]); previous = p; }
        out.push([previous, b]);
    }
    return out;
}

// Winding number just to the left of directed edge a→b, from the net
// multiplicities of all edges. Coordinates are doubled so the edge's midpoint
// is an integer point; "just left" is resolved symbolically, not by epsilon.
function windingLeftOf(a, b, edges, edgeIndex, maxU) {
    const mu = a[0] + b[0], mv = a[1] + b[1], du = b[0] - a[0], dv = b[1] - a[1];
    let winding = 0;
    // The ray runs to +u at height mv + δ·du (δ → 0+).
    const below = y => y < mv || (y === mv && du >= 0);
    const above = y => y > mv || (y === mv && du < 0);
    for (const index of edgeIndex.query([mu / 2, mv / 2, maxU, mv / 2])) {
        const { a: p0, b: q0, m } = edges[index];
        const p = [2 * p0[0], 2 * p0[1]], q = [2 * q0[0], 2 * q0[1]];
        const side = () => {
            const o = orient2d(p[0], p[1], q[0], q[1], mu, mv);
            if (o !== 0) return o;
            // The midpoint is on the line of p-q: the left shift (-dv, du) decides.
            return -((q[0] - p[0]) * du + (q[1] - p[1]) * dv);
        };
        if (below(p[1]) && above(q[1])) { if (side() < 0) winding += m; }
        else if (below(q[1]) && above(p[1])) { if (side() > 0) winding -= m; }
    }
    return winding;
}

const crossInt = (a, b, c) => (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);

// An integer path ({x, y} points) without the parts that run back along
// themselves. Such a spike adds nothing to any winding number, so removing it
// is exact; clipper2-ts 2.0.1-18 never returns from a union of a path like
// (10,0) (5,0) (0,0) (0,10) (0,0) (5,0), which a sliver collapsed onto the
// grid produces. Returns an empty path when nothing but spikes is left.
export function withoutSpikes(path) {
    const turnsBack = (a, b, c) => (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x) === 0
        && (b.x - a.x) * (c.x - b.x) + (b.y - a.y) * (c.y - b.y) <= 0;
    const same = (a, b) => a.x === b.x && a.y === b.y;
    const out = [];
    const push = p => {
        if (out.length && same(out.at(-1), p)) return;
        while (out.length >= 2 && turnsBack(out.at(-2), out.at(-1), p)) {
            out.pop();
            if (same(out.at(-1), p)) return;
        }
        out.push(p);
    };
    for (const p of path) push(p);
    // Close the ring: the join may turn back at either end.
    for (let changed = true; changed && out.length >= 3;) {
        changed = false;
        if (same(out[0], out.at(-1))) { out.pop(); changed = true; continue; }
        if (turnsBack(out.at(-2), out.at(-1), out[0])) { out.pop(); changed = true; continue; }
        if (turnsBack(out.at(-1), out[0], out[1])) { out.shift(); changed = true; }
    }
    return out.length >= 3 ? out : [];
}

// The exact NonZero boundary of a noded arrangement, as directed unit edges
// with the filled side on their left.
function* filledBoundarySteps(edges, edgeIndex, maxU, step) {
    const boundary = new Set();
    for (const edge of edges) {
        yield* step('grid-winding');
        const left = windingLeftOf(edge.a, edge.b, edges, edgeIndex, maxU), right = left - edge.m;
        if ((left !== 0) === (right !== 0)) continue;
        const [from, to] = left !== 0 ? [edge.a, edge.b] : [edge.b, edge.a];
        boundary.add(`${keyOf(...from)}>${keyOf(...to)}`);
    }
    return boundary;
}

function* triangulateSteps(rings, step) {
    const points = [], flat = [], holes = [];
    const add = (map, a, b, sign) => {
        const key = `${keyOf(...a)}>${keyOf(...b)}`, reverse = `${keyOf(...b)}>${keyOf(...a)}`;
        if (map.has(reverse)) { const n = map.get(reverse) - sign; if (n) map.set(reverse, n); else map.delete(reverse); }
        else { const n = (map.get(key) || 0) + sign; if (n) map.set(key, n); else map.delete(key); }
    };
    for (const [index, ring] of rings.entries()) {
        if (index) holes.push(points.length);
        for (const p of ring) { points.push(p); flat.push(p[0], p[1]); }
    }
    // Only ring vertices can lie on a diagonal: isolated interior nodes are
    // not part of any boundary another face must match.
    const vertexIndex = createBoxIndex(points.map(pointBox));
    const boundary = new Map();
    for (const ring of rings) for (let i = 0; i < ring.length; i++) add(boundary, ring[i], ring[(i + 1) % ring.length], -1);
    const triangles = [], indices = earcut(flat, holes, 2);
    for (let i = 0; i < indices.length; i += 3) {
        const face = [points[indices[i]], points[indices[i + 1]], points[indices[i + 2]]];
        const area = crossInt(...face);
        if (area === 0) fail('ground-grid-triangulation', 'Grid triangulation contains a degenerate face');
        const pending = [area > 0 ? face : [face[0], face[2], face[1]]];
        while (pending.length) {
            yield* step('grid-triangle-junction');
            const [a, b, c] = pending.pop();
            let split = null;
            for (let edge = 0; edge < 3 && !split; edge++) {
                const f = [a, b, c], p0 = f[edge], p1 = f[(edge + 1) % 3], p2 = f[(edge + 2) % 3];
                for (const index of vertexIndex.query(segmentBox([p0, p1]))) {
                    const p = points[index];
                    if (onSegment(p, p0, p1)) { split = [[p0, p, p2], [p, p1, p2]]; break; }
                }
            }
            if (split) { pending.push(...split); continue; }
            add(boundary, a, b, 1); add(boundary, b, c, 1); add(boundary, c, a, 1);
            triangles.push([a, b, c]);
        }
    }
    if (boundary.size) fail('ground-grid-triangulation', 'Grid triangulation does not reproduce its boundary');
    return triangles;
}

// The NonZero region of `rings` (grid units, doubles) as stored triangles on
// integer grid points, all oriented positive. `fixedRoute(ring, edge)` may
// return the integer route an edge must follow (a shared source edge owns its
// subdivision); `extraPixels` are hot pixels other faces put on shared edges.
// A fixed route that meets a hot pixel it does not visit is returned as
// `missed` instead of triangles, unless the caller lists that pixel as
// `visited` (keys `u,v`): its point is already on the route elsewhere.
export function* buildGridRegionSteps({ rings, fixedRoute = () => null, extraPixels = [], visited = new Set(),
    step = noStep, maxIntersections }) {
    const segments = [];
    for (const ring of rings) for (let i = 0; i < ring.length; i++) segments.push([ring[i], ring[(i + 1) % ring.length]]);
    const pixelMap = new Map();
    for (const p of yield* gridHotPixelsSteps(segments, { step, maxIntersections })) pixelMap.set(keyOf(...p), p);
    const fixed = rings.map((ring, r) => ring.map((_, e) => fixedRoute(r, e)));
    for (const p of [...extraPixels, ...fixed.flat().filter(Boolean).flat()]) pixelMap.set(keyOf(...p), p);
    const pixels = [...pixelMap.values()], pixelIndex = createBoxIndex(pixels.map(pixelBox)), ringRoutes = [];
    // A fixed route is a chain shared with other faces, so it is not
    // rerouted here; it must still visit every hot pixel it meets, as snap
    // rounding would. Otherwise a sliver between it and a rounded route
    // survives noding, and Clipper drops it (proposal 42, km 1+450). The
    // caller adds the missed pixels to its chains and asks again.
    const missed = [];
    for (const [r, routes] of fixed.entries()) for (const [e, route] of routes.entries()) {
        for (let i = 0; route && i + 1 < route.length; i++) {
            const a = route[i], b = route[i + 1];
            for (const j of pixelIndex.query(segmentBox([a, b]))) {
                yield* step('grid-route');
                const pixel = pixels[j];
                if (pixel[0] === a[0] && pixel[1] === a[1] || pixel[0] === b[0] && pixel[1] === b[1]) continue;
                if (visited.has(keyOf(...pixel))) continue;
                if (segmentMeetsPixel(a, b, pixel)) missed.push({ ring: r, edge: e, piece: i, pixel });
            }
        }
    }
    if (missed.length) return { missed, pixels };
    for (const [r, ring] of rings.entries()) {
        const closed = [];
        for (let e = 0; e < ring.length; e++) {
            yield* step('grid-route');
            const route = fixed[r][e] || routeSegment(ring[e], ring[(e + 1) % ring.length], pixels, pixelIndex);
            for (const p of closed.length ? route.slice(1) : route) closed.push(p);
        }
        if (closed.length > 1 && closed[0][0] === closed.at(-1)[0] && closed[0][1] === closed.at(-1)[1]) closed.pop();
        ringRoutes.push(closed);
    }
    const nodeMap = new Map(), raw = [];
    for (const ring of ringRoutes) for (let i = 0; i < ring.length; i++) {
        nodeMap.set(keyOf(...ring[i]), ring[i]);
        if (ring.length >= 2) raw.push([ring[i], ring[(i + 1) % ring.length]]);
    }
    const nodes = [...nodeMap.values()], nodeIndex = createBoxIndex(nodes.map(pointBox));
    const noded = yield* nodeEdgesSteps(raw, nodes, nodeIndex, step);
    // Net directed multiplicity per undirected edge.
    const byKey = new Map();
    for (const [a, b] of noded) {
        if (a[0] === b[0] && a[1] === b[1]) continue;
        const forward = a[0] < b[0] || (a[0] === b[0] && a[1] < b[1]);
        const [p, q] = forward ? [a, b] : [b, a], key = `${keyOf(...p)}>${keyOf(...q)}`;
        const edge = byKey.get(key) || { a: p, b: q, m: 0 };
        edge.m += forward ? 1 : -1; byKey.set(key, edge);
    }
    const edges = [...byKey.values()].filter(edge => edge.m !== 0);
    const edgeIndex = createBoxIndex(edges.map(({ a, b }) => segmentBox([a, b])));
    // Snap rounding never crosses edges; prove it instead of assuming it.
    for (let i = 0; i < edges.length; i++) {
        yield* step('grid-crossings');
        const { a, b } = edges[i];
        for (const j of edgeIndex.query(segmentBox([a, b]))) {
            if (j <= i) continue;
            const { a: c, b: d } = edges[j];
            if (properCrossing(a, b, c, d) !== null) fail('ground-grid-crossing', 'Snap-rounded grid edges cross', { a, b, c, d });
        }
    }
    const maxU = nodes.reduce((max, p) => Math.max(max, p[0]), -Infinity);
    const truth = yield* filledBoundarySteps(edges, edgeIndex, maxU, step);
    if (!truth.size) return { triangles: [], nodes, pixels };
    // Clipper assembles rings and holes; two Clipper units per grid unit keep
    // its small-triangle cleanup from discarding a one-unit feature.
    const clipper = new Clipper64(), tree = new PolyTree64();
    clipper.addSubject(ringRoutes.map(ring => withoutSpikes(ring.map(([u, v]) => ({ x: 2 * u, y: 2 * v })))).filter(ring => ring.length));
    if (!clipper.execute(ClipType.Union, FillRule.NonZero, tree)) fail('ground-grid-fill', 'Grid ring assembly failed');
    const polygons = [], pending = [{ node: tree, polygon: null }];
    while (pending.length) {
        const { node, polygon } = pending.pop();
        for (let i = 0; i < node.count; i++) {
            yield* step('grid-assembly');
            const child = node.child(i), ring = [];
            for (const p of child.poly) {
                if (p.x % 2 || p.y % 2) fail('ground-grid-fill', 'Grid ring assembly left the grid');
                const point = nodeMap.get(keyOf(p.x / 2, p.y / 2));
                if (!point) fail('ground-grid-fill', 'Grid ring assembly made a vertex that is not a node');
                ring.push(point);
            }
            const owner = child.isHole ? polygon : [ring];
            if (child.isHole) owner.push(ring); else polygons.push(owner);
            pending.push({ node: child, polygon: owner });
        }
    }
    // Restore nodes Clipper dropped as collinear, orient outer rings positive
    // and holes negative, and compare with the exact boundary.
    const assembled = new Set();
    for (const polygon of polygons) for (const [ringIndex, ring] of polygon.entries()) {
        const closed = [];
        for (let i = 0; i < ring.length; i++) closed.push([ring[i], ring[(i + 1) % ring.length]]);
        const rebuilt = (yield* nodeEdgesSteps(closed, nodes, nodeIndex, step)).map(([a]) => a);
        let twice = 0;
        for (let i = 0; i < rebuilt.length; i++) {
            const p = rebuilt[i], q = rebuilt[(i + 1) % rebuilt.length];
            twice += p[0] * q[1] - p[1] * q[0];
        }
        if (ringIndex ? twice > 0 : twice < 0) rebuilt.reverse();
        polygon[ringIndex] = rebuilt;
        for (let i = 0; i < rebuilt.length; i++) {
            assembled.add(`${keyOf(...rebuilt[i])}>${keyOf(...rebuilt[(i + 1) % rebuilt.length])}`);
        }
    }
    if (assembled.size !== truth.size || [...truth].some(edge => !assembled.has(edge))) {
        fail('ground-grid-fill', 'Assembled grid rings differ from the exact filled boundary');
    }
    const triangles = [];
    for (const polygon of polygons) for (const triangle of yield* triangulateSteps(polygon, step)) triangles.push(triangle);
    return { triangles, nodes, pixels };
}
