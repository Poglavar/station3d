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

    // Claims every connector of the route [[from, to], …] or none of them. Refused
    // while a crossing car holds any part of it, or while a crossing car has been
    // waiting clearly longer. A refusal keeps the place in line.
    request(id, legs, nowS) {
        const wanted = legs.filter(([from, to]) => !this.holds(id, from, to))
            .map(([from, to]) => this.connector(from, to));
        if (!wanted.length) return true;
        const crosses = connector => wanted.some(own => this.meets(own, connector));
        let wait = this.waiting.get(id);
        if (!wait) this.waiting.set(id, wait = { sinceS: nowS });
        wait.connectors = wanted;
        for (const [otherId, claims] of this.holders) {
            if (otherId !== id && claims.some(claim => crosses(claim.connector))) return false;
        }
        for (const [otherId, other] of this.waiting) {
            if (otherId === id || nowS - other.sinceS <= OVERDUE_WAIT_S || other.sinceS >= wait.sinceS) continue;
            if (other.connectors.some(crosses)) return false;
        }
        this.waiting.delete(id);
        this.holders.set(id, [
            ...(this.holders.get(id) || []),
            ...wanted.map(connector => ({ connector, clearAtM: Infinity })),
        ]);
        return true;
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

// tail is the rearmost car on the exit lane: { rearM, speedMps }, or null.
export function exitHasRoom(tail, { entryM = 0, vehicleLengthM }) {
    if (!tail || tail.speedMps > MOVING_EXIT_MPS) return true;
    return tail.rearM - entryM >= vehicleLengthM + EXIT_GAP_M;
}

// Place in the queue at a red light or stop line: 0 = not queueing, 1 = first.
export function junctionQueueHops({ first, leader }) {
    if (first) return 1;
    const ahead = Number(leader?.queueHops) || 0;
    if (ahead < 1 || ahead >= MAX_QUEUE_HOPS || !(leader.headDot > 0.7)) return 0;
    return ahead + 1;
}

// True when the other car stands across this one's way or right beside it, false
// when it is simply the next car ahead in the same direction.
export function standsAcross(car, other) {
    if (car.fwdX * other.fwdX + car.fwdZ * other.fwdZ < 0.7) return true;
    const aheadM = (other.x - car.x) * car.fwdX + (other.z - car.z) * car.fwdZ;
    return aheadM < (car.lengthM + other.lengthM) * 0.5 - 0.5;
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
