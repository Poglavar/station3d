// The baked lamps are invented beside one road at a time, so where two roads or a road and a tram
// track run side by side, a lamp of one can stand in the middle of the other. Signs and bins are
// spread beside the lamps. Here each of them gets a place where it is in nobody's way.

const LAMP_STRIDE = 4; // x, y, z, yaw; the arm points over the road
const CARRIAGEWAY = new Set(['asphalt', 'rail', 'cycleway', 'water']);
const EDGE_M = 0.6;
const STEP_M = 0.5;
const MAX_MOVE_M = 4;
const EIGHT_WAYS = Array.from({ length: 8 }, (_, i) => [Math.cos(i * Math.PI / 4), Math.sin(i * Math.PI / 4)]);

const CELL_M = 0.5;

// Tram tracks are strips laid over whatever ground is there, so the ground alone does not show them.
// Returns `collision` with those places answered as 'rail'.
export function withTramTracks(decoded, collision, offsetX = 0, offsetZ = 0) {
    const beds = (decoded?.surfaces || []).filter(s => s?.kind === 'tramBed' && s.positions?.length && s.indices?.length);
    if (!beds.length) return collision;
    const cols = Math.ceil(decoded.spanX / CELL_M);
    const rows = Math.ceil(decoded.spanZ / CELL_M);
    const tracks = new Uint8Array(cols * rows);
    for (const { positions: p, indices } of beds) {
        for (let i = 0; i + 2 < indices.length; i += 3) markTriangle(tracks, cols, rows, p, indices[i] * 3, indices[i + 1] * 3, indices[i + 2] * 3);
    }
    return {
        ...collision,
        groundAt(x, z) {
            const ground = collision.groundAt(x, z);
            const col = Math.floor((x - offsetX) / CELL_M);
            const row = Math.floor((z - offsetZ) / CELL_M);
            const onTrack = col >= 0 && col < cols && row >= 0 && row < rows && tracks[row * cols + col];
            return ground && onTrack ? { ...ground, kind: 'rail' } : ground;
        },
    };
}

function markTriangle(tracks, cols, rows, p, a, b, c) {
    const [ax, az, bx, bz, cx, cz] = [p[a], p[a + 2], p[b], p[b + 2], p[c], p[c + 2]];
    const area = (bx - ax) * (cz - az) - (bz - az) * (cx - ax);
    if (Math.abs(area) < 1e-6) return;
    const lastCol = Math.min(cols - 1, Math.floor(Math.max(ax, bx, cx) / CELL_M));
    const lastRow = Math.min(rows - 1, Math.floor(Math.max(az, bz, cz) / CELL_M));
    for (let row = Math.max(0, Math.floor(Math.min(az, bz, cz) / CELL_M)); row <= lastRow; row += 1) {
        const z = (row + 0.5) * CELL_M;
        for (let col = Math.max(0, Math.floor(Math.min(ax, bx, cx) / CELL_M)); col <= lastCol; col += 1) {
            const x = (col + 0.5) * CELL_M;
            const u = ((x - ax) * (cz - az) - (z - az) * (cx - ax)) / area;
            const v = ((bx - ax) * (z - az) - (bz - az) * (x - ax)) / area;
            if (u >= 0 && v >= 0 && u + v <= 1) tracks[row * cols + col] = 1;
        }
    }
}

const isCarriageway = (collision, x, z) => CARRIAGEWAY.has(collision?.groundAt(x, z)?.kind);

// A post right at the kerb may stay: the surfaces overlap by a few decimetres there. On a track none may.
function standsInRoad(collision, x, z) {
    return collision.groundAt(x, z)?.kind === 'rail' || isCarriageway(collision, x, z)
        && EIGHT_WAYS.every(([dx, dz]) => isCarriageway(collision, x + dx * EDGE_M, z + dz * EDGE_M));
}

// Is there room for a sign or a bin: off the carriageway, and not at the very edge of a track?
export function hasRoomForPost(collision, x, z) {
    return !isCarriageway(collision, x, z)
        && !EIGHT_WAYS.some(([dx, dz]) => collision?.groundAt(x + dx * 0.8, z + dz * 0.8)?.kind === 'rail');
}

// Lamps that stand in a road move back from their own road to the nearest pavement or are left out.
// `collision` takes scene coordinates, the lamps are local to the tile at offsetX, offsetZ.
export function standLampsBesideRoads(lamps, collision, offsetX = 0, offsetZ = 0) {
    if (!lamps?.length || !collision) return lamps;
    const kept = [];
    for (let o = 0; o + LAMP_STRIDE <= lamps.length; o += LAMP_STRIDE) {
        const [x, y, z, yaw] = lamps.subarray(o, o + LAMP_STRIDE);
        if (!standsInRoad(collision, offsetX + x, offsetZ + z)) {
            kept.push(x, y, z, yaw);
            continue;
        }
        for (let back = STEP_M; back <= MAX_MOVE_M; back += STEP_M) {
            const [bx, bz] = [x - Math.cos(yaw) * back, z + Math.sin(yaw) * back];
            const ground = collision.groundAt(offsetX + bx, offsetZ + bz);
            if (!ground || !hasRoomForPost(collision, offsetX + bx, offsetZ + bz)) continue;
            if (collision.roofYAt(offsetX + bx, offsetZ + bz) === null) kept.push(bx, ground.y, bz, yaw);
            break;
        }
    }
    return Float32Array.from(kept);
}
