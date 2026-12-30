// Pure offline/runtime traffic & pedestrian path network compiler and sampler
// for pre-baked Station3D cities. City-agnostic, zero Three.js or DOM dependencies.

import { DEG_TO_RAD, EARTH_RADIUS_M } from './math.js';
import { classifyWayRegime } from './baked-way-regime.js';

const DRIVABLE_TRAFFIC_HIGHWAYS = new Set([
    'primary', 'primary_link',
    'secondary', 'secondary_link',
    'tertiary', 'tertiary_link',
    'residential', 'unclassified',
]);

const PEDESTRIAN_HIGHWAYS = new Set([
    'pedestrian', 'footway', 'living_street', 'path',
]);

function geoDistM(a, b) {
    const cosLat = Math.cos(((a[1] + b[1]) * 0.5) * DEG_TO_RAD);
    const dx = (b[0] - a[0]) * DEG_TO_RAD * EARTH_RADIUS_M * cosLat;
    const dz = (a[1] - b[1]) * DEG_TO_RAD * EARTH_RADIUS_M;
    return Math.hypot(dx, dz);
}

function geoDirXZ(a, b) {
    const cosLat = Math.cos(((a[1] + b[1]) * 0.5) * DEG_TO_RAD);
    const dx = (b[0] - a[0]) * DEG_TO_RAD * EARTH_RADIUS_M * cosLat;
    const dz = (a[1] - b[1]) * DEG_TO_RAD * EARTH_RADIUS_M;
    const len = Math.hypot(dx, dz);
    return len > 1e-4 ? [dx / len, dz / len] : null;
}

function polylineLengthM(coords) {
    let total = 0;
    for (let i = 0; i < coords.length - 1; i += 1) {
        total += geoDistM(coords[i], coords[i + 1]);
    }
    return total;
}

function simplifyGeoPolyline(coords, minStepM = 3.5) {
    if (coords.length <= 2) return coords;
    const out = [coords[0]];
    for (let i = 1; i < coords.length - 1; i += 1) {
        if (geoDistM(out[out.length - 1], coords[i]) >= minStepM) {
            out.push(coords[i]);
        }
    }
    const last = coords[coords.length - 1];
    if (geoDistM(out[out.length - 1], last) >= 0.5 || out.length === 1) {
        out.push(last);
    }
    return out;
}

function roundCoords(coords) {
    return coords.map(pt => [
        Math.round(pt[0] * 1e6) / 1e6,
        Math.round(pt[1] * 1e6) / 1e6,
    ]);
}

function nodeKey7(lon, lat) {
    return `${lat.toFixed(7)},${lon.toFixed(7)}`;
}

// Rounds sharp interior polyline corners with smooth quadratic Bezier fillets
// so road vehicles and buses carve sweeping arcs instead of jerking on corners.
function smoothGeoCorners(coords, filletM = 5.5, minCos = 0.96) {
    if (!Array.isArray(coords) || coords.length < 3) return coords;
    const out = [coords[0]];
    for (let i = 1; i < coords.length - 1; i += 1) {
        const prev = out[out.length - 1];
        const curr = coords[i];
        const next = coords[i + 1];
        const lenA = geoDistM(prev, curr);
        const lenB = geoDistM(curr, next);
        const dirA = geoDirXZ(prev, curr);
        const dirB = geoDirXZ(curr, next);
        if (!dirA || !dirB || lenA < 2.0 || lenB < 2.0) {
            out.push(curr);
            continue;
        }
        const cos = dirA[0] * dirB[0] + dirA[1] * dirB[1];
        if (cos >= minCos || cos < -0.5) {
            out.push(curr);
            continue;
        }
        const pull = Math.min(filletM, lenA * 0.42, lenB * 0.42);
        const tA = pull / lenA;
        const tB = pull / lenB;
        const p0 = [curr[0] + (prev[0] - curr[0]) * tA, curr[1] + (prev[1] - curr[1]) * tA];
        const p2 = [curr[0] + (next[0] - curr[0]) * tB, curr[1] + (next[1] - curr[1]) * tB];
        const steps = cos < 0.5 ? 5 : 3;
        for (let s = 0; s <= steps; s += 1) {
            const u = s / steps;
            const mu = 1 - u;
            out.push([
                mu * mu * p0[0] + 2 * mu * u * curr[0] + u * u * p2[0],
                mu * mu * p0[1] + 2 * mu * u * curr[1] + u * u * p2[1],
            ]);
        }
    }
    out.push(coords[coords.length - 1]);
    return out;
}

