// Walls and floors for a walker in a modelled landmark, taken from the model's
// own faces.
//
// A landmark streams as one part per material (every seat, every roof plate,
// all of the paving), so a part's plan outline is the convex hull of things
// scattered over the whole site: as a wall it sealed a stadium's forecourt and
// corners with invisible barriers (Maksimir, 2026-09-26). And the generic
// building roof ray lifts a walker onto the HIGHEST surface above them, which
// under a stadium roof is the roof 35 m up. The faces answer both honestly:
//   • floors — upward faces no steeper than a walkable slope — carry the walker
//     at the highest one within a step of their feet, so a forecourt, a
//     concourse or a tier supports them and a roof overhead never does;
//   • walls — every other face that rises — block only where they cross the
//     walker's body, so a column or glass wall blocks exactly where it stands,
//     an inclined slab at the line where it meets the body, and a slab above
//     the head not at all. A wall is solid from both sides: the collision
//     resolver already lets a walker who starts embedded in one walk out.
// Floor-ness needs the face's up direction, so a sloped face trusts the
// winding: a slope wound downwards is a soffit, and a wall. A LEVEL face is a
// floor whichever way it is wound. Landmarks render double-sided, so nothing
// shows a flipped roof, and authored models carry them (Almeria centar's whole
// roof, a twentieth of Chromos's, 2026-11-12): trusting the winding there let
// the walker fall through. A level face rises nothing, so it never was a
// wall, and as a floor it can only carry someone within a step of it.
// Pure, so the geometry is unit-tested without a renderer.

export const LANDMARK_WALK_CELL_M = 4;
// Faces that rise less than this cannot block a body.
const MIN_FACE_RISE_M = 0.05;
// Cross-sections shorter than this are edge grazes, not obstacles.
const MIN_SLICE_M = 0.05;
// Upward faces at least this level (normal y ≥ cos 50°) are floors.
const WALKABLE_NORMAL_Y = 0.64;
// Faces within 15° of level are floors whichever way they are wound.
const LEVEL_NORMAL_Y = 0.966;

// A far-LOD render row whose outline is a landmark part's hull is not a
// pedestrian outline; the near model supplies that landmark's walls.
export function farOutlineIsWalkerWall(properties) {
    return properties?.footprint_source !== 'landmark';
}

// Numeric keys: string keys made indexing the stadium's 164 m lattice bars
// (dozens of cells each) the bulk of a part's load cost.
const CELL_SPAN = 1 << 20;
function cellKey(i, j) {
    return (i + CELL_SPAN / 2) * CELL_SPAN + (j + CELL_SPAN / 2);
}

function createBucket(capacity, points, Index) {
    return {
        tris: points || new Float32Array(capacity * 9),
        corners: points ? new Index(capacity * 3) : null,
        yRange: new Float32Array(capacity * 2), cells: new Map(), count: 0,
    };
}

// x-range of the triangle's plan inside the strip z0..z1, or null.
function stripSpan(px, pz, z0, z1) {
    let lo = Infinity, hi = -Infinity;
    for (let e = 0; e < 3; e++) {
        const ax = px[e], az = pz[e], bx = px[(e + 1) % 3], bz = pz[(e + 1) % 3];
        if (az >= z0 && az <= z1) { lo = Math.min(lo, ax); hi = Math.max(hi, ax); }
        if (az === bz) continue;
        for (let edge = 0; edge < 2; edge++) {
            const z = edge === 0 ? z0 : z1;
            const t = (z - az) / (bz - az);
            if (t <= 0 || t >= 1) continue;
            const x = ax + (bx - ax) * t;
            lo = Math.min(lo, x); hi = Math.max(hi, x);
        }
    }
    return lo <= hi ? [lo, hi] : null;
}

