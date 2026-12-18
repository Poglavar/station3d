// The lifts of a building drawn from its plans. A plan marks a lift only by
// its landing door (opening kind 'slidingDoor', with its leaves as 'door'
// parts without a hinge); the shaft is the side of that door closed in by
// walls left and right, and a lift is the same door on several storeys.
// Pure: plan metres and scene XZ in, lift descriptions out.

// A leaf part belongs to a sliding door when its middle is this close to the door's line.
const LEAF_ON_DOOR_M = 0.2;
// The same lift on two storeys: their doors' middles this close in plan.
const SAME_LIFT_M = 0.35;
// Probing for the shaft: this far behind the door, side walls within the
// door's half width plus this much on both sides, and a back wall within SHAFT_MAX_DEPTH_M.
const SHAFT_PROBE_M = 0.7;
const SHAFT_SIDE_SLACK_M = 0.9;
const SHAFT_MAX_DEPTH_M = 3;
// Walls standing on the floor (not the lintel over a door).
const WALL_BASE_MAX_M = 0.1;
// Where the walker waits for the lift: this far out from the door.
const LANDING_M = 0.8;

function finite(value) {
    return typeof value === 'number' && Number.isFinite(value);
}

function middleOf(ring) {
    let x = 0, z = 0;
    for (const point of ring) { x += point[0]; z += point[1]; }
    return [x / ring.length, z / ring.length];
}

function distanceToSegment([x, z], [ax, az], [bx, bz]) {
    const dx = bx - ax, dz = bz - az, length2 = dx * dx + dz * dz;
    const t = length2 > 0 ? Math.max(0, Math.min(1, ((x - ax) * dx + (z - az) * dz) / length2)) : 0;
    return Math.hypot(x - ax - t * dx, z - az - t * dz);
}

// Distance from origin along unit direction to the nearest edge, or Infinity.
function rayHit([ox, oz], [dx, dz], edges) {
    let best = Infinity;
    for (const [[ax, az], [bx, bz]] of edges) {
        const ex = bx - ax, ez = bz - az;
        const denominator = dx * ez - dz * ex;
        if (Math.abs(denominator) < 1e-9) continue;
        const t = ((ax - ox) * ez - (az - oz) * ex) / denominator;
        const u = ((ax - ox) * dz - (az - oz) * dx) / denominator;
        if (t > 1e-4 && u >= 0 && u <= 1 && t < best) best = t;
    }
    return best;
}

function sceneRing(ring, frame) {
    return (ring || []).filter(p => Array.isArray(p) && finite(p[0]) && finite(p[1])).map(p => frame.at(p[0], p[1]));
}

// The sliding doors of one storey in scene XZ, each with its leaves' parts.
export function slidingDoorsOfPlan(plan, frame) {
    const doors = [];
    for (const opening of plan?.openings || []) {
        if (opening?.kind !== 'slidingDoor') continue;
        if (![opening.a, opening.b].every(p => Array.isArray(p) && finite(p[0]) && finite(p[1]))) continue;
        const a = frame.at(...opening.a), b = frame.at(...opening.b);
        const widthM = Math.hypot(b[0] - a[0], b[1] - a[1]);
        if (!(widthM > 0.3)) continue;
        doors.push({
            a, b, widthM,
            middle: [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2],
            heightM: finite(opening.heightM) ? opening.heightM : 2.1,
            leaves: [],
        });
    }
    for (const part of plan?.parts3d || []) {
        if (part?.kind !== 'door' || part.hinge) continue;
        const rings = (part.rings || []).map(ring => sceneRing(ring, frame)).filter(ring => ring.length >= 3);
        if (!rings.length) continue;
        const middle = middleOf(rings[0]);
        const door = doors.find(item => distanceToSegment(middle, item.a, item.b) <= LEAF_ON_DOOR_M);
        if (door) door.leaves.push({ rings, baseM: part.baseM, heightM: part.heightM });
    }
    return doors;
}

// Whether a leaf part (scene rings) is a lift door's, so the lift draws it.
export function isSlidingDoorLeaf(rings, slidingDoors) {
    const middle = middleOf(rings[0]);
    return slidingDoors.some(door => distanceToSegment(middle, door.a, door.b) <= LEAF_ON_DOOR_M);
}