// Builds a directed tram graph honoring OSM oneway tags and switch-rule junctions.
// Degree-2 non-switch nodes are compressed into smooth directed edges while
// exact (switchKey, incomingNeighborKey -> allowedOutgoingNeighborKeys) rules are
// evaluated at every junction before any coordinate rounding.
function buildDirectedTramGraph(rawTramSegs, switchRules, transitStops) {
    const switches = switchRules?.switches || {};
    const nodeByKey = new Map();
    const nodes = [];
    const getNode = (lon, lat) => {
        const key = nodeKey7(lon, lat);
        let idx = nodeByKey.get(key);
        if (idx == null) {
            idx = nodes.length;
            nodes.push({ id: idx, key, lon, lat, out: [], in: [] });
            nodeByKey.set(key, idx);
        }
        return idx;
    };

    const dirSegSet = new Set();
    const dirSegs = [];
    const addDirSeg = (u, v) => {
        if (u === v) return;
        const dk = `${u}>${v}`;
        if (dirSegSet.has(dk)) return;
        dirSegSet.add(dk);
        const id = dirSegs.length;
        const a = nodes[u];
        const b = nodes[v];
        const len = geoDistM([a.lon, a.lat], [b.lon, b.lat]);
        if (len < 0.05) return;
        dirSegs.push({ id, u, v, len, used: false });
        a.out.push(id);
        b.in.push(id);
    };

    for (const seg of rawTramSegs) {
        const pts = seg.coords;
        if (!Array.isArray(pts) || pts.length < 2) continue;
        const oneway = seg.oneway; // 1 = forward only, -1 = reverse only, 0 = both
        for (let i = 0; i < pts.length - 1; i += 1) {
            const u = getNode(pts[i][0], pts[i][1]);
            const v = getNode(pts[i + 1][0], pts[i + 1][1]);
            if (oneway >= 0) addDirSeg(u, v);
            if (oneway <= 0) addDirSeg(v, u);
        }
    }

    const isJunction = (nodeIdx) => {
        const n = nodes[nodeIdx];
        if (switches[n.key]) return true;
        // Pass-through node has exactly 1 incoming & 1 outgoing directed edge
        // (or 2 symmetric pairs on a bidirectional track).
        if (n.in.length === 1 && n.out.length === 1) {
            const inFrom = dirSegs[n.in[0]].u;
            const outTo = dirSegs[n.out[0]].v;
            return inFrom === outTo;
        }
        if (n.in.length === 2 && n.out.length === 2) {
            const neighbors = new Set([
                ...n.in.map(id => dirSegs[id].u),
                ...n.out.map(id => dirSegs[id].v),
            ]);
            return neighbors.size !== 2;
        }
        return true;
    };

    const nextUniqueSeg = (seg) => {
        const n = nodes[seg.v];
        if (isJunction(seg.v)) return -1;
        for (const outId of n.out) {
            if (dirSegs[outId].v !== seg.u) return outId;
        }
        return -1;
    };

    const edges = [];
    const outEdgesAtNode = new Map();
    const recordEdge = (segChain) => {
        if (!segChain.length) return;
        const fromNode = segChain[0].u;
        const toNode = segChain[segChain.length - 1].v;
        const inNeighborNode = segChain[segChain.length - 1].u;
        const outNeighborNode = segChain[0].v;
        const rawPts = [[nodes[fromNode].lon, nodes[fromNode].lat]];
        let lengthM = 0;
        for (const s of segChain) {
            rawPts.push([nodes[s.v].lon, nodes[s.v].lat]);
            lengthM += s.len;
        }
        if (lengthM < 0.5) return;
        const edgeIdx = edges.length;
        const simplified = simplifyGeoPolyline(rawPts, 2.2);
        edges.push({
            id: edgeIdx,
            fromNode,
            toNode,
            inNeighborKey: nodes[inNeighborNode].key,
            outNeighborKey: nodes[outNeighborNode].key,
            endDir: geoDirXZ([nodes[inNeighborNode].lon, nodes[inNeighborNode].lat], [nodes[toNode].lon, nodes[toNode].lat]),
            startDir: geoDirXZ([nodes[fromNode].lon, nodes[fromNode].lat], [nodes[outNeighborNode].lon, nodes[outNeighborNode].lat]),
            coords: roundCoords(simplified),
            lengthM: Math.round(lengthM * 10) / 10,
            next: [],
            stops: [],
        });
        let list = outEdgesAtNode.get(fromNode);
        if (!list) outEdgesAtNode.set(fromNode, list = []);
        list.push(edgeIdx);
    };

    // Start chains from every junction outgoing segment first.
    for (const seg of dirSegs) {
        if (seg.used || !isJunction(seg.u)) continue;
        const chain = [];
        let cur = seg;
        while (cur && !cur.used) {
            cur.used = true;
            chain.push(cur);
            const nxt = nextUniqueSeg(cur);
            cur = nxt >= 0 ? dirSegs[nxt] : null;
        }
        recordEdge(chain);
    }
    // Catch closed loops with no junctions.
    for (const seg of dirSegs) {
        if (seg.used) continue;
        const chain = [];
        let cur = seg;
        while (cur && !cur.used) {
            cur.used = true;
            chain.push(cur);
            const nxt = nextUniqueSeg(cur);
            cur = nxt >= 0 ? dirSegs[nxt] : null;
        }
        recordEdge(chain);
    }

    // Wire permitted junction transitions using switchRules (with smooth geometric
    // fallback only at junctions that do not have explicit rules).
    for (const e of edges) {
        const candidates = outEdgesAtNode.get(e.toNode) || [];
        if (!candidates.length) continue;
        const switchKey = nodes[e.toNode].key;
        const swMap = switches[switchKey] || null;
        const allowedList = swMap && Object.prototype.hasOwnProperty.call(swMap, e.inNeighborKey)
            ? swMap[e.inNeighborKey]
            : null;

        if (Array.isArray(allowedList)) {
            const allowedSet = new Set(allowedList);
            for (const candIdx of candidates) {
                if (allowedSet.has(edges[candIdx].outNeighborKey)) {
                    e.next.push(candIdx);
                }
            }
        } else if (swMap) {
            // Junction is ruled, and this incoming arm has no permitted exits in switchRules:
            // keep e.next empty unless a clean forward continuation exists on a non-conflicting arm.
            const usedAsOutgoing = Object.values(swMap).some(arr => Array.isArray(arr) && arr.includes(e.inNeighborKey));
            if (!usedAsOutgoing && e.endDir) {
                for (const candIdx of candidates) {
                    const cand = edges[candIdx];
                    if (cand.outNeighborKey === e.inNeighborKey) continue;
                    if (cand.startDir && (e.endDir[0] * cand.startDir[0] + e.endDir[1] * cand.startDir[1]) >= 0.45) {
                        e.next.push(candIdx);
                    }
                }
            }
        } else if (e.endDir) {
            for (const candIdx of candidates) {
                const cand = edges[candIdx];
                if (cand.outNeighborKey === e.inNeighborKey) continue;
                if (cand.startDir && (e.endDir[0] * cand.startDir[0] + e.endDir[1] * cand.startDir[1]) >= 0.30) {
                    e.next.push(candIdx);
                }
            }
        }
    }

    // Map real transit stop coordinates onto nearby tram edges so trams stop at real stops.
    if (Array.isArray(transitStops) && transitStops.length > 0) {
        for (const stop of transitStops) {
            if (!Number.isFinite(stop?.lon) || !Number.isFinite(stop?.lat)) continue;
            const sp = [stop.lon, stop.lat];
            for (const e of edges) {
                let bestDist = 18;
                let bestAlong = -1;
                let accum = 0;
                for (let i = 0; i < e.coords.length - 1; i += 1) {
                    const a = e.coords[i];
                    const b = e.coords[i + 1];
                    const segLen = geoDistM(a, b);
                    if (segLen < 0.1) continue;
                    const cosLat = Math.cos(((a[1] + b[1]) * 0.5) * DEG_TO_RAD);
                    const ax = 0, az = 0;
                    const bx = (b[0] - a[0]) * DEG_TO_RAD * EARTH_RADIUS_M * cosLat;
                    const bz = (a[1] - b[1]) * DEG_TO_RAD * EARTH_RADIUS_M;
                    const px = (sp[0] - a[0]) * DEG_TO_RAD * EARTH_RADIUS_M * cosLat;
                    const pz = (a[1] - sp[1]) * DEG_TO_RAD * EARTH_RADIUS_M;
                    const t = Math.max(0, Math.min(1, ((px - ax) * bx + (pz - az) * bz) / (bx * bx + bz * bz)));
                    const d = Math.hypot(px - bx * t, pz - bz * t);
                    if (d < bestDist) {
                        bestDist = d;
                        bestAlong = accum + segLen * t;
                    }
                    accum += segLen;
                }
                if (bestAlong >= 12 && bestAlong <= e.lengthM - 10) {
                    const r = Math.round(bestAlong);
                    if (!e.stops.some(s => Math.abs(s - r) < 25)) e.stops.push(r);
                }
            }
        }
        for (const e of edges) e.stops.sort((a, b) => a - b);
    }

    return {
        edges: edges.map(e => ({
            coords: e.coords,
            lengthM: e.lengthM,
            next: e.next,
            stops: e.stops,
        })),
    };
}

