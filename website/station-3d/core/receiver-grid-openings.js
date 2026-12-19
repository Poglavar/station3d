// Store receiver cuts on one Float32-exact grid. Each shared source edge owns
// one ordered chain of stored points that all its faces follow. Uncut geometry
// too fine for this grid can retain its original precision away from the cut.
// Every face is checked on its stored values.
import { buildGridRegionSteps, gridRound, segmentMeetsPixel } from './grid-region.js';
import { createReceiverSourceVertexIdsSteps, createReceiverTopologyVertexIdsSteps } from './receiver-connectivity.js';

const fail = (code, message, details = null) => {
    throw Object.assign(new Error(details ? `${message} at ${details.x?.toFixed?.(3)},${details.z?.toFixed?.(3)}` : message),
        details ? { code, details } : { code });
};
const AXES = [[1, 2], [0, 2], [0, 1]];
// Discovery adds points to shared edges until every face routes each of its
// edges through every hot pixel the edge meets. Each round only adds points.
const MAX_EDGE_ROUNDS = 32;

// The grid unit: the Float32 spacing at the receiver's largest coordinate.
// Every multiple of it up to that coordinate is an exact Float32 value.
export function receiverGridUnit(positions) {
    let maxAbs = 0;
    for (const value of positions) maxAbs = Math.max(maxAbs, Math.abs(value));
    let exponent = maxAbs > 0 ? Math.ceil(Math.log2(maxAbs)) : -126;
    while (2 ** exponent < maxAbs) exponent++;
    return 2 ** (exponent - 24);
}

