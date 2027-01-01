// Keeps ambient trams out of a crossing they cannot clear. A tram claims the whole
// stretch of track shared with lines that cross or join it before its nose enters it, and
// only when there is room for its full length beyond, and keeps it until its tail is out. Three trams that each enter a
// junction as far as they can would otherwise block each other for good.

import { tramAsVehicles } from './tram-yield.js';

const STEP_M = 2;
const FOUL_M = 3.4;            // closer than this, bodies on two tracks touch
const PARALLEL_DOT = 0.9;      // same or opposite direction: no crossing
const OPPOSITE_DOT = -0.978;   // of two tracks: a tram that turns off sweeps over the other one early
const MEET_M = 1.5;            // centre lines this close belong to tracks that meet, at whatever angle
const JOIN_FOUL_M = 2.9;       // the same for tracks side by side that are about to join
const JOIN_WITHIN_M = 60;
const STOP_BEFORE_M = 2;
const EXIT_GAP_M = 3;
const BRAKE_MPS2 = 1.3;
const MAX_STRETCH_M = 220;
const STANDING_MPS = 1.5;
const OVERDUE_WAIT_S = 20;
const HEEDLESS_LEAD_S = 5;

const crosses = (a, b) => Math.abs(a.tx * b.tx + a.tz * b.tz) < PARALLEL_DOT;
const near = (a, b, distanceM) => (a.x - b.x) ** 2 + (a.z - b.z) ** 2 < distanceM * distanceM;

function boundsOf(points) {
    const bounds = { minX: Infinity, maxX: -Infinity, minZ: Infinity, maxZ: -Infinity };
    for (const p of points) {
        bounds.minX = Math.min(bounds.minX, p.x); bounds.maxX = Math.max(bounds.maxX, p.x);
        bounds.minZ = Math.min(bounds.minZ, p.z); bounds.maxZ = Math.max(bounds.maxZ, p.z);
    }
    return bounds;
}

const boundsMeet = (a, b) => a.minX - FOUL_M < b.maxX && b.minX - FOUL_M < a.maxX
    && a.minZ - FOUL_M < b.maxZ && b.minZ - FOUL_M < a.maxZ;

// Along the middle of the tram, from its tail to its nose.
function bodyPoints(tram) {
    const points = [];
    for (const { x, z, fwdX, fwdZ, lengthM } of tramAsVehicles(tram).reverse()) {
        for (let s = -lengthM / 2; s <= lengthM / 2; s += STEP_M) {
            points.push({ x: x + fwdX * s, z: z + fwdZ * s, tx: fwdX, tz: fwdZ });
        }
    }
    // One that takes no turns has the way before it as good as taken.
    if (tram.takesNoTurns) {
        const nose = points.at(-1);
        for (let s = STEP_M; s < tram.curSpeed * HEEDLESS_LEAD_S; s += STEP_M) {
            points.push({ ...nose, x: nose.x + nose.tx * s, z: nose.z + nose.tz * s });
        }
    }
    return points;
}

// Highest speed from which a tram still stops within the distance.
export function tramStopSpeedLimitMps(distanceM) {
    return distanceM <= 0.3 ? 0 : Math.sqrt(2 * BRAKE_MPS2 * (distanceM - 0.3));
}