// Connects directed road lane polylines into a continuous turn graph so vehicles
// drive smoothly through intersections instead of disappearing at segment ends.
function buildDirectedRoadGraph(laneList) {
    const edges = laneList.map((lane) => {
        const smoothed = smoothGeoCorners(lane.coords, 6.0, 0.96);
        const start = smoothed[0];
        const end = smoothed[smoothed.length - 1];
        const startDir = geoDirXZ(smoothed[0], smoothed[1]);
        const endDir = geoDirXZ(smoothed[smoothed.length - 2], smoothed[smoothed.length - 1]);
        return {
            coords: roundCoords(smoothed),
            lengthM: Math.round(polylineLengthM(smoothed) * 10) / 10,
            hw: lane.hw || 'residential',
            start,
            end,
            startDir,
            endDir,
            next: [],
        };
    }).filter(e => e.lengthM >= 18 && e.startDir && e.endDir);

    const cell = (pt) => `${Math.round(pt[0] * 3000)}:${Math.round(pt[1] * 3000)}`;
    const nodeBuckets = new Map();
    const indexPt = (pt, edgeIdx, distM, dirXZ, isStart) => {
        if (!dirXZ) return;
        const k = cell(pt);
        let list = nodeBuckets.get(k);
        if (!list) nodeBuckets.set(k, list = []);
        list.push({ pt, edgeIdx, distM, dirXZ, isStart });
    };
    edges.forEach((e, idx) => {
        let accum = 0;
        for (let k = 0; k < e.coords.length - 1; k += 1) {
            const p0 = e.coords[k];
            const p1 = e.coords[k + 1];
            const segLen = geoDistM(p0, p1);
            // Index start and interior merge points (leaving >= 18 m remaining on target edge).
            if (k === 0 || (e.lengthM - accum >= 20 && (k % 2 === 0 || segLen >= 10))) {
                indexPt(p0, idx, Math.round(accum * 10) / 10, geoDirXZ(p0, p1), k === 0);
            }
            accum += segLen;
        }
    });

    for (let i = 0; i < edges.length; i += 1) {
        const a = edges[i];
        const bx = Math.round(a.end[0] * 3000);
        const by = Math.round(a.end[1] * 3000);
        const bestByTarget = new Map();
        for (let dx = -1; dx <= 1; dx += 1) {
            for (let dy = -1; dy <= 1; dy += 1) {
                const list = nodeBuckets.get(`${bx + dx}:${by + dy}`);
                if (!list) continue;
                for (const cand of list) {
                    if (cand.edgeIdx === i) continue;
                    const gapM = geoDistM(a.end, cand.pt);
                    if (gapM > 18) continue;
                    // Reject U-turns (back into opposite lane of the same street).
                    const headingCos = a.endDir[0] * cand.dirXZ[0] + a.endDir[1] * cand.dirXZ[1];
                    if (headingCos < -0.22) continue;
                    if (gapM > 2.5) {
                        const bridgeDir = geoDirXZ(a.end, cand.pt);
                        if (bridgeDir) {
                            const fwd = a.endDir[0] * bridgeDir[0] + a.endDir[1] * bridgeDir[1];
                            if (fwd < -0.15) continue;
                        }
                    }
                    const score = headingCos - gapM * 0.045 + (cand.isStart ? 0.15 : 0);
                    const prev = bestByTarget.get(cand.edgeIdx);
                    if (!prev || score > prev.score) {
                        bestByTarget.set(cand.edgeIdx, { e: cand.edgeIdx, d: cand.distM, score });
                    }
                }
            }
        }
        const scored = [...bestByTarget.values()].sort((x, y) => y.score - x.score);
        a.next = scored.slice(0, 4).map(s => (s.d > 0 ? [s.e, s.d] : s.e));
    }

    return {
        edges: edges.map(e => ({
            coords: e.coords,
            lengthM: e.lengthM,
            hw: e.hw,
            next: e.next,
        })),
    };
}

function offsetGeoLineRight(coords, offsetM) {
    if (!offsetM || coords.length < 2) return coords;
    const out = [];
    for (let i = 0; i < coords.length; i += 1) {
        const prev = coords[Math.max(0, i - 1)];
        const next = coords[Math.min(coords.length - 1, i + 1)];
        const dir = geoDirXZ(prev, next);
        if (!dir) { out.push(coords[i]); continue; }
        // Right-hand lateral in (+X east, +Z south): (-tz, tx)
        const rx = -dir[1];
        const rz = dir[0];
        const cosLat = Math.cos(coords[i][1] * DEG_TO_RAD);
        const dLon = (rx * offsetM) / (DEG_TO_RAD * EARTH_RADIUS_M * Math.max(0.1, cosLat));
        const dLat = -(rz * offsetM) / (DEG_TO_RAD * EARTH_RADIUS_M);
        out.push([coords[i][0] + dLon, coords[i][1] + dLat]);
    }
    return out;
}

// Greedily stitches consecutive directed polylines whose endpoints meet within
// maxGapM and continue with heading cosine >= minCosAngle.
export function stitchPolylines(segments, {
    maxGapM = 3.0,
    minCosAngle = 0.65,
    minLengthM = 35,
    allowReverse = true,
    maxPaths = 240,
} = {}) {
    const items = segments
        .filter(s => Array.isArray(s.coords) && s.coords.length >= 2)
        .map((s, id) => ({
            id,
            meta: s.meta || null,
            coords: s.coords.slice(),
            used: false,
        }));

    const bucketKey = (pt) => `${Math.round(pt[0] * 8000)}:${Math.round(pt[1] * 8000)}`;
    const endpointMap = new Map();
    const indexItem = (item) => {
        for (const pt of [item.coords[0], item.coords[item.coords.length - 1]]) {
            const k = bucketKey(pt);
            let list = endpointMap.get(k);
            if (!list) endpointMap.set(k, list = []);
            list.push(item);
        }
    };
    for (const item of items) indexItem(item);

    const findContinuation = (endPt, dirXZ, wantMetaKey) => {
        const bx = Math.round(endPt[0] * 8000);
        const by = Math.round(endPt[1] * 8000);
        let best = null;
        let bestScore = -Infinity;
        for (let dx = -1; dx <= 1; dx += 1) {
            for (let dy = -1; dy <= 1; dy += 1) {
                const list = endpointMap.get(`${bx + dx}:${by + dy}`);
                if (!list) continue;
                for (const cand of list) {
                    if (cand.used) continue;
                    if (wantMetaKey !== null && cand.meta?.groupKey !== wantMetaKey) continue;
                    const first = cand.coords[0];
                    const last = cand.coords[cand.coords.length - 1];
                    const dFirst = geoDistM(endPt, first);
                    if (dFirst <= maxGapM) {
                        const cDir = geoDirXZ(cand.coords[0], cand.coords[1]);
                        const cos = cDir ? dirXZ[0] * cDir[0] + dirXZ[1] * cDir[1] : 1;
                        if (cos >= minCosAngle && cos - dFirst * 0.05 > bestScore) {
                            bestScore = cos - dFirst * 0.05;
                            best = { cand, reversed: false };
                        }
                    }
                    if (allowReverse && cand.meta?.oneway !== true) {
                        const dLast = geoDistM(endPt, last);
                        if (dLast <= maxGapM) {
                            const cDir = geoDirXZ(cand.coords[cand.coords.length - 1], cand.coords[cand.coords.length - 2]);
                            const cos = cDir ? dirXZ[0] * cDir[0] + dirXZ[1] * cDir[1] : 1;
                            if (cos >= minCosAngle && cos - dLast * 0.05 > bestScore) {
                                bestScore = cos - dLast * 0.05;
                                best = { cand, reversed: true };
                            }
                        }
                    }
                }
            }
        }
        return best;
    };

    const stitched = [];
    for (const seed of items) {
        if (seed.used) continue;
        seed.used = true;
        let chain = seed.coords.slice();
        const groupKey = seed.meta?.groupKey ?? null;

        // Extend forward
        for (let guard = 0; guard < 120; guard += 1) {
            const dir = geoDirXZ(chain[chain.length - 2], chain[chain.length - 1]);
            if (!dir) break;
            const hit = findContinuation(chain[chain.length - 1], dir, groupKey);
            if (!hit) break;
            hit.cand.used = true;
            const nextPts = hit.reversed ? hit.cand.coords.slice().reverse() : hit.cand.coords;
            chain.push(...nextPts.slice(1));
        }

        // Extend backward (only if reversing is allowed or seed is not strictly oneway)
        for (let guard = 0; guard < 120; guard += 1) {
            const backDir = geoDirXZ(chain[1], chain[0]);
            if (!backDir) break;
            const hit = findContinuation(chain[0], backDir, groupKey);
            if (!hit) break;
            if (seed.meta?.oneway === true && !hit.reversed) {
                // Incoming oneway segment must end at chain[0]
                break;
            }
            hit.cand.used = true;
            const prevPts = hit.reversed ? hit.cand.coords : hit.cand.coords.slice().reverse();
            chain = [...prevPts.slice(0, -1), ...chain];
        }

        const simplified = simplifyGeoPolyline(chain, 3.5);
        const len = polylineLengthM(simplified);
        if (len >= minLengthM) {
            stitched.push({
                coords: roundCoords(simplified),
                lengthM: Math.round(len),
                meta: seed.meta,
            });
        }
    }

    stitched.sort((a, b) => b.lengthM - a.lengthM);
    return stitched.slice(0, maxPaths);
}

