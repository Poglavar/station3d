// Where a vehicle will be at given distances along its route, across lane ends, and
// how fast it can take the bends on the way.

import { sampleLocalPolyline } from './baked-traffic-network.js';
import { brakingSpeedLimitMps } from './npc-obstacle-avoidance.js';

const BEND_WINDOW_M = 4;
const LATERAL_MPS2 = 3;
const APPROACH_BRAKE_MPS2 = 3;
const SLOWEST_BEND_MPS = 3;

const paths = new WeakMap();

// A junction connector given as [x, z] points, as a path that can be sampled.
export function pathOfPoints(points) {
    let path = paths.get(points);
    if (!path) {
        const pts = points.flatMap(([x, z]) => [x, z]);
        const cum = [0];
        for (let i = 1; i < points.length; i += 1) {
            cum.push(cum[i - 1] + Math.hypot(points[i][0] - points[i - 1][0], points[i][1] - points[i - 1][1]));
        }
        path = { pts, cum, total: cum[cum.length - 1] };
        paths.set(points, path);
    }
    return path;
}

// stretches: [{ path: { pts, cum, total }, fromM }] in driving order, the first one
// starting at the vehicle. Calls visit(point, arcM) for every distance the route
// reaches and returns how many it reached; point is reused between calls.
export function sampleRouteAhead(stretches, arcsM, visit) {
    const point = { x: 0, z: 0, tx: 1, tz: 0 };
    let index = 0;
    let startArcM = 0;
    let reached = 0;
    for (const arcM of arcsM) {
        while (index < stretches.length
            && stretches[index].fromM + arcM - startArcM > stretches[index].path.total) {
            startArcM += Math.max(0, stretches[index].path.total - stretches[index].fromM);
            index += 1;
        }
        if (index >= stretches.length) break;
        const { path, fromM } = stretches[index];
        if (!sampleLocalPolyline(path, fromM + arcM - startArcM, point)) break;
        visit(point, arcM);
        reached += 1;
    }
    return reached;
}

// Highest speed at which a car holds the tightest bend of a path; Infinity when straight.
export function bendSpeedMps(path) {
    if (path.bendMps === undefined) {
        const windowM = Math.min(BEND_WINDOW_M, path.total);
        let tightest = 0;
        const from = { x: 0, z: 0, tx: 1, tz: 0 };
        const to = { ...from };
        for (let s = 0; windowM > 0.5 && s <= path.total - windowM + 1e-6; s += 0.5) {
            sampleLocalPolyline(path, s, from);
            sampleLocalPolyline(path, s + windowM, to);
            const turn = Math.abs(Math.atan2(from.tx * to.tz - from.tz * to.tx, from.tx * to.tx + from.tz * to.tz));
            tightest = Math.max(tightest, turn / windowM);
        }
        path.bendMps = tightest > 1e-3 ? Math.max(SLOWEST_BEND_MPS, Math.sqrt(LATERAL_MPS2 / tightest)) : Infinity;
    }
    return path.bendMps;
}

// Speed from which the vehicle still slows down in time for every bend ahead.
// bends: [{ path, startM }], startM being the distance to where the bend begins.
export function bendApproachSpeedMps(bends) {
    return bends.reduce((limit, { path, startM }) => {
        const speed = bendSpeedMps(path);
        if (speed === Infinity) return limit;
        return Math.min(limit, startM > 0 ? brakingSpeedLimitMps(startM, speed, APPROACH_BRAKE_MPS2) : speed);
    }, Infinity);
}