// Files the triangle in every grid cell its plan crosses, one row of cells at
// a time. Its axis-aligned box would do for small faces, but a stadium's 164 m
// lattice bars run at 17.6 degrees to the grid, and their boxes filed each thin
// triangle in some 500 cells.
function addToBucket(bucket, ax, ay, az, bx, by, bz, cx, cy, cz, cellM, source, start) {
    const k = bucket.count++;
    const { tris, corners, yRange, cells } = bucket;
    const offset = k * 3;
    let a = offset, b = offset + 1, c = offset + 2;
    if (corners) {
        a = corners[offset] = source[start];
        b = corners[offset + 1] = source[start + 1];
        c = corners[offset + 2] = source[start + 2];
    }
    tris[a * 3] = ax; tris[a * 3 + 1] = ay; tris[a * 3 + 2] = az;
    tris[b * 3] = bx; tris[b * 3 + 1] = by; tris[b * 3 + 2] = bz;
    tris[c * 3] = cx; tris[c * 3 + 1] = cy; tris[c * 3 + 2] = cz;
    yRange[k * 2] = Math.min(ay, by, cy);
    yRange[k * 2 + 1] = Math.max(ay, by, cy);
    const j0 = Math.floor(Math.min(az, bz, cz) / cellM), j1 = Math.floor(Math.max(az, bz, cz) / cellM);
    // Most details fit in one row. The full X span is exact there.
    if (j0 === j1) {
        fileSpan(cells, k, j0, Math.min(ax, bx, cx), Math.max(ax, bx, cx), cellM);
        return;
    }
    const px = [ax, bx, cx], pz = [az, bz, cz];
    for (let j = j0; j <= j1; j++) {
        const span = stripSpan(px, pz, j * cellM, (j + 1) * cellM);
        if (span) fileSpan(cells, k, j, span[0], span[1], cellM);
    }
}

function fileSpan(cells, k, j, lo, hi, cellM) {
    const last = Math.floor(hi / cellM);
    for (let i = Math.floor(lo / cellM); i <= last; i++) {
        const key = cellKey(i, j);
        let list = cells.get(key);
        if (!list) cells.set(key, list = []);
        list.push(k);
    }
}

// Packs every cell's triangle list into one array: cell key ->
// start in `entries`, with `ends` closing each run. Thousands of small arrays
// cost more than the triangles themselves.
function* finishBucket(bucket, multiCell) {
    const cells = new Map();
    const ends = new Uint32Array(bucket.cells.size);
    let total = 0;
    let visited = 0;
    for (const list of bucket.cells.values()) {
        total += list.length;
        if (++visited % 512 === 0) yield 'landmark-count-cells';
    }
    const entries = bucket.corners && bucket.count <= 65536 ? new Uint16Array(total) : new Uint32Array(total);
    let offset = 0, cell = 0;
    for (const [key, list] of bucket.cells) {
        cells.set(key, cell);
        entries.set(list, offset);
        offset += list.length;
        ends[cell++] = offset;
        if (cell % 512 === 0) yield 'landmark-pack-cells';
    }
    return {
        tris: bucket.tris,
        ...(bucket.corners ? { corners: bucket.corners } : {}),
        yRange: bucket.yRange,
        cells,
        ends,
        entries,
        count: bucket.count,
        stamp: multiCell ? new Uint32Array(bucket.count) : null,
        query: 0,
    };
}

// Match the Float32 render positions after the batcher's translation.
function sceneY(y, liftY) {
    return liftY ? Math.fround(y + liftY) : y;
}

