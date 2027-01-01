// The track an articulated city tram stands on behind its nose. Sections are placed by
// distance along it, and a tram is often longer than the stretch of track its nose has
// reached and the one before, so the trail goes as far back as the tram is long.

import { sampleLocalPolyline } from './baked-traffic-network.js';

// For each edge, the edges that lead into it.
export function incomingEdges(edges) {
    const incoming = edges.map(() => []);
    edges.forEach((edge, i) => {
        for (const next of edge?.next || []) if (edges[next]) incoming[next].push(i);
    });
    return incoming;
}

function straightestInto(edges, incoming, trail) {
    const start = { x: 0, z: 0, tx: 1, tz: 0 };
    const end = { x: 0, z: 0, tx: 1, tz: 0 };
    sampleLocalPolyline(edges[trail.at(-1)], 0, start);
    let best = -1;
    let bestDot = -Infinity;
    for (const i of incoming[trail.at(-1)]) {
        if (trail.includes(i)) continue;
        sampleLocalPolyline(edges[i], edges[i].total, end);
        const dot = end.tx * start.tx + end.tz * start.tz;
        if (dot > bestDot) { bestDot = dot; best = i; }
    }
    return best;
}

// Edge indices from the one under the nose backwards, reaching at least `lengthM` behind
// the nose where the network does. `trail` is the tram's trail of the last frame: the track
// it really came over is kept, and only what lies behind that is chosen here.
export function followTramTrail(trail, { edges, incoming, edgeIdx, prevEdgeIdx = -1, distM, lengthM }) {
    let next;
    if (trail?.[0] === edgeIdx) next = trail.slice();
    else if (trail?.[1] === edgeIdx) next = trail.slice(1); // backed over the joint
    else if (trail?.length && trail[0] === prevEdgeIdx) next = [edgeIdx, ...trail];
    else next = edges[prevEdgeIdx] ? [edgeIdx, prevEdgeIdx] : [edgeIdx];
    let reachM = distM;
    for (let i = 1; ; i += 1) {
        if (reachM >= lengthM) return next.slice(0, i);
        if (i === next.length) {
            const before = straightestInto(edges, incoming, next);
            if (before < 0) return next;
            next.push(before);
        }
        reachM += edges[next[i]].total;
    }
}

// The track point `distM` along the edge under the nose; negative distances run back along
// the trail, and straight on where the network ends.
export function sampleTramTrail(edges, trail, distM, out) {
    let i = 0;
    let d = distM;
    while (d < 0 && i + 1 < trail.length) {
        i += 1;
        d += edges[trail[i]].total;
    }
    if (!sampleLocalPolyline(edges[trail[i]], Math.max(0, d), out)) return false;
    if (d < 0) {
        out.x += out.tx * d;
        out.z += out.tz * d;
    }
    return true;
}

// Height of the rails from heights measured around a place, as [distance, height] pairs up to
// `reachM` away; the near ones count most. Between a bridge and its embankment the ground can have
// a gap a metre or two wide and metres deep: what is far off the middle height does not count.
const RAIL_HEIGHT_SPREAD_M = 0.6;

export function evenedHeight(samples, reachM) {
    const found = samples.filter(([, y]) => Number.isFinite(y));
    if (!found.length) return null;
    const middle = found.map(([, y]) => y).sort((a, b) => a - b)[found.length >> 1];
    let sum = 0;
    let weights = 0;
    for (const [offM, y] of found) {
        if (Math.abs(y - middle) > RAIL_HEIGHT_SPREAD_M) continue;
        const weight = reachM + 1 - Math.abs(offM);
        sum += y * weight;
        weights += weight;
    }
    return sum / weights;
}