export function* clipVolumeReceiverSteps({ geometry, topology, originX = 0, originY = 0, originZ = 0,
    maxVertices, maxTriangles, attributes, now = () => performance.now(), isCurrent = () => true }) {
    const source = geometry.positions, indices = geometry.indices ?? null, sourceCount = source.length / 3;
    const faceCount = (indices?.length ?? sourceCount) / 3, origin = [originX, originY, originZ];
    let deadline = now() + .5;
    const check = () => { if (!isCurrent()) fail('ground-topology-stale', 'Terrain receiver preparation was superseded'); };
    function* budget(phase) { check(); if (now() >= deadline) { yield { phase }; check(); deadline = now() + .5; } }
    const step = phase => budget(phase);
    const faceIds = face => indices ? [indices[face * 3], indices[face * 3 + 1], indices[face * 3 + 2]] : [face * 3, face * 3 + 1, face * 3 + 2];
    const local = id => [source[id * 3], source[id * 3 + 1], source[id * 3 + 2]];
    const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
    const crossV = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];

    // 1. Exact clipping of every face, in world metres, before anything moves.
    const clips = new Array(faceCount).fill(null);
    // Signed one-based projection axis. Zero marks an already degenerate source
    // face. Even an uncut face can move when another face requires the grid.
    const projection = new Int8Array(faceCount);
    const terrainCut = topology.contract === 'station3d-terrain-cutout-topology-v1';
    let changedTriangles = 0, degenerateSourceTriangles = 0, edgeOnlyFragments = 0;
    for (let face = 0; face < faceCount; face++) {
        yield* budget('ground-topology-source-triangles');
        const ids = faceIds(face);
        if (ids.some(i => !Number.isInteger(i) || i < 0 || i >= sourceCount)) throw new TypeError('Invalid terrain vertex index');
        const [a, b, c] = ids.map(id => { const p = local(id); return { x: p[0] + originX, y: p[1] + originY, z: p[2] + originZ }; });
        if (![a, b, c].every(p => Number.isFinite(p.x) && Number.isFinite(p.y) && Number.isFinite(p.z))) {
            fail('ground-topology-coordinate', 'Terrain source triangle lacks evidence');
        }
        const [p, q, r] = ids.map(local);
        const normal = crossV(sub(q, p), sub(r, p));
        // Refined source rings can contain coincident-vertex faces. They draw
        // no area but retain indexed connectivity; keep their source indices.
        if (normal.every(value => value === 0)) { degenerateSourceTriangles++; continue; }
        // Terrain cuts and support queries use XZ. On steep slopes a thin
        // triangle valid in a side view can flip in XZ after grid rounding.
        // Vertical faces and volume openings still need the dominant axis.
        const drop = terrainCut && normal[1] !== 0 ? 1
            : [0, 1, 2].reduce((best, k) => Math.abs(normal[k]) > Math.abs(normal[best]) ? k : best, 0);
        // The XZ projection reverses the sign of the Y normal.
        projection[face] = (drop + 1) * Math.sign(normal[drop]) * (drop === 1 ? -1 : 1);
        const clipped = yield* topology.clipTriangleSteps(a, b, c, { now, isCurrent });
        if (clipped.unchanged) continue;
        changedTriangles++;
        const fragments = [];
        for (const fragment of clipped.fragments) {
            if ([0, 1, 2].some(i => fragment.every(p => p.weights[i] === 0))) { edgeOnlyFragments++; continue; }
            fragments.push(fragment);
        }
        clips[face] = { fragments, normal };
    }
    const result = { ...geometry };
    if (!changedTriangles) {
        result.topology = Object.freeze({ changedTriangles, degenerateSourceTriangles, edgeOnlyFragments, conformityAddedTriangles: 0,
            sourceTriangles: faceCount, triangles: faceCount, addedVertices: 0 });
        return result;
    }

    // 2. Determine connectivity before computing candidate grid positions.
    const sourceVertexIds = yield* createReceiverSourceVertexIdsSteps({ geometry, now, isCurrent });
    const canonical = id => sourceVertexIds ? sourceVertexIds[id] : id;
    const unit = receiverGridUnit(source);
    const grid = value => gridRound(value / unit);
    const snapped = new Int32Array(sourceCount * 3);
    for (let i = 0; i < source.length; i++) {
        if (i % 4096 === 0) yield* budget('ground-topology-grid');
        snapped[i] = grid(source[i]);
    }
    const corner = id => [snapped[id * 3], snapped[id * 3 + 1], snapped[id * 3 + 2]];
    const toLocal = p => [p.x - originX, p.y - originY, p.z - originZ];

    // 3. Shared source edges: one chain of grid points ordered by the exact
    // parameter along the edge, from its lower canonical vertex.
    const edges = new Map(), facesOfEdge = new Map();
    const edgeKey = (i, j) => { const a = canonical(i), b = canonical(j); return a < b ? `${a}:${b}` : `${b}:${a}`; };
    function edgeOf(i, j) {
        const key = edgeKey(i, j);
        let edge = edges.get(key);
        if (!edge) {
            const [lo, hi] = canonical(i) < canonical(j) ? [i, j] : [j, i];
            edge = { key, lo, hi, points: [], keys: new Set() };
            edges.set(key, edge);
        }
        return edge;
    }
    const pointKey = g => `${g[0]},${g[1]},${g[2]}`;
    // Stored points merged because some face sees them on one projected grid
    // point. Every face then uses the representative, so all agree.
    const alias = new Map(), edgesOfPoint = new Map();
    const resolve = g => { let key = pointKey(g); while (alias.has(key)) { g = alias.get(key); key = pointKey(g); } return g; };
    function addChainPoint(edge, t, g) {
        g = resolve(g);
        const key = pointKey(g);
        if (edge.keys.has(key) || key === pointKey(corner(edge.lo)) || key === pointKey(corner(edge.hi))) return false;
        edge.keys.add(key); edge.points.push({ t, g });
        if (!edgesOfPoint.has(key)) edgesOfPoint.set(key, new Set());
        edgesOfPoint.get(key).add(edge);
        edge.points.sort((p, q) => p.t - q.t || p.g[0] - q.g[0] || p.g[1] - q.g[1] || p.g[2] - q.g[2]);
        return true;
    }
    for (let face = 0; face < faceCount; face++) {
        yield* budget('ground-topology-edges');
        const ids = faceIds(face);
        for (let k = 0; k < 3; k++) {
            const edge = edgeOf(ids[k], ids[(k + 1) % 3]);
            if (!facesOfEdge.has(edge.key)) facesOfEdge.set(edge.key, []);
            facesOfEdge.get(edge.key).push(face);
        }
    }
    // Provenance of a fragment vertex: the source edge it lies on, if any.
    function onEdge(ids, p) {
        const nonzero = [0, 1, 2].filter(i => p.weights[i] !== 0);
        if (nonzero.length !== 2) return null;
        const [i, j] = nonzero, edge = edgeOf(ids[i], ids[j]);
        const t = ids[i] === edge.lo || canonical(ids[i]) === canonical(edge.lo) ? p.weights[j] : p.weights[i];
        return { edge, t, own: [ids[i], ids[j]] };
    }
    function edgeLocal(edge, t) {
        const a = local(edge.lo), b = local(edge.hi);
        return [0, 1, 2].map(k => a[k] + (b[k] - a[k]) * t);
    }
    const edgePoint = (edge, t) => resolve(edgeLocal(edge, t).map(grid));
    // Merge `loser` into `winner` and rebuild the chains that held it.
    function merge(winner, loser) {
        const key = pointKey(loser);
        alias.set(key, winner);
        const touched = edgesOfPoint.get(key) || new Set();
        edgesOfPoint.delete(key);
        for (const edge of touched) {
            const points = edge.points;
            edge.points = []; edge.keys = new Set();
            for (const point of points) addChainPoint(edge, point.t, point.g);
        }
        return touched;
    }
    for (let face = 0; face < faceCount; face++) {
        if (!clips[face]) continue;
        const ids = faceIds(face);
        for (const fragment of clips[face].fragments) for (const p of fragment) {
            yield* budget('ground-topology-edges');
            const at = onEdge(ids, p);
            if (at) addChainPoint(at.edge, at.t, edgePoint(at.edge, at.t));
        }
    }

    // 4. Triangulate every face that is cut or has a subdivided edge, until
    // every face routes each edge through every hot pixel that edge meets.
    const built = new Map();
    // Per face, hot pixels whose stored point is already on the route that
    // meets them: merged into a chain or corner point another face sees on
    // its own pixel. Such a pixel cannot be visited again; the fill check
    // still proves the face's region.
    const visitedPixels = new Map();
    let pending = new Set();
    for (let face = 0; face < faceCount; face++) if (clips[face]) pending.add(face);
    for (const [key, edge] of edges) if (edge.points.length) for (const face of facesOfEdge.get(key)) pending.add(face);
    for (let round = 0; pending.size; round++) {
        if (round >= MAX_EDGE_ROUNDS) fail('ground-topology-seam', 'Receiver edge subdivision does not settle');
        const dirty = new Set(), redo = new Set();
        for (const face of pending) {
            const ids = faceIds(face), corners = ids.map(local);
            const normal = clips[face]?.normal ?? crossV(sub(corners[1], corners[0]), sub(corners[2], corners[0]));
            if (!projection[face]) continue;
            const drop = Math.abs(projection[face]) - 1;
            const [u, v] = AXES[drop];
            const plane = g => g === null ? null : [g[u], g[v]];
            // Every stored 3D point this face knows, by its projected pixel.
            // Two distinct stored points on one projected pixel are merged
            // for every face; two source corners there stay an error, raised
            // only if a written triangle uses that pixel.
            const known = new Map();
            let merged = false;
            const claim = (g, provenance) => {
                const key = `${g[u]},${g[v]}`, existing = known.get(key);
                if (!existing) { known.set(key, { g, provenance }); return; }
                if (pointKey(existing.g) === pointKey(g)) return;
                if (existing.provenance.kind === 'corner' && provenance.kind === 'corner') { existing.conflict = true; return; }
                const [winner, loser] = existing.provenance.kind === 'corner' ? [existing.g, g]
                    : provenance.kind === 'corner' ? [g, existing.g]
                    : pointKey(existing.g) < pointKey(g) ? [existing.g, g] : [g, existing.g];
                for (const edge of merge(winner, loser)) dirty.add(edge.key);
                merged = true;
            };
            const faceEdges = [0, 1, 2].map(k => edgeOf(ids[k], ids[(k + 1) % 3]));
            ids.forEach((id, k) => claim(corner(id), { kind: 'corner', k }));
            faceEdges.forEach((edge, k) => { for (const point of [...edge.points]) claim(point.g, { kind: 'edge', k, t: point.t }); });
            if (merged) { redo.add(face); continue; }
            const fragments = clips[face]?.fragments ?? [ids.map((_, k) => ({ weights: [0, 1, 2].map(j => j === k ? 1 : 0), corner: k }))];
            const rings = [], rangeOf = [];
            for (const fragment of fragments) {
                const ring = [], ranges = [];
                for (const p of fragment) {
                    yield* budget('ground-topology-grid-rings');
                    // Points on a source edge or corner take their exact place
                    // on that edge, so they round to the edge chain's points.
                    const cornerIndex = p.corner ?? (p.weights.filter(w => w === 0).length === 2 ? p.weights.findIndex(w => w !== 0) : -1);
                    const at = cornerIndex < 0 ? onEdge(ids, p) : null;
                    // Corner and edge points are stored grid points already.
                    const stored = cornerIndex >= 0 ? corner(ids[cornerIndex]) : at ? edgePoint(at.edge, at.t) : null;
                    const point = stored ? null : toLocal(p);
                    ring.push(stored ? [stored[u], stored[v]] : [point[u] / unit, point[v] / unit]);
                    ranges.push(cornerIndex >= 0 ? { corner: cornerIndex } : at ? { at } : null);
                }
                rings.push(ring); rangeOf.push(ranges);
            }
            // A ring edge between two points of one source edge follows that
            // edge's chain; everything else is snap rounded.
            const parameter = (range, edgeIndex) => {
                if (!range) return null;
                const edge = faceEdges[edgeIndex];
                if (range.corner !== undefined) {
                    const id = ids[range.corner];
                    if (canonical(id) === canonical(edge.lo)) return 0;
                    if (canonical(id) === canonical(edge.hi)) return 1;
                    return null;
                }
                return range.at.edge === edge ? range.at.t : null;
            };
            const routeOf = new Map();
            const fixedRoute = (r, e) => {
                const from = rangeOf[r][e], to = rangeOf[r][(e + 1) % rangeOf[r].length];
                for (let k = 0; k < 3; k++) {
                    const t0 = parameter(from, k), t1 = parameter(to, k);
                    if (t0 === null || t1 === null) continue;
                    const edge = faceEdges[k], start = t0 === 0 ? corner(edge.lo) : t0 === 1 ? corner(edge.hi) : edgePoint(edge, t0);
                    const end = t1 === 0 ? corner(edge.lo) : t1 === 1 ? corner(edge.hi) : edgePoint(edge, t1);
                    const inner = edge.points.filter(p => p.t > Math.min(t0, t1) && p.t < Math.max(t0, t1));
                    if (t1 < t0) inner.reverse();
                    const route = [], ts = [];
                    for (const [g, t] of [[start, t0], ...inner.map(p => [p.g, p.t]), [end, t1]]) {
                        const q = plane(g);
                        if (!route.length || route.at(-1)[0] !== q[0] || route.at(-1)[1] !== q[1]) { route.push(q); ts.push(t); }
                    }
                    routeOf.set(`${r}:${e}`, { k, ts });
                    return route;
                }
                return null;
            };
            const extraPixels = [...known.values()].map(({ g }) => plane(g));
            if (!visitedPixels.has(face)) visitedPixels.set(face, new Set());
            const visited = visitedPixels.get(face);
            const region = yield* buildGridRegionSteps({ rings, fixedRoute, extraPixels, visited, step });
            if (region.missed) {
                // A chain passes a hot pixel without visiting it: the pixel's
                // point joins that edge's chain, between the two chain points
                // of the piece that met it, and every face of the edge redoes.
                let added = false;
                for (const { ring, edge: e, piece, pixel } of region.missed) {
                    const { k, ts } = routeOf.get(`${ring}:${e}`), edge = faceEdges[k];
                    const entry = known.get(`${pixel[0]},${pixel[1]}`), g = entry ? entry.g : interiorPoint(pixel);
                    const lo = local(edge.lo), delta = sub(local(edge.hi), lo);
                    const lengthSquared = delta[0] ** 2 + delta[1] ** 2 + delta[2] ** 2;
                    const low = Math.min(ts[piece], ts[piece + 1]), high = Math.max(ts[piece], ts[piece + 1]);
                    let t = delta.reduce((sum, d, j) => sum + d * (g[j] * unit - lo[j]), 0) / lengthSquared;
                    if (!(t > low && t < high)) t = (low + high) / 2;
                    if (addChainPoint(edge, t, g)) { dirty.add(edge.key); added = true; continue; }
                    const key = pointKey(resolve(g));
                    if (!edge.keys.has(key) && key !== pointKey(corner(edge.lo)) && key !== pointKey(corner(edge.hi))) {
                        fail('ground-topology-seam', 'A receiver edge chain cannot visit the hot pixel it meets');
                    }
                    visited.add(`${pixel[0]},${pixel[1]}`); added = true;
                }
                redo.add(face);
                continue;
            }
            // Discovery: hot pixels an edge meets join that edge's chain.
            for (let k = 0; k < 3; k++) {
                const edge = faceEdges[k], a = corners[k], b = corners[(k + 1) % 3];
                const segment = [[a[u] / unit, a[v] / unit], [b[u] / unit, b[v] / unit]];
                const lo = local(edge.lo), hi = local(edge.hi), delta = sub(hi, lo);
                const lengthSquared = delta[0] ** 2 + delta[1] ** 2 + delta[2] ** 2;
                for (const pixel of region.pixels) {
                    yield* budget('ground-topology-edge-discovery');
                    const entry = known.get(`${pixel[0]},${pixel[1]}`);
                    if (entry && entry.provenance.kind !== 'interior') continue;
                    if (!segmentMeetsPixel(segment[0], segment[1], pixel)) continue;
                    const g = entry ? entry.g : interiorPoint(pixel);
                    const t = Math.min(1, Math.max(0, delta.reduce((s, d, j) => s + d * (g[j] * unit - lo[j]), 0) / lengthSquared));
                    if (addChainPoint(edge, t, g)) dirty.add(edge.key);
                }
            }
            function interiorPoint(pixel) {
                const pu = pixel[0] * unit, pv = pixel[1] * unit, a = corners[0];
                const w = a[drop] - (normal[u] * (pu - a[u]) + normal[v] * (pv - a[v])) / normal[drop];
                const g = [0, 0, 0]; g[u] = pixel[0]; g[v] = pixel[1]; g[drop] = grid(w);
                return g;
            }
            built.set(face, { region, known, drop, u, v, corners, interiorPoint });
        }
        pending = redo;
        for (const key of dirty) for (const face of facesOfEdge.get(key)) pending.add(face);
    }

    // 5. Write the receiver: snapped source vertices, then new grid vertices.
    const positions = [], extra = { normals: [], uvs: [], colors: [] };
    const boundaryVertices = new Map();
    let vertexCount = sourceCount;
    const outputIndices = [], sourceTriangleOffsets = new Uint32Array(faceCount + 1);
    let conformityAddedTriangles = 0;
    const cross2 = (p, q, r) => (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]);
    function vertex(ids, sourceIds, g, weights) {
        const key = `${sourceIds.join(':')}|${pointKey(g)}`;
        if (boundaryVertices.has(key)) return boundaryVertices.get(key).index;
        if (vertexCount >= maxVertices) fail('ground-topology-capacity', 'Terrain cutout exceeds mesh vertex capacity');
        const index = vertexCount++;
        positions.push(g[0] * unit, g[1] * unit, g[2] * unit);
        for (const [name, size] of attributes) if (name !== 'positions') for (let k = 0; k < size; k++) {
            extra[name].push(weights.reduce((sum, w, i) => sum + w * geometry[name][ids[i] * size + k], 0));
        }
        boundaryVertices.set(key, { index, sourceIds });
        return index;
    }
    for (let face = 0; face < faceCount; face++) {
        yield* budget('ground-topology-output');
        const ids = faceIds(face), entry = built.get(face);
        if (!entry) {
            outputIndices.push(...ids);
            if (outputIndices.length / 3 > maxTriangles) fail('ground-topology-capacity', 'Terrain cutout exceeds mesh triangle capacity');
            sourceTriangleOffsets[face + 1] = outputIndices.length;
            continue;
        }
        const { region, known, u, v, corners, interiorPoint } = entry;
        const projected = corners.map(p => [p[u], p[v]]), denominator = cross2(...projected);
        for (const triangle of region.triangles) {
            const face3 = triangle.map(pixel => {
                const hit = known.get(`${pixel[0]},${pixel[1]}`);
                if (hit?.conflict) fail('ground-topology-seam', 'Two stored points of one face share a projected grid point',
                    { x: hit.g[0] * unit + originX, z: hit.g[2] * unit + originZ, sourceTriangle: face });
                if (hit?.provenance.kind === 'corner') return ids[hit.provenance.k];
                if (hit?.provenance.kind === 'edge') {
                    const k = hit.provenance.k, own = [ids[k], ids[(k + 1) % 3]];
                    const edge = edgeOf(own[0], own[1]), t = hit.provenance.t;
                    const fromLo = canonical(own[0]) === canonical(edge.lo);
                    const weights = [0, 0, 0]; weights[k] = fromLo ? 1 - t : t; weights[(k + 1) % 3] = fromLo ? t : 1 - t;
                    return vertex(ids, [...own].sort((a, b) => a - b), hit.g, weights);
                }
                const g = hit ? hit.g : interiorPoint(pixel), p = [pixel[0] * unit, pixel[1] * unit];
                const wa = cross2(p, projected[1], projected[2]) / denominator, wb = cross2(projected[0], p, projected[2]) / denominator;
                return vertex(ids, [...ids].sort((a, b) => a - b), g, [wa, wb, 1 - wa - wb]);
            });
            if (denominator < 0) [face3[1], face3[2]] = [face3[2], face3[1]];
            outputIndices.push(...face3);
        }
        if (!clips[face]) conformityAddedTriangles += region.triangles.length - 1;
        if (outputIndices.length / 3 > maxTriangles) fail('ground-topology-capacity', 'Terrain cutout exceeds mesh triangle capacity');
        sourceTriangleOffsets[face + 1] = outputIndices.length;
    }
    check();
    const stored = new Float32Array(vertexCount * 3);
    for (let i = 0; i < snapped.length; i++) stored[i] = snapped[i] * unit;
    stored.set(positions, sourceCount * 3);
    // Exact acceptance on the stored values: every written face keeps its
    // source face's orientation in the projection used for triangulation.
    function* firstInvalidFace() {
        for (let face = 0; face < faceCount; face++) {
            if (!projection[face]) continue;
            const [u, v] = AXES[Math.abs(projection[face]) - 1], sign = Math.sign(projection[face]);
            for (let at = sourceTriangleOffsets[face]; at < sourceTriangleOffsets[face + 1]; at += 3) {
                yield* budget('ground-topology-acceptance');
                const a = outputIndices[at] * 3, b = outputIndices[at + 1] * 3, c = outputIndices[at + 2] * 3;
                const area = (stored[b + u] - stored[a + u]) * (stored[c + v] - stored[a + v])
                    - (stored[b + v] - stored[a + v]) * (stored[c + u] - stored[a + u]);
                if (Math.sign(area) !== sign) return { face, a };
            }
        }
        return null;
    }
    let invalid = yield* firstInvalidFace();
    if (invalid && !built.has(invalid.face)) {
        // A distant cut can collapse a thin, untouched source face. Keep all
        // rebuilt corners fixed, including coincident copies split for UVs or
        // normals. Restore the other source positions and recheck every face.
        const fixed = new Set();
        for (const face of built.keys()) {
            yield* budget('ground-topology-grid');
            for (const id of faceIds(face)) fixed.add(pointKey(local(id)));
        }
        for (let id = 0; id < sourceCount; id++) {
            yield* budget('ground-topology-grid');
            if (!fixed.has(pointKey(local(id)))) stored.set(local(id), id * 3);
        }
        invalid = yield* firstInvalidFace();
    }
    if (invalid) {
        const { face, a } = invalid;
        fail('ground-topology-precision', 'Float32 receiver storage collapses or reverses a face',
            { x: stored[a] + originX, z: stored[a + 2] + originZ, sourceTriangle: face });
    }
    result.positions = stored;
    for (const [name, size] of attributes) if (name !== 'positions') {
        const values = new Float32Array(vertexCount * size);
        values.set(geometry[name].subarray(0, sourceCount * size)); values.set(extra[name], sourceCount * size);
        result[name] = values;
    }
    result.indices = Uint32Array.from(outputIndices);
    result.sourceTriangleOffsets = sourceTriangleOffsets;
    result.topologyVertexIds = yield* createReceiverTopologyVertexIdsSteps({ geometry: { ...geometry, positions: stored.subarray(0, sourceCount * 3) },
        positions: stored, boundaryVertices, sourceVertexIds, now, isCurrent });
    result.topology = Object.freeze({ changedTriangles, degenerateSourceTriangles, edgeOnlyFragments, conformityAddedTriangles,
        sourceTriangles: faceCount, triangles: outputIndices.length / 3, addedVertices: vertexCount - sourceCount, gridUnit: unit });
    return result;
}
