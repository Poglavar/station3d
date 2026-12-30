// Building walls as a vehicle meets them. Mapped lanes lead through archways,
// courtyard gates and houses that the building data draws as closed walls; the
// lane stays open to vehicles and the rest of the wall stands.

const LANE_HALF_WIDTH_M = 1.5;
const CELL_M = 32;
const MIN_WALL_M = 0.2;
// How a wall must stand to the road surface to be in a vehicle's way.
const CURB_M = 0.3;
const CAR_HEIGHT_M = 2.2;

// lanePaths: [[[x, z], …], …].
export function createLaneSegmentIndex(lanePaths) {
    const cells = new Map();
    for (const path of lanePaths) {
        for (let i = 1; i < path.length; i += 1) {
            const segment = [path[i - 1][0], path[i - 1][1], path[i][0], path[i][1]];
            forEachCell(segment, LANE_HALF_WIDTH_M, key => {
                if (!cells.has(key)) cells.set(key, []);
                cells.get(key).push(segment);
            });
        }
    }
    return cells;
}

function forEachCell([ax, az, bx, bz], padM, visit) {
    for (let cx = Math.floor((Math.min(ax, bx) - padM) / CELL_M); cx <= Math.floor((Math.max(ax, bx) + padM) / CELL_M); cx += 1) {
        for (let cz = Math.floor((Math.min(az, bz) - padM) / CELL_M); cz <= Math.floor((Math.max(az, bz) + padM) / CELL_M); cz += 1) {
            visit(`${cx}:${cz}`);
        }
    }
}

// Where along the wall (0–1) `from + t * slope` lies between lo and hi.
function between(from, slope, lo, hi) {
    if (Math.abs(slope) < 1e-9) return from > lo && from < hi ? [0, 1] : null;
    const a = (lo - from) / slope;
    const b = (hi - from) / slope;
    const range = [Math.max(0, Math.min(a, b)), Math.min(1, Math.max(a, b))];
    return range[0] < range[1] ? range : null;
}

function stretchInLane(wall, [ax, az, bx, bz]) {
    const lengthM = Math.hypot(bx - ax, bz - az);
    if (!(lengthM > 0)) return null;
    const ux = (bx - ax) / lengthM;
    const uz = (bz - az) / lengthM;
    const wx = wall.bx - wall.ax;
    const wz = wall.bz - wall.az;
    const along = between((wall.ax - ax) * ux + (wall.az - az) * uz, wx * ux + wz * uz, 0, lengthM);
    const across = between((wall.az - az) * ux - (wall.ax - ax) * uz, wz * ux - wx * uz, -LANE_HALF_WIDTH_M, LANE_HALF_WIDTH_M);
    if (!along || !across) return null;
    const range = [Math.max(along[0], across[0]), Math.min(along[1], across[1])];
    return range[0] < range[1] ? range : null;
}

// The parts of `wall` ({ ax, az, bx, bz, baseY, topY }) that still stand once the
// lanes are open. `roadYAt(x, z)` gives the road surface: a wall below a bridge
// or a beam above the road is not in the way and keeps standing.
export function openWallForLanes(wall, laneSegments, roadYAt) {
    const lanes = new Set();
    forEachCell([wall.ax, wall.az, wall.bx, wall.bz], 0, key => {
        for (const segment of laneSegments.get(key) || []) lanes.add(segment);
    });
    const openings = [];
    for (const lane of lanes) {
        const range = stretchInLane(wall, lane);
        if (!range) continue;
        const middle = (range[0] + range[1]) * 0.5;
        const roadY = roadYAt(wall.ax + (wall.bx - wall.ax) * middle, wall.az + (wall.bz - wall.az) * middle);
        if (!Number.isFinite(roadY) || wall.topY < roadY + CURB_M || wall.baseY > roadY + CAR_HEIGHT_M) continue;
        openings.push(range);
    }
    if (!openings.length) return [wall];
    openings.sort((a, b) => a[0] - b[0]);
    const lengthM = Math.hypot(wall.bx - wall.ax, wall.bz - wall.az);
    const parts = [];
    let from = 0;
    for (const [start, end] of [...openings, [1, 1]]) {
        if ((start - from) * lengthM > MIN_WALL_M) {
            parts.push({
                ...wall,
                ax: wall.ax + (wall.bx - wall.ax) * from,
                az: wall.az + (wall.bz - wall.az) * from,
                bx: wall.ax + (wall.bx - wall.ax) * start,
                bz: wall.az + (wall.bz - wall.az) * start,
            });
        }
        from = Math.max(from, end);
    }
    return parts;
}
