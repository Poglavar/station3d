// Completes lane connections at junctions the topology source marks `unresolved`.
// Such a node arrives with its lanes but without movements between them, which
// would turn a plain crossing into a dead end for traffic and route guidance.
// Resolved nodes are left alone: a movement missing there is a statement.

const STRAIGHT_MAX_RAD = Math.PI / 5;
const U_TURN_MIN_RAD = Math.PI * 0.86;
const CURVE_STEPS = 8;

const endNode = lane => (lane.direction === 'backward' ? lane.fromNode : lane.toNode);
const startNode = lane => (lane.direction === 'backward' ? lane.toNode : lane.fromNode);
const isRoad = lane => lane.kind !== 'foot' && lane.kind !== 'cycle' && lane.points?.length > 1;

function headingAt(points, atEnd) {
    const last = points.length - 1;
    const [a, b] = atEnd ? [points[last - 1], points[last]] : [points[0], points[1]];
    return Math.atan2(b[1] - a[1], b[0] - a[0]);
}

const wrap = angle => Math.atan2(Math.sin(angle), Math.cos(angle));

// Points are [x, z] with z pointing south, so a positive angle turns right.
function movementOf(angle) {
    if (Math.abs(angle) >= U_TURN_MIN_RAD) return null;
    if (Math.abs(angle) <= STRAIGHT_MAX_RAD) return 'through';
    return angle > 0 ? 'right' : 'left';
}

function allowedMovements(lane) {
    const turn = String(lane.turn || '');
    const allowed = ['left', 'through', 'right'].filter(movement => turn.includes(movement));
    return /merge/.test(turn) || !allowed.length ? null : allowed;
}

function bySection(lanes) {
    const groups = new Map();
    for (const lane of lanes) {
        const key = `${lane.sectionId}|${lane.direction}`;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(lane);
    }
    // Leftmost lane first: it has the most lane width to its right.
    for (const group of groups.values()) group.sort((a, b) => b.rightClearM - a.rightClearM);
    return [...groups.values()];
}

function connectorPoints(from, to) {
    const a = from.points[from.points.length - 1];
    const b = to.points[0];
    const outHeading = headingAt(from.points, true);
    const inHeading = headingAt(to.points, false);
    const reachM = Math.hypot(b[0] - a[0], b[1] - a[1]) * 0.4;
    const c1 = [a[0] + Math.cos(outHeading) * reachM, a[1] + Math.sin(outHeading) * reachM];
    const c2 = [b[0] - Math.cos(inHeading) * reachM, b[1] - Math.sin(inHeading) * reachM];
    const points = [];
    for (let i = 0; i <= CURVE_STEPS; i += 1) {
        const t = i / CURVE_STEPS;
        const u = 1 - t;
        points.push([0, 1].map(axis => u * u * u * a[axis] + 3 * u * u * t * c1[axis]
            + 3 * u * t * t * c2[axis] + t * t * t * b[axis]));
    }
    return points;
}

const lengthOf = points => points.reduce((sum, point, i) => (
    i ? sum + Math.hypot(point[0] - points[i - 1][0], point[1] - points[i - 1][1]) : 0
), 0);

// Pairs of [fromLane, toLane] for one approach and one road leaving the node.
function lanePairs(approach, exit, movement) {
    const users = approach.filter(lane => allowedMovements(lane)?.includes(movement) ?? true);
    if (!users.length) return [];
    // Turning cars use the lane on that side unless arrows say otherwise.
    const turning = movement === 'through'
        ? users
        : users.filter(lane => allowedMovements(lane)
            || lane === (movement === 'left' ? approach[0] : approach[approach.length - 1]));
    // Lanes keep their order. Where the numbers differ, through traffic and right
    // turns line up from the right, left turns from the left.
    return turning.map((lane, index) => {
        const target = movement === 'left' ? index : exit.length - (turning.length - index);
        return [lane, exit[Math.max(0, Math.min(exit.length - 1, target))]];
    });
}

export function inferLaneConnections({ lanes = [], connections = [], nodes = [] } = {}) {
    const unresolved = new Set(nodes.filter(node => node?.unresolved === true).map(node => node.id));
    if (!unresolved.size) return [];
    const connected = new Set(connections.map(connection => connection.fromLaneId));
    const arriving = new Map();
    const leaving = new Map();
    const collect = (map, node, lane) => {
        if (!unresolved.has(node)) return;
        if (!map.has(node)) map.set(node, []);
        map.get(node).push(lane);
    };
    for (const lane of lanes) {
        if (!isRoad(lane)) continue;
        collect(arriving, endNode(lane), lane);
        collect(leaving, startNode(lane), lane);
    }

    const inferred = [];
    const add = (nodeId, movement, from, to) => {
        const points = connectorPoints(from, to);
        const lengthM = lengthOf(points);
        // Lanes that already touch need no curve between them.
        const line = lengthM > 0.05 ? points : [points[0], [points[0][0] + 0.01, points[0][1]]];
        inferred.push({
            id: `connection:inferred:${nodeId}:${from.id}->${to.id}`,
            fromLaneId: from.id,
            toLaneId: to.id,
            nodeId,
            type: movement === 'through' ? 'continue' : 'turn',
            geometryKind: 'inferred',
            turnType: movement,
            lengthM,
            points: line,
        });
    };
    for (const [nodeId, arrivals] of arriving) {
        const exits = bySection(leaving.get(nodeId) || []);
        for (const approach of bySection(arrivals)) {
            const heading = headingAt(approach[0].points, true);
            const ways = exits
                .filter(exit => exit[0].sectionId !== approach[0].sectionId)
                .map(exit => {
                    const angle = wrap(headingAt(exit[0].points, false) - heading);
                    return { exit, angle, movement: movementOf(angle) };
                })
                .filter(way => way.movement);
            const served = new Set(approach.filter(lane => connected.has(lane.id)));
            for (const { exit, movement } of ways) {
                for (const [from, to] of lanePairs(approach, exit, movement)) {
                    if (connected.has(from.id)) continue;
                    add(nodeId, movement, from, to);
                    served.add(from);
                }
            }
            // No lane may be left without a way on, such as the middle lane of three
            // at a T-junction: it follows the straightest road.
            const straightest = ways.sort((a, b) => Math.abs(a.angle) - Math.abs(b.angle))[0];
            if (!straightest) continue;
            approach.forEach((lane, index) => {
                if (served.has(lane)) return;
                const { exit, movement } = straightest;
                add(nodeId, movement, lane, exit[Math.min(exit.length - 1, index)]);
            });
        }
    }
    return inferred;
}
