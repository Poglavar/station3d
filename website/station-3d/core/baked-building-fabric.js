// What a building's walls and surroundings say about it, read from the geometry of one tile alone:
// which walls stand against a neighbour, which are the narrow end of a slab, and whether the
// building belongs to an old town's fabric, where houses are built wall to wall and cover most of
// the ground. The facade shader turns these facts into windows, blind gables and eras.

// Bits of a facade vertex's flags byte. Bit 1 marked surveyed roofs in tiles baked before 2026-12-26.
export const FACADE_FLAGS = Object.freeze({
    PARTY: 2, // this wall stands against a neighbour
    END: 4, // this wall is the narrow end of a slab
    OLD_FABRIC: 8, // the building stands in dense, attached fabric
    PLAIN: 16, // no house: a pedestal, chimney, shed or utility hut in bare stone
});

const CELL_M = 1;
const BLOCK_M = 20;
const NEIGHBOUR_REACH_M = 100;
const PARTY_GAPS_M = [0.8, 1.6]; // surveyed walls of attached houses rarely touch exactly
const PARTY_SHARE = 0.6;
const PARTY_MIN_HEIGHT_SHARE = 0.45; // a garage does not take the windows of the tower beside it
// A building hemmed in on all sides keeps windows wherever it rises above its neighbours.
const HEMMED_IN_HEIGHT_SHARE = 0.9;
const MIN_FREE_SHARE = 0.2;
const MIN_WALL_M = 2.5;
const END_MAX_WIDTH_M = 17;
const END_MIN_SLENDERNESS = 1.8;
// Share of ground built over plus share of wall length that is party wall, within 100 m. Measured on
// 2026-12-25: Split's and Rijeka's centres and Zagreb's lower town 0.56-0.90, the estates of Novi
// Zagreb, Split 3, Spinut and Turnic 0.18-0.50.
const OLD_CORE_SCORE = 0.60; // everything here is old town
const OLD_EDGE_SCORE = 0.52; // only houses that are themselves attached
const OLD_MIN_COVERAGE = 0.20;
const OLD_MIN_ATTACHED = 0.14;

// Footprints on a 1 m grid: which building covers a cell and how high it stands there.
function rasterizeFootprints(positions, indices, buildings) {
    let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity;
    for (const b of buildings) {
        minX = Math.min(minX, b.minX); maxX = Math.max(maxX, b.maxX);
        minZ = Math.min(minZ, b.minZ); maxZ = Math.max(maxZ, b.maxZ);
    }
    const cols = Math.max(1, Math.ceil((maxX - minX) / CELL_M));
    const rows = Math.max(1, Math.ceil((maxZ - minZ) / CELL_M));
    const owner = new Int32Array(cols * rows).fill(-1);
    const top = new Float32Array(cols * rows).fill(-Infinity);
    buildings.forEach((b, id) => {
        for (let i = b.first; i < b.end; i += 3) {
            const a = indices[i] * 3, c = indices[i + 1] * 3, d = indices[i + 2] * 3;
            const ax = positions[a], az = positions[a + 2];
            const bx = positions[c], bz = positions[c + 2];
            const cx = positions[d], cz = positions[d + 2];
            const area = (bx - ax) * (cz - az) - (bz - az) * (cx - ax);
            if (Math.abs(area) < 0.02) continue; // a wall seen from above
            const y = Math.max(positions[a + 1], positions[c + 1], positions[d + 1]);
            const c0 = Math.max(0, Math.floor((Math.min(ax, bx, cx) - minX) / CELL_M));
            const c1 = Math.min(cols - 1, Math.floor((Math.max(ax, bx, cx) - minX) / CELL_M));
            const r0 = Math.max(0, Math.floor((Math.min(az, bz, cz) - minZ) / CELL_M));
            const r1 = Math.min(rows - 1, Math.floor((Math.max(az, bz, cz) - minZ) / CELL_M));
            const sign = area > 0 ? 1 : -1;
            for (let r = r0; r <= r1; r += 1) {
                const z = minZ + (r + 0.5) * CELL_M;
                for (let col = c0; col <= c1; col += 1) {
                    const x = minX + (col + 0.5) * CELL_M;
                    if (sign * ((bx - ax) * (z - az) - (bz - az) * (x - ax)) < 0) continue;
                    if (sign * ((cx - bx) * (z - bz) - (cz - bz) * (x - bx)) < 0) continue;
                    if (sign * ((ax - cx) * (z - cz) - (az - cz) * (x - cx)) < 0) continue;
                    const cell = r * cols + col;
                    if (y > top[cell]) { top[cell] = y; owner[cell] = id; }
                }
            }
        }
    });
    const cellAt = (x, z) => {
        const col = Math.floor((x - minX) / CELL_M), r = Math.floor((z - minZ) / CELL_M);
        return col < 0 || r < 0 || col >= cols || r >= rows ? -1 : r * cols + col;
    };
    return { minX, minZ, cols, rows, owner, top, cellAt };
}