// Joins railway segments into routes a train can follow from buffer to buffer. Tracks meet at
// shared nodes, often in the middle of another way (a turnout), so segments are first cut at
// every such node. Each route then takes the straightest track onwards at both ends, preferring
// one no other route uses yet and otherwise sharing it. Segments: { pts, tunnel, bridge }.
export function stitchRailRoutes(segments, { minCosAngle = 0.55 } = {}) {
    const key = pt => `${Math.round(pt[0] * 1e6)}:${Math.round(pt[1] * 1e6)}`;
    const valid = (segments || []).filter(s => s?.pts?.length >= 2);
    const ends = new Set();
    for (const s of valid) { ends.add(key(s.pts[0])); ends.add(key(s.pts[s.pts.length - 1])); }
    const edges = [];
    const atNode = new Map();
    for (const s of valid) {
        let from = 0;
        for (let i = 1; i < s.pts.length; i += 1) {
            if (i < s.pts.length - 1 && !ends.has(key(s.pts[i]))) continue;
            const coords = s.pts.slice(from, i + 1);
            from = i;
            const lengthM = polylineLengthM(coords);
            if (!(lengthM > 0.01)) continue;
            const id = edges.length;
            edges.push({
                coords,
                lengthM,
                tunnel: Boolean(s.tunnel),
                bridge: Boolean(s.bridge),
                osmId: s.osmId != null ? String(s.osmId) : '',
                ref: s.ref != null ? String(s.ref) : '',
                used: false,
            });
            for (const [pt, reversed] of [[coords[0], false], [coords[coords.length - 1], true]]) {
                const k = key(pt);
                if (!atNode.has(k)) atNode.set(k, []);
                atNode.get(k).push({ id, reversed });
            }
        }
    }
    const oriented = ({ id, reversed }) => (reversed ? edges[id].coords.slice().reverse() : edges[id].coords);
    // The straightest edge leading on from the end of `coords` that this route does not hold yet.
    const next = (coords, held) => {
        const end = coords[coords.length - 1];
        const dir = geoDirXZ(coords[coords.length - 2], end);
        let best = null;
        for (const cand of atNode.get(key(end)) || []) {
            if (held.has(cand.id) || !dir) continue;
            const c = oriented(cand);
            const out = geoDirXZ(c[0], c[1]);
            const cos = out ? dir[0] * out[0] + dir[1] * out[1] : -1;
            if (cos < minCosAngle) continue;
            const score = cos - (edges[cand.id].used ? 1 : 0);
            if (!best || score > best.score) best = { ...cand, score };
        }
        return best;
    };
    const routes = [];
    const order = edges.map((_, i) => i).sort((a, b) => edges[b].lengthM - edges[a].lengthM);
    for (const seed of order) {
        if (edges[seed].used) continue;
        edges[seed].used = true;
        const held = new Set([seed]);
        const grow = (start) => {
            const run = [start];
            for (let hit = next(oriented(start), held); hit; hit = next(oriented(hit), held)) {
                held.add(hit.id);
                edges[hit.id].used = true;
                run.push(hit);
            }
            return run;
        };
        const forward = grow({ id: seed, reversed: false });
        const backward = grow({ id: seed, reversed: true }).slice(1)
            .reverse().map(e => ({ id: e.id, reversed: !e.reversed }));
        const coords = [];
        const tunnelFlags = [];
        const bridgeFlags = [];
        const segOsmIds = [];
        const segRefs = [];
        for (const e of [...backward, ...forward]) {
            const { tunnel, bridge, osmId, ref } = edges[e.id];
            oriented(e).forEach((pt, i) => {
                if (i === 0 && coords.length) {
                    // A shared vertex belongs to both sides; a stretch counts when both its ends do.
                    if (tunnel) tunnelFlags[tunnelFlags.length - 1] = 1;
                    if (bridge) bridgeFlags[bridgeFlags.length - 1] = 1;
                    return;
                }
                if (coords.length > 0) {
                    segOsmIds.push(osmId);
                    segRefs.push(ref);
                }
                coords.push(pt);
                tunnelFlags.push(tunnel ? 1 : 0);
                bridgeFlags.push(bridge ? 1 : 0);
            });
        }
        routes.push({ coords, tunnelFlags, bridgeFlags, segOsmIds, segRefs, lengthM: polylineLengthM(coords) });
    }
    return routes.sort((a, b) => b.lengthM - a.lengthM);
}

// Post-stitch interval subtraction for ambient train routes. Cuts out any route
// sub-segments matched by `isSegmentReplaced(aLonLat, bLonLat, segMeta)` and emits
// the surviving contiguous runs (>= minRemainingLengthM), preserving tunnelFlags,
// bridgeFlags, oneway, and per-segment osmId/ref metadata.
export function subtractReplacedRailRoutes(trains, {
    isSegmentReplaced,
    minRemainingLengthM = 45,
} = {}) {
    if (!Array.isArray(trains) || typeof isSegmentReplaced !== 'function') {
        return Array.isArray(trains) ? trains : [];
    }
    const out = [];
    for (const route of trains) {
        const coords = route?.coords;
        if (!Array.isArray(coords) || coords.length < 2) continue;
        const hasTunnel = Array.isArray(route.tunnelFlags) && route.tunnelFlags.length === coords.length;
        const hasBridge = Array.isArray(route.bridgeFlags) && route.bridgeFlags.length === coords.length;
        const hasOsmIds = Array.isArray(route.segOsmIds) && route.segOsmIds.length === coords.length - 1;
        const hasRefs = Array.isArray(route.segRefs) && route.segRefs.length === coords.length - 1;

        let runStart = -1;
        const flushRun = (startIdx, endIdx) => {
            if (startIdx < 0 || endIdx <= startIdx) return;
            const subCoords = coords.slice(startIdx, endIdx + 1);
            const lenM = polylineLengthM(subCoords);
            if (lenM < minRemainingLengthM) return;
            const nextRoute = {
                ...route,
                coords: subCoords,
                lengthM: Math.round(lenM * 10) / 10,
            };
            if (hasTunnel) {
                const subT = route.tunnelFlags.slice(startIdx, endIdx + 1);
                // Clear shared portal vertex flags when their only remaining neighbor is open-air.
                const cleanT = new Array(subT.length).fill(0);
                for (let k = 0; k < subT.length - 1; k += 1) {
                    if (subT[k] && subT[k + 1]) {
                        cleanT[k] = 1;
                        cleanT[k + 1] = 1;
                    }
                }
                nextRoute.tunnelFlags = cleanT;
            }
            if (hasBridge) {
                const subB = route.bridgeFlags.slice(startIdx, endIdx + 1);
                const cleanB = new Array(subB.length).fill(0);
                for (let k = 0; k < subB.length - 1; k += 1) {
                    if (subB[k] && subB[k + 1]) {
                        cleanB[k] = 1;
                        cleanB[k + 1] = 1;
                    }
                }
                nextRoute.bridgeFlags = cleanB;
            }
            if (hasOsmIds) nextRoute.segOsmIds = route.segOsmIds.slice(startIdx, endIdx);
            if (hasRefs) nextRoute.segRefs = route.segRefs.slice(startIdx, endIdx);
            out.push(nextRoute);
        };

        for (let i = 0; i < coords.length - 1; i += 1) {
            const replaced = Boolean(isSegmentReplaced(coords[i], coords[i + 1], {
                segIndex: i,
                osmId: hasOsmIds ? route.segOsmIds[i] : '',
                ref: hasRefs ? route.segRefs[i] : '',
                tunnel: hasTunnel ? Boolean(route.tunnelFlags[i] && route.tunnelFlags[i + 1]) : false,
                bridge: hasBridge ? Boolean(route.bridgeFlags[i] && route.bridgeFlags[i + 1]) : false,
            }));
            if (replaced) {
                if (runStart >= 0) {
                    flushRun(runStart, i);
                    runStart = -1;
                }
            } else if (runStart < 0) {
                runStart = i;
            }
        }
        if (runStart >= 0) {
            flushRun(runStart, coords.length - 1);
        }
    }
    return out;
}