export class TramCrossings {
    // edges: [{ total, next }] or null, next the edges that follow; sampleAt(edge, distanceM) returns { x, z, tx, tz }.
    constructor(edges, sampleAt) {
        this.edges = edges;
        this.claims = new Map();
        this.waiting = new Map();
        this.comesTo = edges.map((edge, index) => (edge ? this.edgesWithin(index, JOIN_WITHIN_M) : null));
        this.points = edges.map((edge, index) => {
            if (!edge) return null;
            const points = [];
            for (let s = 0; s <= edge.total; s += STEP_M) points.push({ ...sampleAt(edge, s), edge: index });
            return points;
        });
        const cells = new Map();
        const cellKey = (x, z) => x * 65536 + z;
        const cellOf = value => Math.floor(value / FOUL_M);
        this.points.forEach((points, edge) => points?.forEach(point => {
            const key = cellKey(cellOf(point.x), cellOf(point.z));
            if (!cells.has(key)) cells.set(key, []);
            cells.get(key).push({ point, edge });
        }));
        const nearbyPoints = (point, edge) => {
            const found = [];
            for (let x = -1; x <= 1; x += 1) {
                for (let z = -1; z <= 1; z += 1) {
                    for (const other of cells.get(cellKey(cellOf(point.x) + x, cellOf(point.z) + z)) || []) {
                        if (other.edge !== edge) found.push(other.point);
                    }
                }
            }
            return found;
        };
        const nearby = this.points.map((points, edge) => (points || []).map(point => nearbyPoints(point, edge)));
        this.meeting = this.points.map((points, edge) => new Set((points || []).flatMap((point, i) => (
            nearby[edge][i].filter(other => near(point, other, MEET_M)).map(other => other.edge)))));
        this.crossing = this.points.map((points, edge) => points?.map((point, i) => (
            nearby[edge][i].some(other => this.fouls(point, other)))) ?? null);
    }

    // Carries the rights of way over from the crossings of the same edges before others joined them.
    takeOver({ claims, waiting }) {
        this.claims = claims;
        this.waiting = waiting;
    }

    edgesWithin(index, reachM) {
        const found = new Set();
        const open = [[index, 0]];
        while (open.length) {
            const [at, fromM] = open.pop();
            for (const next of this.edges[at].next || []) {
                if (!this.edges[next] || next === index || found.has(next)) continue;
                found.add(next);
                if (fromM + this.edges[next].total < reachM) open.push([next, fromM + this.edges[next].total]);
            }
        }
        return found;
    }

    // Trams at these two track points would touch, coming over tracks that cross or join.
    // One behind the other on the same way is no matter of taking turns.
    fouls(a, b) {
        if (!near(a, b, FOUL_M)) return false;
        if (crosses(a, b)) return true;
        if (a.edge === undefined || b.edge === undefined || a.edge === b.edge) return false;
        const dot = a.tx * b.tx + a.tz * b.tz;
        if (dot < 0) return dot > OPPOSITE_DOT || (this.meeting[a.edge].has(b.edge) && near(a, b, JOIN_FOUL_M));
        if (!near(a, b, JOIN_FOUL_M)) return false;
        const [fromA, fromB] = [this.comesTo[a.edge], this.comesTo[b.edge]];
        if (fromA.has(b.edge) || fromB.has(a.edge)) return false;
        for (const edge of fromA) if (fromB.has(edge)) return true;
        return false;
    }

    // True when a tram of this length would stand on a crossing, with its nose distanceM along
    // the first edge of its trail (the edges under it, nose first).
    standsOnCrossing(trail, distanceM, lengthM) {
        let noseM = distanceM;
        let leftM = lengthM;
        for (const edge of trail) {
            const flags = this.crossing[edge];
            if (!flags) return false;
            const from = Math.max(0, Math.floor((noseM - leftM) / STEP_M));
            if (flags.slice(from, Math.ceil(noseM / STEP_M) + 1).some(Boolean)) return true;
            leftM -= noseM;
            if (leftM <= 0) return false;
            noseM = this.edges[trail[trail.indexOf(edge) + 1]]?.total ?? 0;
        }
        return false;
    }

    release(id) {
        this.claims.delete(id);
        this.waiting.delete(id);
    }

    // How far ahead the tram has the right of way over crossings, standing or not.
    claimedAheadM(tram) {
        return Math.max(0, (this.claims.get(tram.id)?.untilM ?? 0) - (tram.travelledM || 0));
    }