// buildings: [{ first, end, base, faces }], faces as computeBuildingFacadeAttributes collects them:
// { tx, tz, plane, start, finish, low, top }. Sets `flags` on each face and `oldFabric`,
// `coverage` and `attached` on each building.
export function classifyBuildingFabric({ positions, indices, buildings }) {
    if (!buildings.length) return;
    for (const b of buildings) {
        b.minX = b.minZ = Infinity;
        b.maxX = b.maxZ = -Infinity;
        for (let i = b.first; i < b.end; i += 1) {
            const v = indices[i] * 3;
            b.minX = Math.min(b.minX, positions[v]); b.maxX = Math.max(b.maxX, positions[v]);
            b.minZ = Math.min(b.minZ, positions[v + 2]); b.maxZ = Math.max(b.maxZ, positions[v + 2]);
        }
    }
    const grid = rasterizeFootprints(positions, indices, buildings);
    const blockCols = Math.ceil(grid.cols * CELL_M / BLOCK_M), blockRows = Math.ceil(grid.rows * CELL_M / BLOCK_M);
    const block = () => new Float64Array(blockCols * blockRows);
    const ground = block(), built = block(), wallM = block(), partyM = block();
    const blockAt = (x, z) => Math.min(blockRows - 1, Math.max(0, Math.floor((z - grid.minZ) / BLOCK_M))) * blockCols
        + Math.min(blockCols - 1, Math.max(0, Math.floor((x - grid.minX) / BLOCK_M)));
    for (let r = 0; r < grid.rows; r += 1) {
        for (let c = 0; c < grid.cols; c += 1) {
            const k = Math.floor(r * CELL_M / BLOCK_M) * blockCols + Math.floor(c * CELL_M / BLOCK_M);
            ground[k] += 1;
            if (grid.owner[r * grid.cols + c] >= 0) built[k] += 1;
        }
    }

    buildings.forEach((b, id) => {
        let perimeter = 0, free = 0;
        const attachedFaces = [];
        for (const face of b.faces) {
            face.flags = 0;
            const length = face.finish - face.start;
            // The outward normal and a point on the wall from its tangent and plane.
            const nx = face.tz, nz = -face.tx;
            const at = (along, out) => [
                nx * (face.plane + out) + face.tx * along,
                nz * (face.plane + out) + face.tz * along,
            ];
            if (length < MIN_WALL_M || face.top - face.low < MIN_WALL_M || face.low > b.base + 1.5) continue;

            const samples = Math.max(2, Math.round(length / 1.5));
            let touching = 0, hidden = 0;
            for (let i = 0; i < samples; i += 1) {
                const along = face.start + length * (i + 0.5) / samples;
                let share = 0; // of the wall's height that the neighbour covers here
                for (const gap of PARTY_GAPS_M) {
                    const cell = grid.cellAt(...at(along, gap));
                    if (cell < 0 || grid.owner[cell] < 0 || grid.owner[cell] === id) continue;
                    share = Math.max(share, (grid.top[cell] - face.low) / (face.top - face.low));
                }
                if (share >= PARTY_MIN_HEIGHT_SHARE) touching += 1;
                if (share >= HEMMED_IN_HEIGHT_SHARE) hidden += 1;
            }
            const [mx, mz] = at((face.start + face.finish) / 2, 0);
            const k = blockAt(mx, mz);
            wallM[k] += length;
            perimeter += length;
            if (touching >= samples * PARTY_SHARE) {
                face.flags |= FACADE_FLAGS.PARTY;
                partyM[k] += length;
                attachedFaces.push([face, hidden >= samples * PARTY_SHARE]);
                continue;
            }
            free += length;

            // The end of a slab is as wide as the slab, lies at its far edge, and the slab runs deep behind it.
            let near = Infinity, far = -Infinity, left = Infinity, right = -Infinity;
            for (let i = b.first; i < b.end; i += 1) {
                const v = indices[i] * 3;
                const out = nx * positions[v] + nz * positions[v + 2];
                const along = face.tx * positions[v] + face.tz * positions[v + 2];
                near = Math.min(near, out); far = Math.max(far, out);
                left = Math.min(left, along); right = Math.max(right, along);
            }
            const width = right - left;
            if (width <= END_MAX_WIDTH_M && length >= width * 0.7 && far - near >= width * END_MIN_SLENDERNESS
                && face.plane >= far - 1.2) face.flags |= FACADE_FLAGS.END;
        }
        b.attachedItself = attachedFaces.length > 0;
        if (free < perimeter * MIN_FREE_SHARE) {
            for (const [face, covered] of attachedFaces) if (!covered) face.flags &= ~FACADE_FLAGS.PARTY;
        }
    });

    const reach = Math.round(NEIGHBOUR_REACH_M / BLOCK_M);
    for (const b of buildings) {
        const c0 = Math.floor(((b.minX + b.maxX) / 2 - grid.minX) / BLOCK_M), r0 = Math.floor(((b.minZ + b.maxZ) / 2 - grid.minZ) / BLOCK_M);
        let area = 0, covered = 0, walls = 0, party = 0;
        for (let r = Math.max(0, r0 - reach); r <= Math.min(blockRows - 1, r0 + reach); r += 1) {
            for (let c = Math.max(0, c0 - reach); c <= Math.min(blockCols - 1, c0 + reach); c += 1) {
                if ((r - r0) ** 2 + (c - c0) ** 2 > reach * reach) continue;
                const k = r * blockCols + c;
                area += ground[k]; covered += built[k]; walls += wallM[k]; party += partyM[k];
            }
        }
        b.coverage = area > 0 ? covered / area : 0;
        b.attached = walls > 0 ? party / walls : 0;
        const score = b.coverage + b.attached;
        b.oldFabric = b.coverage >= OLD_MIN_COVERAGE && b.attached >= OLD_MIN_ATTACHED
            && (score >= OLD_CORE_SCORE || (score >= OLD_EDGE_SCORE && b.attachedItself));
    }
}
