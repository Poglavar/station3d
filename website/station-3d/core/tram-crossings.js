// Keeps ambient trams out of a crossing they cannot clear. A tram claims the whole
// stretch of track shared with crossing lines before its nose enters it, and only
// when there is room for its full length beyond. Three trams that each enter a
// junction as far as they can would otherwise block each other for good.

const STEP_M = 2;
const FOUL_M = 3.4;            // closer than this, bodies on two tracks touch
const PARALLEL_DOT = 0.9;      // same or opposite direction: no crossing
const STOP_BEFORE_M = 2;
const EXIT_GAP_M = 3;
const BRAKE_MPS2 = 1.3;
const MAX_STRETCH_M = 220;
const STANDING_MPS = 1.5;
const OVERDUE_WAIT_S = 20;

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

function bodyPoints(tram) {
    const dx = tram.headX - tram.tailX;
    const dz = tram.headZ - tram.tailZ;
    const lengthM = Math.hypot(dx, dz) || 1;
    const points = [];
    for (let s = 0; s <= lengthM; s += STEP_M) {
        points.push({ x: tram.tailX + dx * s / lengthM, z: tram.tailZ + dz * s / lengthM, tx: dx / lengthM, tz: dz / lengthM });
    }
    return points;
}

// Highest speed from which a tram still stops within the distance.
export function tramStopSpeedLimitMps(distanceM) {
    return distanceM <= 0.3 ? 0 : Math.sqrt(2 * BRAKE_MPS2 * (distanceM - 0.3));
}

export class TramCrossings {
    // edges: [{ total }] or null; sampleAt(edge, distanceM) returns { x, z, tx, tz }.
    constructor(edges, sampleAt) {
        this.edges = edges;
        this.claims = new Map();
        this.waiting = new Map();
        this.points = edges.map(edge => {
            if (!edge) return null;
            const points = [];
            for (let s = 0; s <= edge.total; s += STEP_M) points.push(sampleAt(edge, s));
            return points;
        });
        const cells = new Map();
        const cellKey = (x, z) => `${x},${z}`;
        const cellOf = value => Math.floor(value / FOUL_M);
        this.points.forEach((points, edge) => points?.forEach(point => {
            const key = cellKey(cellOf(point.x), cellOf(point.z));
            if (!cells.has(key)) cells.set(key, []);
            cells.get(key).push({ point, edge });
        }));
        this.crossing = this.points.map((points, edge) => points?.map(point => {
            for (let x = -1; x <= 1; x += 1) {
                for (let z = -1; z <= 1; z += 1) {
                    const cell = cells.get(cellKey(cellOf(point.x) + x, cellOf(point.z) + z)) || [];
                    if (cell.some(other => other.edge !== edge && near(point, other.point, FOUL_M)
                        && crosses(point, other.point))) return true;
                }
            }
            return false;
        }) ?? null);
    }

    // True when a tram of this length with its nose at distanceM would stand on a crossing.
    standsOnCrossing(edge, distanceM, lengthM) {
        const flags = this.crossing[edge];
        if (!flags) return false;
        const from = Math.max(0, Math.floor((distanceM - lengthM) / STEP_M));
        return flags.slice(from, Math.ceil(distanceM / STEP_M) + 1).some(Boolean);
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
        const meets = others => points.some(p => others.some(o => near(p, o, FOUL_M) && crosses(p, o)));
        const way = points.concat(beyond);
        for (const other of trams) {
            if (other.id === tram.id || !other.active) continue;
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