    // How far the tram may travel before it must stand still: Infinity when its way
    // is clear. route lists the edges it will follow, starting with the present one.
    distanceToHold(tram, route, trams, nowS) {
        this.nowS = nowS;
        const claim = this.claims.get(tram.id) || { stretches: [], untilM: -Infinity };
        claim.stretches = claim.stretches.filter(stretch => stretch.clearAtM > tram.travelledM);
        const speed = Math.max(0, tram.curSpeed);
        const lookM = speed * speed / (2 * BRAKE_MPS2) + 6;
        let stretch = null;
        let clearM = 0;
        let baseM = -tram.dist;
        const beyond = [];
        scan: for (const edge of route) {
            const points = this.points[edge];
            if (!points) break;
            for (let i = 0; i < points.length; i += 1) {
                const aheadM = baseM + i * STEP_M;
                if (aheadM < 0) continue;
                // Sample positions drift by rounding, so the claimed end includes a step.
                if (tram.travelledM + aheadM <= claim.untilM + STEP_M) continue;
                if (!stretch && aheadM > lookM) break scan;
                if (this.crossing[edge][i]) {
                    stretch ||= { startM: aheadM, points: [] };
                    stretch.points.push(...beyond.splice(0), points[i]);
                    stretch.endM = aheadM;
                    clearM = 0;
                } else if (stretch) {
                    clearM = aheadM - stretch.endM;
                    beyond.push(points[i]);
                    if (clearM > tram.totalLength + EXIT_GAP_M || aheadM - stretch.startM > MAX_STRETCH_M) break scan;
                }
            }
            baseM += this.edges[edge].total;
        }
        if (stretch) {
            const inside = stretch.startM < 1;
            const obstacle = inside ? null : this.obstacleTo(tram, stretch.points, beyond, trams);
            if (obstacle === 'crossing') {
                const sinceS = this.waiting.get(tram.id)?.sinceS ?? nowS;
                this.waiting.set(tram.id, { sinceS, points: stretch.points, bounds: boundsOf(stretch.points) });
            } else {
                this.waiting.delete(tram.id);
            }
            if (!obstacle) {
                claim.stretches.push({
                    points: stretch.points,
                    bounds: boundsOf(stretch.points),
                    clearAtM: tram.travelledM + stretch.endM + tram.totalLength,
                });
                claim.untilM = tram.travelledM + stretch.endM;
                stretch = null;
            }
        }
        this.claims.set(tram.id, claim);
        return stretch ? Math.max(0, stretch.startM - STOP_BEFORE_M) : Infinity;
    }

    // 'crossing' while another tram has the crossing or is overdue for it, 'exit'
    // while there is no room beyond, null when the tram may go. Only the first
    // keeps a place in line: a tram that cannot leave anyway holds up nobody.
    obstacleTo(tram, points, beyond, trams) {
        const bounds = boundsOf(points);
        const meets = others => points.some(p => others.some(o => this.fouls(p, o)));
        const way = points.concat(beyond);
        for (const other of trams) {
            if (other.id === tram.id || !other.placed) continue;
            for (const held of this.claims.get(other.id)?.stretches || []) {
                if (boundsMeet(bounds, held.bounds) && meets(held.points)) return 'crossing';
            }
            const body = bodyPoints(other);
            if (boundsMeet(bounds, boundsOf(body)) && meets(body)) return 'crossing';
            // A tram standing just beyond leaves no room to clear the crossing.
            if (other.curSpeed < STANDING_MPS
                && way.some(p => near(p, body[0], FOUL_M) && p.tx * body[0].tx + p.tz * body[0].tz > 0.7)) return 'exit';
        }
        const sinceS = this.waiting.get(tram.id)?.sinceS ?? Infinity;
        for (const [otherId, other] of this.waiting) {
            if (otherId === tram.id || other.sinceS >= sinceS) continue;
            const leadS = Math.min(sinceS, this.nowS) - other.sinceS;
            if (leadS > OVERDUE_WAIT_S && boundsMeet(bounds, other.bounds) && meets(other.points)) return 'crossing';
        }
        return null;
    }
}