function wallEdges(plan, frame) {
    const edges = [];
    for (const part of plan?.parts3d || []) {
        if (part?.kind !== 'wall' || !(finite(part.baseM) && part.baseM <= WALL_BASE_MAX_M)) continue;
        for (const ring of part.rings || []) {
            const points = sceneRing(ring, frame);
            for (let i = 0; i < points.length; i++) edges.push([points[i], points[(i + 1) % points.length]]);
        }
    }
    return edges;
}

// The shaft behind a door: { normal (unit, from the shaft out to the
// landing), widthM, depthM }, or null when neither side is closed in.
export function shaftBehindDoor(door, edges) {
    const axis = [(door.b[0] - door.a[0]) / door.widthM, (door.b[1] - door.a[1]) / door.widthM];
    const across = [-axis[1], axis[0]];
    let best = null;
    for (const sign of [1, -1]) {
        const inward = [across[0] * sign, across[1] * sign];
        const probe = [door.middle[0] + inward[0] * SHAFT_PROBE_M, door.middle[1] + inward[1] * SHAFT_PROBE_M];
        const left = rayHit(probe, axis, edges), right = rayHit(probe, [-axis[0], -axis[1]], edges);
        const reach = door.widthM / 2 + SHAFT_SIDE_SLACK_M;
        if (!(left <= reach && right <= reach)) continue;
        const back = rayHit([door.middle[0] + inward[0] * 0.15, door.middle[1] + inward[1] * 0.15], inward, edges);
        if (!(back <= SHAFT_MAX_DEPTH_M)) continue;
        const shaft = { normal: [-inward[0], -inward[1]], widthM: left + right, depthM: back + 0.15, side: left + right };
        if (!best || shaft.side < best.side) best = shaft;
    }
    if (!best) return null;
    return { normal: best.normal, widthM: best.widthM, depthM: best.depthM };
}

// The lifts across the storeys drawn: storeys [{ key, plan, frame, floorY }]
// in order. Each lift: { id, centre [x, z] (the shaft's middle), normal (unit,
// towards its landings), widthM, depthM, doorWidthM, doorHeightM, stops:
// [{ key, floorY, landing [x, z], leaves }] } with two stops or more.
export function planLifts(storeys) {
    const lifts = [];
    storeys.forEach(({ key, plan, frame, floorY }) => {
        if (!frame || !finite(floorY)) return;
        const doors = slidingDoorsOfPlan(plan, frame);
        if (!doors.length) return;
        // Read the walls only for a door no storey below has placed yet.
        let edges = null;
        for (const door of doors) {
            let lift = lifts.find(item => Math.hypot(item.door[0] - door.middle[0], item.door[1] - door.middle[1]) <= SAME_LIFT_M);
            if (!lift) {
                edges ??= wallEdges(plan, frame);
                const shaft = shaftBehindDoor(door, edges);
                if (!shaft) continue;
                const [nx, nz] = shaft.normal;
                lift = {
                    id: null,
                    door: door.middle,
                    centre: [door.middle[0] - nx * shaft.depthM / 2, door.middle[1] - nz * shaft.depthM / 2],
                    normal: shaft.normal,
                    widthM: shaft.widthM,
                    depthM: shaft.depthM,
                    doorWidthM: door.widthM,
                    doorHeightM: door.heightM,
                    stops: [],
                };
                lifts.push(lift);
            }
            if (lift.stops.some(stop => stop.key === key)) continue;
            lift.stops.push({
                key,
                floorY,
                landing: [lift.door[0] + lift.normal[0] * LANDING_M, lift.door[1] + lift.normal[1] * LANDING_M],
                leaves: door.leaves,
            });
        }
    });
    return lifts.filter(lift => lift.stops.length >= 2).map((lift, index) => {
        const { door, ...rest } = lift;
        return { ...rest, id: `lift-${index + 1}`, stops: rest.stops.sort((a, b) => a.floorY - b.floorY) };
    });
}