// Extracts directed tram graph, directed road graph, and stitched pedestrian
// walkways from road GeoJSON features.
export function buildBakedTrafficNetwork(roadFeatures, {
    maxTramPaths = 80,
    maxRoadPaths = 260,
    maxWalkPaths = 280,
    switchRules = null,
    transitStops = null,
} = {}) {
    const seen = new Set();
    const tramSegs = [];
    const rawTramDirSegs = [];
    const heavyRailSegs = [];
    const roadSegs = [];
    const walkSegs = [];
    const gaugeCounts = new Map();

    for (const f of roadFeatures || []) {
        const props = f?.properties || {};
        const tags = props.tags || {};
        const railType = String(props.railway_type || props.railway || '').toLowerCase();
        const hwType = String(props.highway_type || props.highway || '').toLowerCase();
        const { regime } = classifyWayRegime(props);
        if (regime === 'tunnel') continue;
        // Keep heavy-rail bridges/overpasses connected so regional trains run continuously
        // across viaducts instead of dead-ending at every street underpass.
        if (railType !== 'rail' && regime === 'bridge') continue;

        const cl = props.centerline_geometry;
        if (!cl) continue;
        const lines = cl.type === 'LineString'
            ? [cl.coordinates]
            : cl.type === 'MultiLineString'
                ? cl.coordinates
                : [];
        if (!lines.length) continue;

        const key = `${props.osm_id ?? ''}:${railType || hwType}:${lines[0]?.[0]?.[0]?.toFixed?.(5) ?? ''}`;
        if (props.osm_id != null && seen.has(key)) continue;
        if (props.osm_id != null) seen.add(key);

        if (railType === 'tram' || railType === 'light_rail') {
            const service = String(props.service ?? tags.service ?? '').toLowerCase();
            if (service === 'yard' || service === 'siding' || service === 'spur') continue;
            const ow = String(props.oneway ?? tags.oneway ?? '').toLowerCase();
            const onewayDir = (ow === 'yes' || ow === 'true' || ow === '1') ? 1
                : (ow === '-1' || ow === 'reverse') ? -1 : 0;
            const rawGauge = Number.parseFloat(String(props.gauge ?? tags.gauge ?? ''));
            if (Number.isFinite(rawGauge) && rawGauge > 0) {
                const gm = rawGauge >= 100 ? rawGauge / 1000 : rawGauge;
                if (gm >= 0.6 && gm <= 2.0) {
                    const gk = Math.round(gm * 1000) / 1000;
                    gaugeCounts.set(gk, (gaugeCounts.get(gk) || 0) + 1);
                }
            }
            for (const coords of lines) {
                if (coords.length < 2) continue;
                rawTramDirSegs.push({ coords, oneway: onewayDir });
                const dirCoords = onewayDir === -1 ? coords.slice().reverse() : coords;
                tramSegs.push({ coords: dirCoords, meta: { oneway: onewayDir !== 0, groupKey: 'tram' } });
            }
        } else if (railType === 'rail') {
            const service = String(props.service ?? tags.service ?? '').toLowerCase();
            if (service === 'yard' || service === 'siding' || service === 'spur') continue;
            const prefDir = String(tags['railway:preferred_direction'] ?? props.oneway ?? tags.oneway ?? '').toLowerCase();
            const isRev = prefDir === 'backward' || prefDir === '-1' || prefDir === 'reverse';
            const isFwd = prefDir === 'forward' || prefDir === 'yes' || prefDir === 'true' || prefDir === '1';
            for (const rawCoords of lines) {
                if (rawCoords.length < 2) continue;
                const coords = isRev ? rawCoords.slice().reverse() : rawCoords;
                heavyRailSegs.push({
                    coords,
                    meta: { oneway: isFwd || isRev, groupKey: 'rail' },
                });
            }
        } else if (DRIVABLE_TRAFFIC_HIGHWAYS.has(hwType) && !railType) {
            const ow = String(props.oneway ?? tags.oneway ?? '').toLowerCase();
            const isOneway = ow === 'yes' || ow === 'true' || ow === '1' || ow === '-1';
            const reverseOneway = ow === '-1';
            const lanes = Number(tags.lanes) || (hwType === 'primary' ? 3 : hwType === 'secondary' ? 2 : 2);
            const halfW = Number(props.width_meters) ? Number(props.width_meters) * 0.5 : (lanes >= 3 ? 5.0 : 3.6);
            for (const rawCoords of lines) {
                if (rawCoords.length < 2) continue;
                const coords = reverseOneway ? rawCoords.slice().reverse() : rawCoords;
                roadSegs.push({
                    coords,
                    meta: {
                        oneway: isOneway,
                        lanes,
                        halfW,
                        hw: hwType,
                        groupKey: isOneway ? 'ow' : 'tw',
                    },
                });
                // Generate sidewalk walkway along one side of major urban streets
                if (hwType === 'primary' || hwType === 'secondary' || hwType === 'tertiary') {
                    walkSegs.push({
                        coords: offsetGeoLineRight(coords, halfW + 1.15),
                        meta: { oneway: false, groupKey: 'walk' },
                    });
                }
            }
        } else if (PEDESTRIAN_HIGHWAYS.has(hwType) && !railType) {
            for (const coords of lines) {
                if (coords.length >= 2) walkSegs.push({ coords, meta: { oneway: false, groupKey: 'walk' } });
            }
        }
    }

    let tramGaugeM = 1.0;
    let bestGaugeCount = 0;
    for (const [gm, cnt] of gaugeCounts.entries()) {
        if (cnt > bestGaugeCount) { bestGaugeCount = cnt; tramGaugeM = gm; }
    }

    const tramGraph = buildDirectedTramGraph(rawTramDirSegs, switchRules, transitStops);

    const trams = stitchPolylines(tramSegs, {
        maxGapM: 3.5,
        minCosAngle: 0.6,
        minLengthM: 45,
        allowReverse: false,
        maxPaths: maxTramPaths,
    }).map(p => ({ coords: p.coords, lengthM: p.lengthM }));

    const stitchedRoads = stitchPolylines(roadSegs, {
        maxGapM: 3.0,
        minCosAngle: 0.68,
        minLengthM: 35,
        allowReverse: true,
        maxPaths: maxRoadPaths,
    });

    // Emit directed driving lanes: oneway avenues keep 1–2 lanes; two-way roads emit both right-hand lanes.
    const roads = [];
    for (const p of stitchedRoads) {
        const hw = p.meta?.hw || 'residential';
        if (p.meta?.oneway) {
            if ((p.meta?.lanes || 1) >= 2) {
                roads.push({ coords: roundCoords(offsetGeoLineRight(p.coords, -1.5)), lengthM: p.lengthM, hw });
                roads.push({ coords: roundCoords(offsetGeoLineRight(p.coords, 1.5)), lengthM: p.lengthM, hw });
            } else {
                roads.push({ coords: p.coords, lengthM: p.lengthM, hw });
            }
        } else {
            roads.push({ coords: roundCoords(offsetGeoLineRight(p.coords, 1.55)), lengthM: p.lengthM, hw });
            roads.push({ coords: roundCoords(offsetGeoLineRight(p.coords.slice().reverse(), 1.55)), lengthM: p.lengthM, hw });
        }
    }
    const roadGraph = buildDirectedRoadGraph(roads);

    const stitchedTrains = stitchPolylines(heavyRailSegs, {
        maxGapM: 12.0,
        minCosAngle: 0.78,
        minLengthM: 120,
        allowReverse: true,
        maxPaths: 24,
    });
    // Enforce realistic right-hand running direction on parallel double-track mainlines:
    // if a parallel track sits 2.5–9.5 m laterally beside this corridor, orient the pair
    // so each track runs on its own right-hand side (city-agnostic European standard).
    const trainDescriptors = stitchedTrains.map((p) => {
        const coords = p.coords;
        const mid = coords[Math.floor(coords.length * 0.5)];
        const p0 = coords[0];
        const p1 = coords[coords.length - 1];
        const cosLat = Math.cos(mid[1] * (Math.PI / 180));
        const dx = (p1[0] - p0[0]) * 111320 * cosLat;
        const dy = (p1[1] - p0[1]) * 111320;
        const len = Math.hypot(dx, dy) || 1;
        return {
            coords,
            lengthM: p.lengthM,
            oneway: !!p.meta?.oneway,
            midLon: mid[0],
            midLat: mid[1],
            tx: dx / len,
            ty: dy / len,
            cosLat,
            paired: false,
        };
    });
    for (let i = 0; i < trainDescriptors.length; i += 1) {
        const a = trainDescriptors[i];
        if (a.paired || a.oneway) continue;
        let bestIdx = -1;
        let bestLatAbs = Infinity;
        let bestLatSigned = 0;
        for (let j = i + 1; j < trainDescriptors.length; j += 1) {
            const b = trainDescriptors[j];
            if (b.paired) continue;
            const align = a.tx * b.tx + a.ty * b.ty;
            if (Math.abs(align) < 0.85) continue;
            const dx = (b.midLon - a.midLon) * 111320 * a.cosLat;
            const dy = (b.midLat - a.midLat) * 111320;
            const along = Math.abs(dx * a.tx + dy * a.ty);
            if (along > Math.max(a.lengthM, b.lengthM) * 0.65) continue;
            // Right-hand lateral vector in (East=+x, North=+y) is (ty, -tx)
            const latSigned = dx * a.ty - dy * a.tx;
            const latAbs = Math.abs(latSigned);
            if (latAbs >= 2.2 && latAbs <= 10.5 && latAbs < bestLatAbs) {
                bestLatAbs = latAbs;
                bestLatSigned = latSigned;
                bestIdx = j;
            }
        }
        if (bestIdx >= 0) {
            const b = trainDescriptors[bestIdx];
            // Put the right-hand track forward: if b is to a's right (bestLatSigned > 0),
            // flip a so b is to a's left (a is on the right in its own travel direction).
            if (bestLatSigned > 0) {
                a.coords = a.coords.slice().reverse();
                a.tx = -a.tx;
                a.ty = -a.ty;
            }
            // Orient b opposite to a so the double-track pair carries opposing traffic cleanly.
            const dot = a.tx * b.tx + a.ty * b.ty;
            if (dot > 0) {
                b.coords = b.coords.slice().reverse();
                b.tx = -b.tx;
                b.ty = -b.ty;
            }
            a.oneway = true;
            b.oneway = true;
            a.paired = true;
            b.paired = true;
        }
    }
    const trains = trainDescriptors.map(t => ({
        coords: t.coords,
        lengthM: t.lengthM,
        oneway: t.oneway,
    }));

    const walks = stitchPolylines(walkSegs, {
        maxGapM: 3.5,
        minCosAngle: 0.55,
        minLengthM: 25,
        allowReverse: true,
        maxPaths: maxWalkPaths,
    }).map(p => ({ coords: p.coords, lengthM: p.lengthM }));

    return {
        contract: 'station3d-baked-traffic-network-v1',
        version: 2,
        tramGaugeM,
        tramGraph,
        roadGraph,
        trams,
        trains,
        roads,
        walks,
    };
}