// positions: flat [x, y, z, ...] triangle soup in scene metres (Y up).
export function* landmarkWalkIndexSteps(positions, { cellM = LANDMARK_WALK_CELL_M, liftY = 0, packet = null } = {}) {
    const count = Math.floor((positions?.length || 0) / 9);
    // One byte per face avoids two worst-case buffers and a final, unbounded
    // copy. Both passes read the same detached positions in source order.
    const kinds = new Uint8Array(count);
    const FLOOR = 1, WALL = 2;
    let floorCount = 0, wallCount = 0;
    let wallBottom = Infinity, wallTop = -Infinity;
    let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
    for (let t = 0; t < count; t++) {
        if (t && t % 128 === 0) yield 'landmark-walk-classify';
        const p = t * 9;
        const ax = positions[p], ay = sceneY(positions[p + 1], liftY), az = positions[p + 2];
        const bx = positions[p + 3], by = sceneY(positions[p + 4], liftY), bz = positions[p + 5];
        const cx = positions[p + 6], cy = sceneY(positions[p + 7], liftY), cz = positions[p + 8];
        if (!Number.isFinite(ax) || !Number.isFinite(ay) || !Number.isFinite(az)
            || !Number.isFinite(bx) || !Number.isFinite(by) || !Number.isFinite(bz)
            || !Number.isFinite(cx) || !Number.isFinite(cy) || !Number.isFinite(cz)) continue;
        const ux = bx - ax, uy = by - ay, uz = bz - az;
        const vx = cx - ax, vy = cy - ay, vz = cz - az;
        const nx = uy * vz - uz * vy;
        const ny = uz * vx - ux * vz;
        const nz = ux * vy - uy * vx;
        const length = Math.hypot(nx, ny, nz);
        if (length < 1e-9) continue;
        const lo = Math.min(ay, by, cy);
        const hi = Math.max(ay, by, cy);
        const upness = ny / length;
        if (upness >= WALKABLE_NORMAL_Y || -upness >= LEVEL_NORMAL_Y) {
            kinds[t] = FLOOR;
            floorCount++;
        } else if (hi - lo >= MIN_FACE_RISE_M) {
            kinds[t] = WALL;
            wallCount++;
            wallBottom = Math.min(wallBottom, lo);
            wallTop = Math.max(wallTop, hi);
        } else continue;
        minX = Math.min(minX, ax, bx, cx); maxX = Math.max(maxX, ax, bx, cx);
        minZ = Math.min(minZ, az, bz, cz); maxZ = Math.max(maxZ, az, bz, cz);
    }
    // A validated packet at this same origin already identifies identical
    // positions, independent of hard normals, finish and window seams. Store
    // their lifted Float32 values once for both queries. Keep no reference to
    // the packet or the mutable render mesh after publication.
    const corners = (floorCount + wallCount) * 3;
    const Index = packet?.local.length <= 3 * 65536 ? Uint16Array : Uint32Array;
    const points = packet && packet.indices.length === count * 3
        && packet.local.length * 4 + corners * Index.BYTES_PER_ELEMENT < corners * 12
        ? new Float32Array(packet.local.length) : null;
    const walls = createBucket(wallCount, points, Index);
    const floors = createBucket(floorCount, points, Index);
    for (let t = 0; t < count; t++) {
        if (t && t % 128 === 0) yield 'landmark-walk-faces';
        if (!kinds[t]) continue;
        const p = t * 9;
        addToBucket(kinds[t] === FLOOR ? floors : walls,
            positions[p], sceneY(positions[p + 1], liftY), positions[p + 2],
            positions[p + 3], sceneY(positions[p + 4], liftY), positions[p + 5],
            positions[p + 6], sceneY(positions[p + 7], liftY), positions[p + 8], cellM, packet?.indices, t * 3);
    }
    return {
        cellM,
        walls: yield* finishBucket(walls, true),
        floors: yield* finishBucket(floors, false),
        // Match the rounded values in yRange, including lifted meshes.
        wallBottom: Math.fround(wallBottom), wallTop: Math.fround(wallTop),
        minX, maxX, minZ, maxZ,
    };
}

export function buildLandmarkWalkIndex(positions, options) {
    const steps = landmarkWalkIndexSteps(positions, options);
    let step;
    do { step = steps.next(); } while (!step.done);
    return step.value;
}

// Walls around (x, z) as they stand at height y. Walk the packed cell lists
// directly. Most faces do not cross this plane, so neither the collision
// loop nor a listener needs an iterator result for each candidate.
export function landmarkWallSegments(index, x, z, radius, y) {
    if (!Number.isFinite(x) || !Number.isFinite(z) || !Number.isFinite(radius) || !Number.isFinite(y)
        || outside(index, x, z, radius) || y <= index.wallBottom || y >= index.wallTop) return [];
    const bucket = index.walls;
    const { tris, yRange } = bucket;
    const segments = [];
    // A listener can hear across several blocks. The occupied part of
    // that square is usually just a few cells of one model component.
    const { cellM } = index;
    const i0 = Math.floor(Math.max(x - radius, index.minX) / cellM);
    const i1 = Math.floor(Math.min(x + radius, index.maxX) / cellM);
    const j0 = Math.floor(Math.max(z - radius, index.minZ) / cellM);
    const j1 = Math.floor(Math.min(z + radius, index.maxZ) / cellM);
    bucket.query = (bucket.query + 1) >>> 0 || 1;
    const query = bucket.query;
    for (let i = i0; i <= i1; i++) {
        for (let j = j0; j <= j1; j++) {
            const cell = bucket.cells.get(cellKey(i, j));
            if (cell === undefined) continue;
            for (let e = cell ? bucket.ends[cell - 1] : 0; e < bucket.ends[cell]; e++) {
                const t = bucket.entries[e];
                const lo = yRange[t * 2], hi = yRange[t * 2 + 1];
                if (y <= lo || y >= hi || bucket.stamp[t] === query) continue;
                bucket.stamp[t] = query;
                const slice = sliceTriangle(tris, bucket.corners, t * 3, y, lo, hi);
                if (slice) segments.push(slice);
            }
        }
    }
    return segments;
}

function outside(index, x, z, radius) {
    return !index || x + radius < index.minX || x - radius > index.maxX
        || z + radius < index.minZ || z - radius > index.maxZ;
}

