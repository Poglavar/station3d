// Right of way for ambient cars at junctions. A car claims its connector before
// it leaves the stop line and only when the far side has room for it, so two
// crossing cars never meet nose to nose with neither able to move.

const CROSSING_CLEARANCE_M = 2.6;
const STOP_LINE_GAP_M = 0.4;
const EXIT_GAP_M = 1.0;
const APPROACH_BRAKE_MPS2 = 3.2;
const MOVING_EXIT_MPS = 2.5;
const OVERDUE_WAIT_S = 6;
// Longest line of cars that still counts as an orderly queue. The limit keeps a
// closed ring of cars from calling itself one.
export const MAX_QUEUE_HOPS = 24;
const DEADLOCK_AFTER_S = 8;
const QUEUE_GAP_M = 8;
const ABANDONED_AFTER_S = 25;
const DEADLOCK_RADIUS_M = 12;

function segmentDistanceSq(a, b, c, d) {
    const pointSegment = (p, u, v) => {
        const dx = v[0] - u[0];
        const dz = v[1] - u[1];
        const lengthSq = dx * dx + dz * dz;
        const t = lengthSq > 0
            ? Math.max(0, Math.min(1, ((p[0] - u[0]) * dx + (p[1] - u[1]) * dz) / lengthSq))
            : 0;
        return (p[0] - u[0] - dx * t) ** 2 + (p[1] - u[1] - dz * t) ** 2;
    };
    const side = (u, v, p) => (v[0] - u[0]) * (p[1] - u[1]) - (v[1] - u[1]) * (p[0] - u[0]);
    if (side(a, b, c) * side(a, b, d) < 0 && side(c, d, a) * side(c, d, b) < 0) return 0;
    return Math.min(
        pointSegment(a, c, d), pointSegment(b, c, d),
        pointSegment(c, a, b), pointSegment(d, a, b),
    );
}

function pathsMeet(a, b, clearanceM) {
    const limitSq = clearanceM * clearanceM;
    for (let i = 1; i < a.length; i += 1) {
        for (let j = 1; j < b.length; j += 1) {
            if (segmentDistanceSq(a[i - 1], a[i], b[j - 1], b[j]) < limitSq) return true;
        }
    }
    return false;
}

function boundsOf(points) {
    let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
    for (const [x, z] of points) {
        minX = Math.min(minX, x); maxX = Math.max(maxX, x);
        minZ = Math.min(minZ, z); maxZ = Math.max(maxZ, z);
    }
    return { minX, maxX, minZ, maxZ };
}

// True when a vehicle that claims nothing, such as the player's car, stands on the
// crossing or will be there within a few seconds at its present speed and heading.
// One that has stood there for long is an obstacle to drive around instead.
export function crossingMeetsApproach(points, vehicle, horizonS = 3.2) {
    if (!vehicle || points.length < 2 || vehicle.stuckForS > ABANDONED_AFTER_S) return false;
    const halfLengthM = (Number(vehicle.lengthM) || 4.5) * 0.5;
    const reachM = halfLengthM + Math.max(0, Number(vehicle.speedMps) || 0) * horizonS;
    return pathsMeet(points, [
        [vehicle.x - vehicle.fwdX * halfLengthM, vehicle.z - vehicle.fwdZ * halfLengthM],
        [vehicle.x + vehicle.fwdX * reachM, vehicle.z + vehicle.fwdZ * reachM],
    ], CROSSING_CLEARANCE_M);
}

export class JunctionReservations {
    // connectorPoints(fromEdge, toEdge) returns the connector as [[x, z], …].
    constructor(connectorPoints) {
        this.connectorPoints = connectorPoints;
        this.connectors = new Map();
        this.meetings = new Map();
        this.holders = new Map();
        this.waiting = new Map();
    }

    connector(from, to) {
        const key = `${from}>${to}`;
        let entry = this.connectors.get(key);
        if (!entry) {
            const points = this.connectorPoints(from, to) || [];
            entry = { key, from, to, points, bounds: boundsOf(points) };
            this.connectors.set(key, entry);
        }
        return entry;
    }