// Samples XZ position and unit tangent along a pre-projected local polyline at distanceM.
export function sampleLocalPolyline(path, distanceM, out) {
    const cum = path.cum;
    const pts = path.pts;
    const count = cum.length;
    if (count < 2) return false;
    const total = cum[count - 1];
    if (!(total > 0.01)) return false;
    const d = Math.max(0, Math.min(total, distanceM));
    let lo = 0;
    let hi = count - 2;
    while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (cum[mid] <= d) lo = mid;
        else hi = mid - 1;
    }
    const segLen = cum[lo + 1] - cum[lo];
    const t = segLen > 1e-4 ? (d - cum[lo]) / segLen : 0;
    const ax = pts[lo * 2];
    const az = pts[lo * 2 + 1];
    const bx = pts[(lo + 1) * 2];
    const bz = pts[(lo + 1) * 2 + 1];
    const dx = bx - ax;
    const dz = bz - az;
    const len = Math.hypot(dx, dz) || 1;
    out.x = ax + dx * t;
    out.z = az + dz * t;
    out.tx = dx / len;
    out.tz = dz / len;
    return true;
}

function reverseProjectedPath(path) {
    const n = path.cum.length;
    const revPts = new Float32Array(n * 2);
    const revCum = new Float32Array(n);
    let total = 0;
    for (let i = 0; i < n; i += 1) {
        const src = n - 1 - i;
        const x = path.pts[src * 2];
        const z = path.pts[src * 2 + 1];
        revPts[i * 2] = x;
        revPts[i * 2 + 1] = z;
        if (i > 0) {
            total += Math.hypot(x - revPts[(i - 1) * 2], z - revPts[(i - 1) * 2 + 1]);
        }
        revCum[i] = total;
    }
    path.pts = revPts;
    path.cum = revCum;
    path.total = total;
    if (path.tunnelFlags && path.tunnelFlags.length === n) {
        const revFlags = new Uint8Array(n);
        for (let i = 0; i < n; i += 1) revFlags[i] = path.tunnelFlags[n - 1 - i];
        path.tunnelFlags = revFlags;
    }
    if (path.bridgeFlags && path.bridgeFlags.length === n) {
        const revFlags = new Uint8Array(n);
        for (let i = 0; i < n; i += 1) revFlags[i] = path.bridgeFlags[n - 1 - i];
        path.bridgeFlags = revFlags;
    }
}