// Preserve the edge order and the face's own vertical extent for the
// walker's step-up and body-height checks. Only the final segment escapes.
function sliceTriangle(tris, corners, o, y, baseY, topY) {
    const first = (corners ? corners[o] : o) * 3;
    const second = (corners ? corners[o + 1] : o + 1) * 3;
    const last = (corners ? corners[o + 2] : o + 2) * 3;
    let ax, az;
    for (let e = 0; e < 3; e++) {
        const p = e === 0 ? first : e === 1 ? second : last;
        const q = e === 0 ? second : e === 1 ? last : first;
        const py = tris[p + 1] - y;
        const qy = tris[q + 1] - y;
        let bx, bz;
        if (py === 0) {
            bx = tris[p];
            bz = tris[p + 2];
        } else if ((py < 0 && qy > 0) || (py > 0 && qy < 0)) {
            const t = py / (py - qy);
            bx = tris[p] + (tris[q] - tris[p]) * t;
            bz = tris[p + 2] + (tris[q + 2] - tris[p + 2]) * t;
        } else continue;
        if (ax !== undefined) {
            const dx = bx - ax, dz = bz - az;
            if (Math.abs(dx) < MIN_SLICE_M && Math.abs(dz) < MIN_SLICE_M
                && Math.hypot(dx, dz) < MIN_SLICE_M) return null;
            return { ax, az, bx, bz, baseY, topY };
        }
        ax = bx;
        az = bz;
    }
    return null;
}

// Height of the highest floor under (x, z) that is no higher than maxY, or null.
export function landmarkSupportY(index, x, z, maxY) {
    if (!Number.isFinite(x) || !Number.isFinite(z) || !Number.isFinite(maxY) || outside(index, x, z, 0)) return null;
    // A point belongs to one cell. fileSpan stores each floor face in
    // that cell at most once, so no triangle stamp array is needed.
    const { tris, corners, yRange, cells, ends, entries } = index.floors;
    const cell = cells.get(cellKey(Math.floor(x / index.cellM), Math.floor(z / index.cellM)));
    if (cell === undefined) return null;
    let best = null;
    for (let e = cell ? ends[cell - 1] : 0; e < ends[cell]; e++) {
        const t = entries[e];
        if (yRange[t * 2] > maxY + 0.01 || (best !== null && yRange[t * 2 + 1] <= best)) continue;
        const o = t * 3;
        const a = (corners ? corners[o] : o) * 3;
        const b = (corners ? corners[o + 1] : o + 1) * 3;
        const c = (corners ? corners[o + 2] : o + 2) * 3;
        const ax = tris[a], ay = tris[a + 1], az = tris[a + 2];
        const bx = tris[b], by = tris[b + 1], bz = tris[b + 2];
        const cx = tris[c], cy = tris[c + 1], cz = tris[c + 2];
        const det = (bz - cz) * (ax - cx) + (cx - bx) * (az - cz);
        if (Math.abs(det) < 1e-12) continue;
        const w0 = ((bz - cz) * (x - cx) + (cx - bx) * (z - cz)) / det;
        const w1 = ((cz - az) * (x - cx) + (ax - cx) * (z - cz)) / det;
        const w2 = 1 - w0 - w1;
        if (w0 < -1e-6 || w1 < -1e-6 || w2 < -1e-6) continue;
        const y = w0 * ay + w1 * by + w2 * cy;
        if (y <= maxY + 0.01 && (best === null || y > best)) best = y;
    }
    return best;
}

// The walker-facing view of a registered landmark part: its walls cut at the
// middle of the caller's body band. Without a band there is no height to cut
// at, so the part offers no walls (and it is never a closed outline, so no
// point is "inside" it).
export function landmarkWallFootprint(footprint, x, z, radius, verticalRange) {
    const minY = verticalRange?.minY;
    const maxY = verticalRange?.maxY;
    if (!Number.isFinite(minY) || !Number.isFinite(maxY)) return null;
    const index = footprint.landmarkWalk;
    const y = (minY + maxY) / 2;
    if (outside(index, x, z, radius) || y <= index.wallBottom || y >= index.wallTop) return null;
    // Traffic sound rejects most footprints by their bounds before tracing
    // a source. Slice only on first access, still at the captured position
    // and height. Collision callers require a nonempty result immediately.
    if (verticalRange.deferSegments) {
        let cached;
        return { ...footprint, closed: false,
            get segments() { return cached ??= landmarkWallSegments(index, x, z, radius, y); } };
    }
    const segments = landmarkWallSegments(index, x, z, radius, y);
    return segments.length ? { ...footprint, closed: false, segments } : null;
}