    // Cars leaving the same lane queue behind each other and need no claim.
    meets(a, b) {
        if (a.from === b.from) return false;
        if (a.to === b.to) return true;
        const pairKey = a.key < b.key ? `${a.key}|${b.key}` : `${b.key}|${a.key}`;
        let result = this.meetings.get(pairKey);
        if (result === undefined) {
            const pad = CROSSING_CLEARANCE_M;
            result = a.bounds.minX - pad < b.bounds.maxX && b.bounds.minX - pad < a.bounds.maxX
                && a.bounds.minZ - pad < b.bounds.maxZ && b.bounds.minZ - pad < a.bounds.maxZ
                && pathsMeet(a.points, b.points, pad);
            this.meetings.set(pairKey, result);
        }
        return result;
    }

    holds(id, from, to) {
        return Boolean(this.holders.get(id)?.some(claim => claim.connector.from === from && claim.connector.to === to));
    }

    holdsFrom(id, from) {
        return Boolean(this.holders.get(id)?.some(claim => claim.connector.from === from));
    }

    // Claims every connector of the route [[from, to], …] or none of them. Refused
    // while a crossing car holds any part of it, or while a crossing car has been
    // waiting clearly longer. A refusal keeps the place in line. standsBehind(otherId)
    // names cars that cannot move before this one does; giving way to them would
    // leave both standing.
    request(id, legs, nowS, standsBehind = () => false) {
        const wanted = legs.filter(([from, to]) => !this.holds(id, from, to))
            .map(([from, to]) => this.connector(from, to));
        if (!wanted.length) return true;
        const crosses = connector => wanted.some(own => this.meets(own, connector));
        let wait = this.waiting.get(id);
        if (!wait) this.waiting.set(id, wait = { sinceS: nowS });
        wait.connectors = wanted;
        wait.refusedBy = null;
        for (const [otherId, claims] of this.holders) {
            if (otherId !== id && claims.some(claim => crosses(claim.connector)) && !standsBehind(otherId)) {
                wait.refusedBy = otherId;
                return false;
            }
        }
        for (const [otherId, other] of this.waiting) {
            if (otherId === id || nowS - other.sinceS <= OVERDUE_WAIT_S || other.sinceS >= wait.sinceS) continue;
            if (other.connectors.some(crosses) && !standsBehind(otherId)) {
                wait.refusedBy = otherId;
                return false;
            }
        }
        this.waiting.delete(id);
        this.holders.set(id, [
            ...(this.holders.get(id) || []),
            ...wanted.map(connector => ({ connector, clearAtM: Infinity })),
        ]);
        return true;
    }

    // The car whose claim or longer wait keeps this one at the stop line, or null.
    refusedBy(id) {
        return this.waiting.get(id)?.refusedBy ?? null;
    }

    stopWaiting(id) {
        this.waiting.delete(id);
    }

    // The connector stays claimed until the rear bumper has left it.
    leave(id, from, to, clearAtM) {
        for (const claim of this.holders.get(id) || []) {
            if (claim.connector.from === from && claim.connector.to === to) claim.clearAtM = clearAtM;
        }
    }

    advance(id, travelledM) {
        const claims = this.holders.get(id);
        if (!claims) return;
        const kept = claims.filter(claim => travelledM < claim.clearAtM);
        if (kept.length) this.holders.set(id, kept);
        else this.holders.delete(id);
    }

    release(id) {
        this.holders.delete(id);
        this.waiting.delete(id);
    }
}

// Distance the car's centre may still travel before its nose reaches the end of
// the lane. Negative once the nose is already past it.
export function stopLineDistanceM({ laneLengthM, distanceM, vehicleLengthM }) {
    return laneLengthM - vehicleLengthM * 0.5 - STOP_LINE_GAP_M - distanceM;
}

export function stopLineSpeedLimitMps(gapM) {
    return gapM <= 0.05 ? 0 : Math.sqrt(2 * APPROACH_BRAKE_MPS2 * gapM);
}

export function shouldRequestJunction(gapM, speedMps) {
    return gapM <= (speedMps * speedMps) / (2 * APPROACH_BRAKE_MPS2) + 4;
}

// Lanes inside a junction are often shorter than a car. A car must be able to
// drive on through them, so they belong to the crossing and are no place to stop.
export function laneHoldsVehicle(laneLengthM, vehicleLengthM) {
    return laneLengthM >= vehicleLengthM + EXIT_GAP_M;
}