function closestPointOnProjectedPath(path, px, pz) {
    const pts = path.pts;
    const n = path.cum.length;
    let bestD2 = Infinity;
    let bx = 0; let bz = 0; let btx = 1; let btz = 0;
    for (let i = 0; i < n - 1; i += 1) {
        const ax = pts[i * 2]; const az = pts[i * 2 + 1];
        const cx = pts[(i + 1) * 2]; const cz = pts[(i + 1) * 2 + 1];
        const dx = cx - ax; const dz = cz - az;
        const lenSq = dx * dx + dz * dz;
        if (lenSq < 1e-6) continue;
        const t = Math.max(0, Math.min(1, ((px - ax) * dx + (pz - az) * dz) / lenSq));
        const qx = ax + dx * t; const qz = az + dz * t;
        const d2 = (px - qx) ** 2 + (pz - qz) ** 2;
        if (d2 < bestD2) {
            bestD2 = d2;
            bx = qx; bz = qz;
            const len = Math.sqrt(lenSq);
            btx = dx / len; btz = dz / len;
        }
    }
    return { dist: Math.sqrt(bestD2), x: bx, z: bz, tx: btx, tz: btz };
}

// Detects parallel double-track railway corridors (2.2-11.5 m separation) and enforces
// standard right-hand running (oneway = true, forward tangent on the right-hand track)
// so oncoming trains always pass safely on the opposite parallel track instead of head-on.
export function enforceRightHandDoubleTrack(trainPaths) {
    if (!Array.isArray(trainPaths) || trainPaths.length < 2) return 0;
    const assigned = new Uint8Array(trainPaths.length);
    const sample = { x: 0, z: 0, tx: 1, tz: 0 };
    let pairsConfigured = 0;

    // Pair longest mainlines first so short yard sidings never steal a mainline twin
    const order = trainPaths
        .map((p, idx) => ({ idx, len: p?.total || 0 }))
        .sort((a, b) => b.len - a.len)
        .map(o => o.idx);

    for (let oi = 0; oi < order.length; oi += 1) {
        const i = order[oi];
        const a = trainPaths[i];
        if (!a || assigned[i] || a.total < 80) continue;

        let bestJ = -1;
        let bestMatches = 0;
        let bestMeanLat = 0;
        let bestMeanDot = 0;

        for (let oj = oi + 1; oj < order.length; oj += 1) {
            const j = order[oj];
            const b = trainPaths[j];
            if (!b || assigned[j] || b.total < 80) continue;
            if (a.maxX + 12 < b.minX || b.maxX + 12 < a.minX
                || a.maxZ + 12 < b.minZ || b.maxZ + 12 < a.minZ) continue;

            const probePath = a.total <= b.total ? a : b;
            const otherPath = a.total <= b.total ? b : a;
            const swapped = probePath === b;
            const steps = Math.max(8, Math.min(24, Math.floor(probePath.total / 30)));
            let matches = 0;
            let latSum = 0;
            let dotSum = 0;
            for (let s = 1; s < steps; s += 1) {
                const d = (s / steps) * probePath.total;
                if (!sampleLocalPolyline(probePath, d, sample)) continue;
                const hit = closestPointOnProjectedPath(otherPath, sample.x, sample.z);
                if (hit.dist < 2.2 || hit.dist > 11.5) continue;
                const dot = sample.tx * hit.tx + sample.tz * hit.tz;
                if (Math.abs(dot) < 0.82) continue;
                // Right-hand perpendicular in (+X east, +Z south): right = (-tz, tx)
                const latRaw = (hit.x - sample.x) * (-sample.tz) + (hit.z - sample.z) * sample.tx;
                // Normalize lat to mean "position of B relative to A's forward direction"
                const latBRelA = swapped ? (dot >= 0 ? -latRaw : latRaw) : latRaw;
                latSum += latBRelA;
                dotSum += dot;
                matches += 1;
            }
            if (matches >= 3 && matches >= Math.floor((steps - 1) * 0.35) && matches > bestMatches) {
                bestMatches = matches;
                bestJ = j;
                bestMeanLat = latSum / matches;
                bestMeanDot = dotSum / matches;
            }
        }

        if (bestJ < 0) continue;
        const b = trainPaths[bestJ];
        if (bestMeanLat > 0) {
            // B lies to the RIGHT of A along A's forward tangent -> B runs +A, A runs -A
            if (bestMeanDot < 0) reverseProjectedPath(b);
            reverseProjectedPath(a);
        } else {
            // A lies to the RIGHT of B along A's forward tangent -> A runs +A, B runs -A
            if (bestMeanDot > 0) reverseProjectedPath(b);
        }
        a.oneway = true;
        b.oneway = true;
        assigned[i] = 1;
        assigned[bestJ] = 1;
        pairsConfigured += 1;
    }
    return pairsConfigured;
}

function railNodeKey(pt) {
    return `${Math.round(pt[0] * 10)}:${Math.round(pt[1] * 10)}`;
}

// Quadratic Bézier corner-fillet smoother for heavy-rail tracks, tunnels, rail
// bridges, and train paths. Replaces sharp OSM polyline breaks (>= minTurnDeg)
// with C¹-continuous quadratic Bézier curves while keeping switch/junction
// vertices locked in place. Pure JS, 100% city-agnostic.
export function smoothRailPolyline(pts, {
    nodeUseCount = null,
    maxFilletM = 14.0,
    minTurnDeg = 2.0,
    maxTurnDeg = 58.0,
    adjFraction = 0.48,
    minAdjLenM = 2.0,
    sampleSpacingM = 1.6,
    flags = null,
    segMeta = null,
} = {}) {
    if (!Array.isArray(pts) || pts.length < 3) {
        return {
            pts: Array.isArray(pts) ? pts.slice() : [],
            flags: Array.isArray(flags) ? flags.map(f => (f ? Array.from(f) : null)) : null,
            segMeta: Array.isArray(segMeta) ? segMeta.slice(0, Math.max(0, (pts?.length || 1) - 1)) : null,
        };
    }
    const n = pts.length;
    const hasSegMeta = Array.isArray(segMeta) && segMeta.length >= n - 1;
    const isJunction = (idx) => Boolean(nodeUseCount && (nodeUseCount.get(railNodeKey(pts[idx])) || 0) > 1);
    const out = [pts[0]];
    const outFlags = Array.isArray(flags) ? flags.map(f => (f ? [f[0] || 0] : null)) : null;
    const outSegMeta = hasSegMeta ? [] : null;

    const pushPt = (x, z, flagIdx, segIdx = 0) => {
        const prev = out[out.length - 1];
        if (Math.hypot(x - prev[0], z - prev[1]) < 0.05) return;
        out.push([x, z]);
        if (outFlags) {
            for (let fi = 0; fi < outFlags.length; fi += 1) {
                if (outFlags[fi]) outFlags[fi].push(flags[fi][flagIdx] || 0);
            }
        }
        if (outSegMeta) {
            outSegMeta.push(segMeta[Math.max(0, Math.min(n - 2, segIdx))]);
        }
    };

    for (let i = 1; i < n - 1; i += 1) {
        const b = pts[i];
        if (isJunction(i)) {
            pushPt(b[0], b[1], i, i - 1);
            continue;
        }
        const a = pts[i - 1];
        const c = pts[i + 1];
        const inx = b[0] - a[0];
        const inz = b[1] - a[1];
        const outx = c[0] - b[0];
        const outz = c[1] - b[1];
        const lin = Math.hypot(inx, inz);
        const lout = Math.hypot(outx, outz);
        if (lin < minAdjLenM || lout < minAdjLenM) {
            pushPt(b[0], b[1], i, i - 1);
            continue;
        }
        const dot = Math.max(-1, Math.min(1, (inx * outx + inz * outz) / (lin * lout)));
        const turnDeg = Math.acos(dot) * (180 / Math.PI);
        if (turnDeg < minTurnDeg || turnDeg > maxTurnDeg) {
            pushPt(b[0], b[1], i, i - 1);
            continue;
        }
        // Leave a short tangent lead-out from any adjacent switch/junction vertex
        const maxIn = isJunction(i - 1) ? Math.max(0, lin * 0.35) : lin * adjFraction;
        const maxOut = isJunction(i + 1) ? Math.max(0, lout * 0.35) : lout * adjFraction;
        const d = Math.min(maxFilletM, maxIn, maxOut);
        if (d < 0.6) {
            pushPt(b[0], b[1], i, i - 1);
            continue;
        }
        const px = b[0] - (inx / lin) * d;
        const pz = b[1] - (inz / lin) * d;
        const qx = b[0] + (outx / lout) * d;
        const qz = b[1] + (outz / lout) * d;
        const samples = Math.max(4, Math.ceil((d * 2) / sampleSpacingM));
        for (let s = 0; s <= samples; s += 1) {
            const t = s / samples;
            const omt = 1 - t;
            const fx = omt * omt * px + 2 * omt * t * b[0] + t * t * qx;
            const fz = omt * omt * pz + 2 * omt * t * b[1] + t * t * qz;
            const segOwner = s === 0 || (s - 0.5) / samples <= 0.5 ? (i - 1) : i;
            pushPt(fx, fz, i, segOwner);
        }
    }
    pushPt(pts[n - 1][0], pts[n - 1][1], n - 1, n - 2);
    return { pts: out, flags: outFlags, segMeta: outSegMeta };
}

export function groupContiguousWayPieces(pts, segMeta) {
    if (!Array.isArray(pts) || pts.length < 2) return [];
    if (!Array.isArray(segMeta) || segMeta.length !== pts.length - 1) {
        return [{ osmId: '', ref: '', startIdx: 0, endIdx: pts.length - 1, line: pts.slice() }];
    }
    const pieces = [];
    let start = 0;
    const keyOf = (m) => `${m?.osmId ?? ''}\0${m?.ref ?? ''}`;
    for (let i = 1; i <= segMeta.length; i += 1) {
        if (i < segMeta.length && keyOf(segMeta[i]) === keyOf(segMeta[start])) continue;
        const meta = segMeta[start] || {};
        pieces.push({
            osmId: meta.osmId != null ? String(meta.osmId) : '',
            ref: meta.ref != null ? String(meta.ref) : '',
            startIdx: start,
            endIdx: i,
            line: pts.slice(start, i + 1),
        });
        start = i;
    }
    return pieces;
}

// Stitches degree-2 split heavy-rail OSM ways, locks turnout/crossing nodes,
// and applies smooth quadratic Bézier curve fillets so ballast, sleepers, and
// steel rails never kink at sparse OSM vertices while retaining source-way pieces.
export function prepareSmoothedHeavyRailTracks(rawEntries, {
    maxFilletM = 14.0,
    minTurnDeg = 2.0,
    sampleSpacingM = 1.6,
} = {}) {
    if (!rawEntries?.length) return [];
    const cleaned = [];
    for (const entry of rawEntries) {
        const src = entry?.line;
        if (!Array.isArray(src) || src.length < 2) continue;
        const pts = [src[0]];
        for (let i = 1; i < src.length; i += 1) {
            const prev = pts[pts.length - 1];
            if (Math.hypot(src[i][0] - prev[0], src[i][1] - prev[1]) >= 0.1) pts.push(src[i]);
        }
        if (pts.length >= 2) {
            const meta = {
                osmId: entry.osmId != null ? String(entry.osmId) : '',
                ref: entry.ref != null ? String(entry.ref) : '',
            };
            cleaned.push({
                ...entry,
                line: pts,
                segMeta: new Array(pts.length - 1).fill(meta),
            });
        }
    }
    if (!cleaned.length) return [];

    // Stitch degree-2 contiguous split ways sharing the same gauge
    const endpointCount = new Map();
    for (const e of cleaned) {
        const k0 = railNodeKey(e.line[0]);
        const k1 = railNodeKey(e.line[e.line.length - 1]);
        endpointCount.set(k0, (endpointCount.get(k0) || 0) + 1);
        endpointCount.set(k1, (endpointCount.get(k1) || 0) + 1);
        for (let i = 1; i < e.line.length - 1; i += 1) {
            const ki = railNodeKey(e.line[i]);
            endpointCount.set(ki, (endpointCount.get(ki) || 0) + 2);
        }
    }
    const merged = cleaned.map(e => ({ ...e, line: e.line.slice(), segMeta: e.segMeta.slice(), alive: true }));
    let didMerge = true;
    while (didMerge) {
        didMerge = false;
        for (let i = 0; i < merged.length; i += 1) {
            const a = merged[i];
            if (!a.alive) continue;
            const endKey = railNodeKey(a.line[a.line.length - 1]);
            if (endpointCount.get(endKey) !== 2) continue;
            const aPrev = a.line[a.line.length - 2];
            const aEnd = a.line[a.line.length - 1];
            const adx = aEnd[0] - aPrev[0];
            const adz = aEnd[1] - aPrev[1];
            const aLen = Math.hypot(adx, adz) || 1;
            for (let j = 0; j < merged.length; j += 1) {
                if (i === j) continue;
                const b = merged[j];
                if (!b.alive || Math.abs((a.gaugeM || 1.435) - (b.gaugeM || 1.435)) > 0.02) continue;
                const bStartKey = railNodeKey(b.line[0]);
                const bEndKey = railNodeKey(b.line[b.line.length - 1]);
                let cand = null;
                let candMeta = null;
                if (bStartKey === endKey) {
                    cand = b.line;
                    candMeta = b.segMeta;
                } else if (bEndKey === endKey) {
                    cand = b.line.slice().reverse();
                    candMeta = b.segMeta.slice().reverse();
                }
                if (!cand) continue;
                const bdx = cand[1][0] - cand[0][0];
                const bdz = cand[1][1] - cand[0][1];
                const bLen = Math.hypot(bdx, bdz) || 1;
                if ((adx * bdx + adz * bdz) / (aLen * bLen) < 0.55) continue;
                for (let k = 1; k < cand.length; k += 1) {
                    a.line.push(cand[k]);
                    a.segMeta.push(candMeta[k - 1]);
                }
                b.alive = false;
                didMerge = true;
                break;
            }
        }
    }
    const stitched = merged.filter(m => m.alive);
    const nodeUseCount = new Map();
    for (const e of stitched) {
        for (const pt of e.line) {
            const k = railNodeKey(pt);
            nodeUseCount.set(k, (nodeUseCount.get(k) || 0) + 1);
        }
    }
    return stitched.map((e) => {
        const { pts, segMeta } = smoothRailPolyline(e.line, {
            nodeUseCount,
            maxFilletM,
            minTurnDeg,
            sampleSpacingM,
            segMeta: e.segMeta,
        });
        return {
            ...e,
            line: pts,
            segMeta,
            pieces: groupContiguousWayPieces(pts, segMeta),
        };
    });
}