// True when a car that drives on from this lane gets to a lane it can stop in, without
// using a lane twice. Short lanes can form a ring, and a car going round in one would
// end up standing inside the junction.
export function leadsOutOfJunction(lane, { nextOf, holdsCar, used, maxLanes = 12 }) {
    if (used.has(lane) || maxLanes <= 0) return false;
    if (holdsCar(lane)) return true;
    const now = new Set(used).add(lane);
    return nextOf(lane).some(next => leadsOutOfJunction(next, { nextOf, holdsCar, used: now, maxLanes: maxLanes - 1 }));
}

// tail is the rearmost car on the exit lane: { rearM, speedMps, queueM }, or null.
// queueM is the length all cars bound to stop on that lane take up. A rolling tail
// makes room only if the lane still holds one more car once they have stopped.
export function exitHasRoom(tail, { entryM = 0, vehicleLengthM, laneLengthM = Infinity }) {
    if (!tail) return true;
    const rearM = tail.speedMps > MOVING_EXIT_MPS ? laneLengthM - (tail.queueM || 0) : tail.rearM;
    return rearM - entryM >= vehicleLengthM + EXIT_GAP_M;
}

// Length a car that stops on a lane takes away from the ones behind it.
export function queuedLengthM(vehicleLengthM) {
    return vehicleLengthM + STOP_LINE_GAP_M;
}

// Place in the queue at a red light or stop line: 0 = not queueing, 1 = first.
export function junctionQueueHops({ first, leader }) {
    if (first) return 1;
    const ahead = Number(leader?.queueHops) || 0;
    if (ahead < 1 || ahead >= MAX_QUEUE_HOPS || !(leader.headDot > 0.7)) return 0;
    return ahead + 1;
}

// True when the car or tram cannot move before the given one does: it stands behind it,
// or waits for one that does. blockerOf(id) names the one it waits for, or null.
export function isHeldUpBy(id, holderId, blockerOf) {
    let at = id;
    for (let hop = 0; hop < MAX_QUEUE_HOPS; hop += 1) {
        at = blockerOf(at);
        if (at === null || at === undefined) return false;
        if (at === holderId) return true;
    }
    return false;
}

// True when the other car stands across this one's way or right beside it, false
// when it is simply the next car ahead in the same direction.
export function standsAcross(car, other) {
    if (car.fwdX * other.fwdX + car.fwdZ * other.fwdZ < 0.7) return true;
    const aheadM = (other.x - car.x) * car.fwdX + (other.z - car.z) * car.fwdZ;
    return aheadM < (car.lengthM + other.lengthM) * 0.5 - 0.5;
}

// True when the other car is further along the lanes this one will follow. In a bend
// such a car looks as if it stood across, yet it is only the next one in the queue.
// lanes: the car's lane and the ones it goes on to, in driving order.
export function aheadOnRoute(car, lanes, other) {
    const at = lanes.indexOf(other.edgeIdx);
    if (at < 0) return false;
    if (other.inTurn) {
        if (lanes[at + 1] !== other.turnNextEdge) return false;
        return at > 0 || !car.inTurn || other.turnDist > car.turnDist;
    }
    return at > 0 || (!car.inTurn && other.dist > car.dist);
}

// True when a standing vehicle has traffic standing right ahead of it, so whoever
// comes up behind should join the queue rather than go round.
export function standsInQueue(vehicle, index) {
    if (vehicle.speedMps > 0.5) return false;
    const ahead = index.nearestForwardConflict(vehicle, {
        selfId: `ext:${vehicle.id}`, lookaheadM: QUEUE_GAP_M, lateralMarginM: 0.2,
    });
    return Boolean(ahead && /^(car|tram):/.test(ahead.id)
        && ahead.otherSpeedMps < 0.5 && ahead.headDot > 0.7);
}

// Last resort for cars that are already wedged: only the longest-stuck wedged car
// of a knot may pull through, so the knot loosens one car at a time. All cars must
// be compared as they stood at one moment, or two of them can each see the other ahead.
export function mayPullThroughDeadlock(car, neighbours) {
    if (!car.wedged || !(car.stuckForS > DEADLOCK_AFTER_S)) return false;
    return neighbours.every(other => other.id === car.id
        || !other.wedged
        || Math.hypot(other.x - car.x, other.z - car.z) > DEADLOCK_RADIUS_M
        || other.stuckForS < car.stuckForS
        || (other.stuckForS === car.stuckForS && other.id > car.id));
}
