// First-principles grade-separation & composite bridge compiler for baked
// Station3D tiles. Pure JS (zero DOM or Three.js dependencies), 100% city-agnostic.
//
// Solves ALL overpass / underpass / viaduct combinations (road over rail, rail
// over road, road over road, rail over rail, footway over rail/road, and
// multi-level layer=2 over layer=1) as cohesive engineered structures:
//   1. Stitches multi-segment bridge ways on the same layer into continuous spans.
//   2. Clusters parallel co-layered spans (e.g. carriageway + flanking footways,
//      dual carriageways, double-track rail bridges) into ONE composite bridge
//      structure with ONE shared girder box, ONE unified deck elevation profile,
//      and ONLY TWO outer parapets (zero colliding interior slabs or walls).
//   3. Reads deck heights from the regional elevation solve, which already keeps
//      headroom over everything below and meets the approaches.
//   4. Closes the ends that land on the ground with abutments and wing walls.
//   5. Uses clear single spans for bridges <= 28 m and shifts multi-span viaduct
//      piers clear of ALL lower railways, carriageways, and tracks.

import { smoothRailPolyline } from './baked-traffic-network.js';

const SPINE_STEP_M = 3.5;
const CLEAR_SINGLE_SPAN_MAX_M = 28.0;
const DEFAULT_PIER_SPACING_M = 24.0;

function girderDepthForCategory(category, maxHalfW) {
    if (category === 'rail') return 0.85;
    if (category === 'tram') return 0.68;
    if (category === 'ped') return 0.42;
    return maxHalfW >= 4.2 ? 0.75 : 0.58;
}

function parapetHeightForCategory(category) {
    if (category === 'ped') return 1.15;
    if (category === 'rail') return 1.05;
    return 1.05;
}

function categoryPriority(cat) {
    if (cat === 'rail') return 3;
    if (cat === 'tram') return 2;
    if (cat === 'road') return 1;
    return 0;
}

function finite(v) {
    return typeof v === 'number' && Number.isFinite(v);
}

function polylineLength(line) {
    let total = 0;
    for (let i = 1; i < line.length; i += 1) {
        total += Math.hypot(line[i][0] - line[i - 1][0], line[i][1] - line[i - 1][1]);
    }
    return total;
}

function dirUnit(a, b) {
    const dx = b[0] - a[0];
    const dz = b[1] - a[1];
    const l = Math.hypot(dx, dz);
    return l > 1e-4 ? [dx / l, dz / l] : null;
}

function insideTile(x, z, frame, margin = 2.0) {
    return x >= -margin && x <= frame.spanX + margin && z >= -margin && z <= frame.spanZ + margin;
}

function resamplePolyline(line, stepM = SPINE_STEP_M) {
    const pts = [[line[0][0], line[0][1]]];
    const cum = [0];
    let total = 0;
    for (let i = 1; i < line.length; i += 1) {
        const a = line[i - 1];
        const b = line[i];
        const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
        if (len < 0.05) continue;
        const steps = Math.max(1, Math.ceil(len / stepM));
        for (let s = 1; s <= steps; s += 1) {
            const t = s / steps;
            total += len / steps;
            pts.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
            cum.push(total);
        }
    }
    return { pts, cum: Float64Array.from(cum), totalLen: total };
}

function computeFrameVectors(pts) {
    const n = pts.length;
    const ux = new Float64Array(n);
    const uz = new Float64Array(n);
    const rx = new Float64Array(n);
    const rz = new Float64Array(n);
    for (let i = 0; i < n; i += 1) {
        const a = pts[Math.max(0, i - 1)];
        const b = pts[Math.min(n - 1, i + 1)];
        let dx = b[0] - a[0];
        let dz = b[1] - a[1];
        const l = Math.hypot(dx, dz) || 1;
        dx /= l;
        dz /= l;
        ux[i] = dx;
        uz[i] = dz;
        rx[i] = -dz;
        rz[i] = dx;
    }
    return { ux, uz, rx, rz };
}

// Projects a world point (x, z) onto a resampled polyline, returning chainage `s`,
// signed right offset `r`, and Euclidean distance `dist`.
function projectOntoSpine(x, z, pts, cum) {
    let bestDistSq = Infinity;
    let bestS = 0;
    let bestR = 0;
    let bestUx = 1;
    let bestUz = 0;
    for (let i = 0; i < pts.length - 1; i += 1) {
        const ax = pts[i][0];
        const az = pts[i][1];
        const bx = pts[i + 1][0];
        const bz = pts[i + 1][1];
        const dx = bx - ax;
        const dz = bz - az;
        const lenSq = dx * dx + dz * dz;
        const len = Math.sqrt(lenSq) || 1e-6;
        const t = lenSq > 1e-8 ? Math.max(0, Math.min(1, ((x - ax) * dx + (z - az) * dz) / lenSq)) : 0;
        const qx = ax + dx * t;
        const qz = az + dz * t;
        const ex = x - qx;
        const ez = z - qz;
        const dSq = ex * ex + ez * ez;
        if (dSq < bestDistSq) {
            bestDistSq = dSq;
            bestS = cum[i] + len * t;
            const segUx = dx / len;
            const segUz = dz / len;
            bestUx = segUx;
            bestUz = segUz;
            bestR = ex * (-segUz) + ez * segUx;
        }
    }
    return { s: bestS, r: bestR, dist: Math.sqrt(bestDistSq), ux: bestUx, uz: bestUz };
}

// Stage 1: Stitch collinear contiguous bridge segments on the same layer & category.
function stitchBridgeSpans(rawEntries) {
    const items = (rawEntries || [])
        .filter(e => Array.isArray(e?.line) && e.line.length >= 2 && polylineLength(e.line) >= 1.5)
        .map((e) => {
            const osmId = e.osmId != null ? String(e.osmId).trim() : '';
            const osmIds = new Set(osmId ? [osmId] : []);
            if (e.osmIds) for (const id of e.osmIds) osmIds.add(String(id));
            const meta = { osmId, ref: e.ref != null ? String(e.ref) : '' };
            return {
                ...e,
                osmId: osmId || null,
                osmIds,
                line: e.line.slice(),
                segMeta: Array.isArray(e.segMeta) && e.segMeta.length === e.line.length - 1
                    ? e.segMeta.slice()
                    : new Array(e.line.length - 1).fill(meta),
                layer: Number.isFinite(e.layer) ? Math.max(1, Math.min(3, Math.round(e.layer))) : 1,
            };
        })
        .sort((a, b) => polylineLength(b.line) - polylineLength(a.line));

    const used = new Uint8Array(items.length);
    const out = [];
    for (let i = 0; i < items.length; i += 1) {
        if (used[i]) continue;
        used[i] = 1;
        const cur = { ...items[i], line: items[i].line.slice(), segMeta: items[i].segMeta.slice() };
        let grew = true;
        while (grew) {
            grew = false;
            for (let j = 0; j < items.length; j += 1) {
                if (used[j]) continue;
                const cand = items[j];
                if (cand.layer !== cur.layer || cand.category !== cur.category) continue;
                if ((cand.railType || '') !== (cur.railType || '')) continue;
                const chain = cur.line;
                const c = cand.line;
                const cMeta = cand.segMeta;
                const head = chain[0];
                const tail = chain[chain.length - 1];
                const c0 = c[0];
                const c1 = c[c.length - 1];
                const tailDir = dirUnit(chain[chain.length - 2], tail);
                const headDir = dirUnit(head, chain[1]);
                const cStartDir = dirUnit(c0, c[1]);
                const cEndDir = dirUnit(c[c.length - 2], c1);
                const ok = (u, v) => Boolean(u && v && (u[0] * v[0] + u[1] * v[1]) >= 0.48);
                if (Math.hypot(tail[0] - c0[0], tail[1] - c0[1]) <= 1.8 && ok(tailDir, cStartDir)) {
                    cur.line = chain.concat(c.slice(1));
                    cur.segMeta = cur.segMeta.concat(cMeta);
                } else if (Math.hypot(tail[0] - c1[0], tail[1] - c1[1]) <= 1.8 && cEndDir && ok(tailDir, [-cEndDir[0], -cEndDir[1]])) {
                    cur.line = chain.concat(c.slice(0, -1).reverse());
                    cur.segMeta = cur.segMeta.concat(cMeta.slice().reverse());
                } else if (Math.hypot(head[0] - c1[0], head[1] - c1[1]) <= 1.8 && ok(cEndDir, headDir)) {
                    cur.line = c.slice(0, -1).concat(chain);
                    cur.segMeta = cMeta.concat(cur.segMeta);
                } else if (Math.hypot(head[0] - c0[0], head[1] - c0[1]) <= 1.8 && cStartDir && ok([-cStartDir[0], -cStartDir[1]], headDir)) {
                    cur.line = c.slice(1).reverse().concat(chain);
                    cur.segMeta = cMeta.slice().reverse().concat(cur.segMeta);
                } else {
                    continue;
                }
                cur.halfW = Math.max(cur.halfW, cand.halfW);
                if (cand.osmIds) {
                    for (const id of cand.osmIds) cur.osmIds.add(id);
                }
                if ((!cur.laneOffsets || !cur.laneOffsets.length) && cand.laneOffsets?.length) {
                    cur.laneOffsets = cand.laneOffsets;
                }
                used[j] = 1;
                grew = true;
                break;
            }
        }
        out.push(cur);
    }
    return out;
}

// Parts of a parallel span that lie before the start or after the end of the spine.
function partsBeyondSpine(span, spine) {
    const line = resamplePolyline(span.line, 2.0).pts;
    const [a0, a1] = [spine.pts[0], spine.pts[1]];
    const [b0, b1] = [spine.pts[spine.pts.length - 1], spine.pts[spine.pts.length - 2]];
    const beyond = (p, e, i) => {
        const l = Math.hypot(e[0] - i[0], e[1] - i[1]) || 1;
        return ((p[0] - e[0]) * (e[0] - i[0]) + (p[1] - e[1]) * (e[1] - i[1])) / l > 0
            && Math.hypot(p[0] - e[0], p[1] - e[1]) < Math.hypot(p[0] - i[0], p[1] - i[1]);
    };
    const parts = [];
    for (const [e, i] of [[a0, a1], [b0, b1]]) {
        let run = [];
        for (const p of line) {
            if (beyond(p, e, i) && projectOntoSpine(p[0], p[1], [e, i], [0, Math.hypot(e[0] - i[0], e[1] - i[1])]).s <= 0.01) run.push(p);
            else if (run.length) { run.push(p); break; }
        }
        if (run.length >= 2 && polylineLength(run) > 3.0) parts.push({ ...span, line: run, isRest: true });
    }
    return parts;
}

// Stage 2: Cluster co-layered parallel bridge spans (e.g. road + flanking sidewalks,
// twin tracks, dual carriageways) into ONE composite bridge structure.
function clusterCompositeBridges(stitchedSpans) {
    const sorted = stitchedSpans.slice().sort((a, b) => {
        if (a.layer !== b.layer) return a.layer - b.layer;
        const pa = categoryPriority(a.category);
        const pb = categoryPriority(b.category);
        if (pa !== pb) return pb - pa;
        return (b.halfW * polylineLength(b.line)) - (a.halfW * polylineLength(a.line));
    });

    const clusters = [];
    const assigned = [];

    for (let i = 0; i < sorted.length; i += 1) {
        if (assigned[i]) continue;
        assigned[i] = 1;
        const primary = sorted[i];
        const smoothedPrimary = smoothRailPolyline(primary.line, {
            maxFilletM: primary.category === 'rail' ? 14.0 : 10.0,
            minTurnDeg: 2.5,
            sampleSpacingM: 2.2,
        }).pts;
        const spine = resamplePolyline(smoothedPrimary, SPINE_STEP_M);
        if (spine.pts.length < 2 || spine.totalLen < 2.5) continue;
        const frames = computeFrameVectors(spine.pts);
        const n = spine.pts.length;
        const rMin = new Float64Array(n).fill(-primary.halfW);
        const rMax = new Float64Array(n).fill(+primary.halfW);

        const members = [{ ...primary, isPrimary: true, meanLateralR: 0 }];

        // Iteratively attach parallel co-layered spans within lateral deck-merge envelope
        let added = true;
        while (added) {
            added = false;
            for (let j = 0; j < sorted.length; j += 1) {
                if (assigned[j]) continue;
                const cand = sorted[j];
                if (cand.layer !== primary.layer || cand.isRest) continue;
                // Don't merge a heavy-rail bridge with a road bridge into one single deck unless
                // they are literally overlapping; keep parallel tracks together and road+ped together.
                if ((primary.category === 'rail') !== (cand.category === 'rail')) {
                    const midCand = cand.line[Math.floor(cand.line.length / 2)];
                    const pMid = projectOntoSpine(midCand[0], midCand[1], spine.pts, spine.cum);
                    if (Math.abs(pMid.r) > primary.halfW + cand.halfW + 0.8) continue;
                }

                const cResamp = resamplePolyline(cand.line, Math.min(SPINE_STEP_M, 3.0));
                if (cResamp.pts.length < 2) continue;
                const cDir = dirUnit(cand.line[0], cand.line[cand.line.length - 1]);
                const pDir = dirUnit(primary.line[0], primary.line[primary.line.length - 1]);
                if (!cDir || !pDir) continue;
                const endDot = Math.abs(cDir[0] * pDir[0] + cDir[1] * pDir[1]);
                if (endDot < 0.72) continue;

                let minS = Infinity;
                let maxS = -Infinity;
                let sumAbsLat = 0;
                let sumSignedLat = 0;
                let sumDot = 0;
                let sampleCount = 0;
                let minGap = Infinity;

                for (let k = 0; k < cResamp.pts.length; k += 1) {
                    const pt = cResamp.pts[k];
                    const proj = projectOntoSpine(pt[0], pt[1], spine.pts, spine.cum);
                    if (proj.s < minS) minS = proj.s;
                    if (proj.s > maxS) maxS = proj.s;
                    // Find nearest spine station for current envelope check
                    const stIdx = Math.max(0, Math.min(n - 1, Math.round((proj.s / spine.totalLen) * (n - 1))));
                    const gap = proj.r < rMin[stIdx]
                        ? (rMin[stIdx] - (proj.r + cand.halfW))
                        : (proj.r > rMax[stIdx] ? ((proj.r - cand.halfW) - rMax[stIdx]) : -1);
                    if (gap < minGap) minGap = gap;
                    sumAbsLat += Math.abs(proj.r);
                    sumSignedLat += proj.r;
                    if (k + 1 < cResamp.pts.length) {
                        const segDir = dirUnit(pt, cResamp.pts[k + 1]);
                        if (segDir) {
                            sumDot += Math.abs(segDir[0] * proj.ux + segDir[1] * proj.uz);
                            sampleCount += 1;
                        }
                    }
                }
                const meanDot = sampleCount > 0 ? sumDot / sampleCount : endDot;
                const overlap = Math.max(0, Math.min(spine.totalLen, maxS) - Math.max(0, minS));
                const minLen = Math.min(spine.totalLen, cResamp.totalLen);
                const maxAllowedGap = cand.category === 'ped' ? 4.8 : 4.2;
                const meanAbsLat = sumAbsLat / cResamp.pts.length;

                if (meanDot < 0.76) continue;
                if (overlap < Math.min(8.0, minLen * 0.45)) continue;
                if (minGap > maxAllowedGap || meanAbsLat > 16.0) continue;

                // A footway that runs on past the main deck keeps its own deck there.
                for (const rest of partsBeyondSpine(cand, spine)) {
                    sorted.push(rest);
                }

                // Merge member's lateral cross-section into the composite bridge envelope
                assigned[j] = 1;
                added = true;
                for (let k = 0; k < n; k += 1) {
                    const sp = spine.pts[k];
                    // Find closest point on cand.line to spine station k
                    let bestD2 = Infinity;
                    let bestQx = sp[0];
                    let bestQz = sp[1];
                    for (let m = 0; m < cand.line.length - 1; m += 1) {
                        const a = cand.line[m];
                        const b = cand.line[m + 1];
                        const dx = b[0] - a[0];
                        const dz = b[1] - a[1];
                        const l2 = dx * dx + dz * dz;
                        const t = l2 > 1e-8 ? Math.max(0, Math.min(1, ((sp[0] - a[0]) * dx + (sp[1] - a[1]) * dz) / l2)) : 0;
                        const qx = a[0] + dx * t;
                        const qz = a[1] + dz * t;
                        const d2 = (sp[0] - qx) ** 2 + (sp[1] - qz) ** 2;
                        if (d2 < bestD2) { bestD2 = d2; bestQx = qx; bestQz = qz; }
                    }
                    const ex = bestQx - sp[0];
                    const ez = bestQz - sp[1];
                    const along = Math.abs(ex * frames.ux[k] + ez * frames.uz[k]);
                    if (along > SPINE_STEP_M * 1.5) continue;
                    const latR = ex * frames.rx[k] + ez * frames.rz[k];
                    if (latR - cand.halfW < rMin[k]) rMin[k] = latR - cand.halfW;
                    if (latR + cand.halfW > rMax[k]) rMax[k] = latR + cand.halfW;
                }
                members.push({
                    ...cand,
                    isPrimary: false,
                    meanLateralR: sumSignedLat / cResamp.pts.length,
                });
            }
        }

        // Smooth rMin / rMax lightly across stations so the composite slab fascia never jaggedly steps
        if (n >= 3) {
            const smMin = Float64Array.from(rMin);
            const smMax = Float64Array.from(rMax);
            for (let k = 1; k < n - 1; k += 1) {
                smMin[k] = Math.min(rMin[k], (rMin[k - 1] + rMin[k] * 2 + rMin[k + 1]) * 0.25);
                smMax[k] = Math.max(rMax[k], (rMax[k - 1] + rMax[k] * 2 + rMax[k + 1]) * 0.25);
            }
            // For short bridges (<= 45 m), keep uniform full composite width end-to-end
            // so sidewalks & abutments form a clean architectural rectangle with zero jagged notches.
            if (spine.totalLen <= 45.0) {
                let globalMin = Infinity;
                let globalMax = -Infinity;
                for (let k = 0; k < n; k += 1) {
                    if (smMin[k] < globalMin) globalMin = smMin[k];
                    if (smMax[k] > globalMax) globalMax = smMax[k];
                }
                rMin.fill(globalMin);
                rMax.fill(globalMax);
            } else {
                rMin.set(smMin);
                rMax.set(smMax);
            }
        }

        const maxHalfW = Math.max(...Array.from({ length: n }, (_, k) => (rMax[k] - rMin[k]) * 0.5));
        const clusterOsmIds = new Set();
        for (const m of members) {
            if (m.osmId) clusterOsmIds.add(String(m.osmId));
            if (m.osmIds) for (const id of m.osmIds) clusterOsmIds.add(String(id));
        }
        clusters.push({
            layer: primary.layer,
            category: primary.category,
            primary,
            members,
            osmIds: clusterOsmIds,
            pts: spine.pts,
            cum: spine.cum,
            totalLen: spine.totalLen,
            ...frames,
            rMin,
            rMax,
            maxHalfW,
            girderDepthM: girderDepthForCategory(primary.category, maxHalfW),
            parapetH: parapetHeightForCategory(primary.category),
        });
    }

    return clusters;
}

// Height of the deck surface against the solved street level: a carriageway sits a
// kerb below it, exactly like the street that leads onto the bridge.
const ROAD_DECK_DROP_M = -0.12;
const DECK_SKIN_M = 0.015;

// Where a point lies on a deck widened by extraM on all sides (narrowed when negative), or null.
function deckLocation(br, x, z, extraM = 0) {
    if (x < br.box[0] - extraM || x > br.box[1] + extraM || z < br.box[2] - extraM || z > br.box[3] + extraM) return null;
    const proj = projectOntoSpine(x, z, br.pts, br.cum);
    if (extraM < 0 && (proj.s < -extraM || proj.s > br.totalLen + extraM)) return null;
    const n = br.pts.length;
    const end = proj.s <= 0.01 ? 0 : (proj.s >= br.totalLen - 0.01 ? n - 1 : -1);
    if (end >= 0) {
        const over = ((x - br.pts[end][0]) * br.ux[end] + (z - br.pts[end][1]) * br.uz[end]) * (end ? 1 : -1);
        if (over > extraM) return null;
    }
    const i = Math.max(0, Math.min(n - 1, Math.round((proj.s / br.totalLen) * (n - 1))));
    if (proj.r < br.rMin[i] - extraM || proj.r > br.rMax[i] + extraM) return null;
    return { y: br.deckAtS(proj.s), s: proj.s };
}

// Plans every deck of a tile. Heights come only from the regional solve, so a deck
// meets its approaches, its neighbours and the next tile without any local repair.
export function planGradeSeparations({
    bridgeEntries = [],
    solvedDeckY,
    bridgeEnds = [],
}) {
    const clusters = clusterCompositeBridges(stitchBridgeSpans(bridgeEntries));
    const bridges = [];
    for (const cl of clusters) {
        const { pts, cum, totalLen, category, layer } = cl;
        const n = pts.length;
        const drop = category === 'road' ? ROAD_DECK_DROP_M : 0;
        const solved = pts.map(p => solvedDeckY(p[0], p[1], layer, category));
        if (!solved.some(finite)) continue;
        for (let i = 1; i < n; i += 1) if (!finite(solved[i])) solved[i] = solved[i - 1];
        for (let i = n - 2; i >= 0; i -= 1) if (!finite(solved[i])) solved[i] = solved[i + 1];
        const deckYs = Float64Array.from(solved, y => y + drop);
        const deckAtS = (s) => {
            const c = Math.max(0, Math.min(totalLen, s));
            let lo = 0;
            let hi = n - 1;
            while (lo + 1 < hi) {
                const mid = (lo + hi) >> 1;
                if (cum[mid] <= c) lo = mid;
                else hi = mid;
            }
            const t = (c - cum[lo]) / Math.max(1e-6, cum[hi] - cum[lo]);
            return deckYs[lo] + (deckYs[hi] - deckYs[lo]) * t;
        };
        const reach = Math.max(...Array.from(cl.rMax), ...Array.from(cl.rMin, Math.abs)) + 0.5;
        const xs = pts.map(p => p[0]);
        const zs = pts.map(p => p[1]);
        bridges.push({
            ...cl,
            deckYs,
            deckAtS,
            elevAt: (x, z) => deckAtS(projectOntoSpine(x, z, pts, cum).s),
            box: [Math.min(...xs) - reach, Math.max(...xs) + reach, Math.min(...zs) - reach, Math.max(...zs) + reach],
            // An end that carries on as a street on the ground needs an abutment.
            landsAt: [0, n - 1].map((i) => bridgeEnds.some(e => (
                Math.hypot(e.x - pts[i][0], e.z - pts[i][1]) < Math.max(3, cl.maxHalfW + 1.5) && Math.abs(e.y + drop - deckYs[i]) < 0.6
            ))),
        });
    }

    // Highest free height under any deck at a point, or Infinity in the open.
    function soffitAt(x, z, extraM = 0) {
        let y = Infinity;
        for (const br of bridges) {
            const hit = deckLocation(br, x, z, extraM);
            if (hit) y = Math.min(y, hit.y - br.girderDepthM);
        }
        return y;
    }

    // A narrow strip along each deck end that rests on the ground. Ground split along it has
    // vertices at the joint, so it keeps the deck's height to the edge and only then drops away.
    function landingStrips() {
        const strips = [];
        for (const br of bridges) {
            for (const [lands, i, sign] of [[br.landsAt[0], 0, -1], [br.landsAt[1], br.pts.length - 1, 1]]) {
                if (!lands) continue;
                const [x, z] = br.pts[i];
                const ux = br.ux[i] * sign;
                const uz = br.uz[i] * sign;
                const at = (u, r) => [x + ux * u + br.rx[i] * r, z + uz * u + br.rz[i] * r];
                const [r0, r1] = [br.rMin[i] - 0.4, br.rMax[i] + 0.4];
                strips.push({ outer: [at(0.05, r0), at(0.05, r1), at(-0.25, r1), at(-0.25, r0)], holes: [] });
            }
        }
        return strips;
    }

    // Height of the ground at a point, given what it would be without decks. It stays clear of the
    // girders, but ground that reaches a deck at deck level (an approach, a pavement, a bank)
    // runs right up to the edge and laps a little under it, so nothing opens at the joint.
    function groundUnderDecks(x, z, y) {
        let out = y;
        for (const br of bridges) {
            const loc = deckLocation(br, x, z, 0.4);
            if (!loc) continue;
            if (Math.abs(y - loc.y) < 0.4 && !deckLocation(br, x, z, -0.3)) {
                if (deckLocation(br, x, z, 0.03)) out = Math.min(out, loc.y - 0.01);
            } else {
                out = Math.min(out, loc.y - br.girderDepthM - 0.3);
            }
        }
        return out;
    }

    // Deck surface within `tolM` of height y at a point, or null.
    function deckNear(x, z, y, { extraM = 0, tolM = 0.8, except = null } = {}) {
        for (const br of bridges) {
            if (br === except) continue;
            const hit = deckLocation(br, x, z, extraM);
            if (hit && Math.abs(hit.y - y) < tolM) return br;
        }
        return null;
    }

    return { bridges, soffitAt, landingStrips, groundUnderDecks, deckNear, bridgeCount: bridges.length };
}

function pushOrientedTri(col, a, b, c, targetNx, targetNy, targetNz) {
    const e1x = b[0] - a[0]; const e1y = b[1] - a[1]; const e1z = b[2] - a[2];
    const e2x = c[0] - a[0]; const e2y = c[1] - a[1]; const e2z = c[2] - a[2];
    const nx = e1y * e2z - e1z * e2y;
    const ny = e1z * e2x - e1x * e2z;
    const nz = e1x * e2y - e1y * e2x;
    if (nx * nx + ny * ny + nz * nz < 1e-10) return;
    const dot = nx * targetNx + ny * targetNy + nz * targetNz;
    if (dot >= 0) {
        col.pushFlatTri(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]);
    } else {
        col.pushFlatTri(a[0], a[1], a[2], c[0], c[1], c[2], b[0], b[1], b[2]);
    }
}

function pushOrientedQuad(col, a, b, c, d, targetNx, targetNy, targetNz) {
    pushOrientedTri(col, a, b, c, targetNx, targetNy, targetNz);
    pushOrientedTri(col, a, c, d, targetNx, targetNy, targetNz);
}

function emitOrientedBox(col, cx, baseY, cz, ux, uz, rx, rz, halfU, halfR, heightM) {
    if (!(heightM > 0.02)) return;
    const topY = baseY + heightM;
    const pt = (su, sr, y) => [cx + ux * su + rx * sr, y, cz + uz * su + rz * sr];
    const bFL = pt(-halfU, -halfR, baseY);
    const bFR = pt(-halfU, +halfR, baseY);
    const bBR = pt(+halfU, +halfR, baseY);
    const bBL = pt(+halfU, -halfR, baseY);
    const tFL = pt(-halfU, -halfR, topY);
    const tFR = pt(-halfU, +halfR, topY);
    const tBR = pt(+halfU, +halfR, topY);
    const tBL = pt(+halfU, -halfR, topY);
    pushOrientedQuad(col, tFL, tFR, tBR, tBL, 0, 1, 0);
    pushOrientedQuad(col, bFL, bBL, bBR, bFR, 0, -1, 0);
    pushOrientedQuad(col, bFL, bFR, tFR, tFL, -ux, 0, -uz);
    pushOrientedQuad(col, bBR, bBL, tBL, tBR, ux, 0, uz);
    pushOrientedQuad(col, bBL, bFL, tFL, tBL, -rx, 0, -rz);
    pushOrientedQuad(col, bFR, bBR, tBR, tFR, rx, 0, rz);
}

// Emits a solid closed structural strip between consecutive cross-section stations.
function emitSectionBoxStrip(col, p0, p1, ux0, uz0, rx0, rz0, rx1, rz1, rL0, rR0, rL1, rR1, yBot0, yTop0, yBot1, yTop1) {
    const aBL = [p0[0] + rx0 * rL0, yBot0, p0[1] + rz0 * rL0];
    const aBR = [p0[0] + rx0 * rR0, yBot0, p0[1] + rz0 * rR0];
    const aTL = [p0[0] + rx0 * rL0, yTop0, p0[1] + rz0 * rL0];
    const aTR = [p0[0] + rx0 * rR0, yTop0, p0[1] + rz0 * rR0];
    const bBL = [p1[0] + rx1 * rL1, yBot1, p1[1] + rz1 * rL1];
    const bBR = [p1[0] + rx1 * rR1, yBot1, p1[1] + rz1 * rR1];
    const bTL = [p1[0] + rx1 * rL1, yTop1, p1[1] + rz1 * rL1];
    const bTR = [p1[0] + rx1 * rR1, yTop1, p1[1] + rz1 * rR1];

    // Top, bottom soffit, left fascia, right fascia
    pushOrientedQuad(col, aTL, bTL, bTR, aTR, 0, 1, 0);
    pushOrientedQuad(col, aBL, aBR, bBR, bBL, 0, -1, 0);
    pushOrientedQuad(col, aBL, bBL, bTL, aTL, -rx0, 0, -rz0);
    pushOrientedQuad(col, aBR, aTR, bTR, bBR, rx0, 0, rz0);
}

function pointClearOfAnyLower(px, pz, indexedAsphalt, indexedRail, pointClearFn) {
    if (indexedAsphalt && !pointClearFn(px, pz, indexedAsphalt, 2.2)) return false;
    if (indexedRail && !pointClearFn(px, pz, indexedRail, 3.4)) return false;
    return true;
}

// Stage 6: Emits ONE cohesive architectural structure per composite bridge:
//   - Unified walkable/drivable deck + raised curb strips for attached sidewalks
//   - ONE full-width concrete box-girder + underside soffit
//   - ONLY TWO outer parapets + coping rails (zero interior colliding walls!)
//   - Solid concrete abutment headwalls + wing walls sealing both hillside banks
//   - Obstacle-free piers (skipped completely for clear spans <= 28 m!)
//   - Sleepers & steel rails on all rail/tram bridge members.
export function emitGradeSeparations({
    plan,
    deckCollector,
    structCollector,
    sidewalkCollector = null,
    railSleeperCollector = null,
    railSteelCollector = null,
    sampleTerrainY,
    frame,
    indexedAsphalt = null,
    indexedRail = null,
    pointClearFn = null,
    localCustomModels = [],
    bespokeStructureWayIds = null,
    topologyCoveredWays = null,
    outWalls = null,
    pointToPolylineDistFn = null,
    addRailSleeperStripFn = null,
    addSteelRailsFn = null,
    assignSleeperLayersFn = null,
    roadMarkingCollector = null,
    addDashedLaneMarkingsFn = null,
    markingBaseOffsetM = 0.12,
    streetNearFn = null,
    // Distance from a point to the next way whose surface lies in a height range.
    nextEdgeAt = () => Infinity,
    outRailWays = null,
}) {
    if (!plan?.bridges?.length) return;

    // Collect all rail bridge member lines upfront for Z-fighting-free sleeper layering
    const allRailMembers = [];
    for (const br of plan.bridges) {
        for (const m of br.members) {
            if (m.gaugeM > 0 && m.railType === 'rail') allRailMembers.push(m.line);
        }
    }
    const sleeperLayers = (assignSleeperLayersFn && allRailMembers.length)
        ? assignSleeperLayersFn(allRailMembers)
        : null;
    let railMemberIdx = 0;

    for (const br of plan.bridges) {
        // Explicit OSM way ownership from bespoke civil models takes precedence over
        // legacy proximity heuristics. Even when a custom model owns the architectural
        // structure (arches, girders, piers, parapets), the continuous drivable deck,
        // physics support, rails, and markings are ALWAYS emitted so vehicles and
        // walkers cross seamlessly without gaps or steps.
        let coveredByCustomStructure = false;
        if (bespokeStructureWayIds && bespokeStructureWayIds.size > 0 && br.osmIds?.size) {
            for (const id of br.osmIds) {
                if (bespokeStructureWayIds.has(String(id))) {
                    coveredByCustomStructure = true;
                    break;
                }
            }
        } else if (!bespokeStructureWayIds && localCustomModels?.length && pointToPolylineDistFn) {
            for (const cm of localCustomModels) {
                const threshold = Math.max(10, Math.min(24, cm.radiusM * 0.78));
                if (pointToPolylineDistFn(cm.x, cm.z, br.primary.line) <= threshold) {
                    coveredByCustomStructure = true;
                    break;
                }
            }
        }

        const { pts, cum, totalLen, ux, uz, rx, rz, rMin, rMax, deckYs, girderDepthM, parapetH } = br;
        const n = pts.length;
        const parapetW = 0.28;

        // 1. ALWAYS emit the continuous walkable/drivable bridgeDeck across every span.
        //    When a bespoke civil model owns the superstructure, skip only the procedural
        //    box-girder, procedural parapets, procedural sidewalks, abutments, and piers.
        for (let i = 0; i < n - 1; i += 1) {
            const p0 = pts[i];
            const p1 = pts[i + 1];
            if (!insideTile((p0[0] + p1[0]) * 0.5, (p0[1] + p1[1]) * 0.5, frame, 4.0)) continue;
            const y0 = deckYs[i];
            const y1 = deckYs[i + 1];

            // Walkable/drivable top roadbed surface (+0.015 m above girder top)
            const d0L = [p0[0] + rx[i] * rMin[i], y0 + DECK_SKIN_M, p0[1] + rz[i] * rMin[i]];
            const d0R = [p0[0] + rx[i] * rMax[i], y0 + DECK_SKIN_M, p0[1] + rz[i] * rMax[i]];
            const d1L = [p1[0] + rx[i + 1] * rMin[i + 1], y1 + DECK_SKIN_M, p1[1] + rz[i + 1] * rMin[i + 1]];
            const d1R = [p1[0] + rx[i + 1] * rMax[i + 1], y1 + DECK_SKIN_M, p1[1] + rz[i + 1] * rMax[i + 1]];
            pushOrientedQuad(deckCollector, d0L, d1L, d1R, d0R, 0, 1, 0);

            if (coveredByCustomStructure) continue;

            // ONE unified structural concrete girder slab with crisp underside soffit
            emitSectionBoxStrip(
                structCollector,
                p0, p1, ux[i], uz[i], rx[i], rz[i], rx[i + 1], rz[i + 1],
                rMin[i] - 0.18, rMax[i] + 0.18,
                rMin[i + 1] - 0.18, rMax[i + 1] + 0.18,
                y0 - girderDepthM, y0,
                y1 - girderDepthM, y1,
            );

            // Outer parapets, open where another deck or the street joins at this level
            const open = (r0, r1, sign) => {
                const x = (p0[0] + rx[i] * r0 + p1[0] + rx[i + 1] * r1) * 0.5 + (rx[i] + rx[i + 1]) * 0.35 * sign;
                const z = (p0[1] + rz[i] * r0 + p1[1] + rz[i + 1] * r1) * 0.5 + (rz[i] + rz[i + 1]) * 0.35 * sign;
                return Boolean(plan.deckNear(x, z, (y0 + y1) * 0.5, { except: br })) || Boolean(streetNearFn?.(x, z, (y0 + y1) * 0.5));
            };
            if (!open(rMin[i], rMin[i + 1], -1)) {
                emitSectionBoxStrip(
                    structCollector,
                    p0, p1, ux[i], uz[i], rx[i], rz[i], rx[i + 1], rz[i + 1],
                    rMin[i] - 0.20, rMin[i] - 0.20 + parapetW,
                    rMin[i + 1] - 0.20, rMin[i + 1] - 0.20 + parapetW,
                    y0, y0 + parapetH,
                    y1, y1 + parapetH,
                );
                if (outWalls && insideTile((p0[0] + p1[0]) * 0.5, (p0[1] + p1[1]) * 0.5, frame, 0.2)) {
                    const rMid0 = rMin[i] - 0.20 + parapetW * 0.5;
                    const rMid1 = rMin[i + 1] - 0.20 + parapetW * 0.5;
                    outWalls.push(
                        p0[0] + rx[i] * rMid0, p0[1] + rz[i] * rMid0,
                        p1[0] + rx[i + 1] * rMid1, p1[1] + rz[i + 1] * rMid1,
                        Math.min(y0, y1), Math.max(y0, y1) + parapetH,
                        rx[i], rz[i],
                    );
                }
            }
            if (!open(rMax[i], rMax[i + 1], 1)) {
                emitSectionBoxStrip(
                    structCollector,
                    p0, p1, ux[i], uz[i], rx[i], rz[i], rx[i + 1], rz[i + 1],
                    rMax[i] + 0.20 - parapetW, rMax[i] + 0.20,
                    rMax[i + 1] + 0.20 - parapetW, rMax[i + 1] + 0.20,
                    y0, y0 + parapetH,
                    y1, y1 + parapetH,
                );
                if (outWalls && insideTile((p0[0] + p1[0]) * 0.5, (p0[1] + p1[1]) * 0.5, frame, 0.2)) {
                    const rMid0 = rMax[i] + 0.20 - parapetW * 0.5;
                    const rMid1 = rMax[i + 1] + 0.20 - parapetW * 0.5;
                    outWalls.push(
                        p0[0] + rx[i] * rMid0, p0[1] + rz[i] * rMid0,
                        p1[0] + rx[i + 1] * rMid1, p1[1] + rz[i + 1] * rMid1,
                        Math.min(y0, y1), Math.max(y0, y1) + parapetH,
                        -rx[i], -rz[i],
                    );
                }
            }

            // Raised pedestrian walkway strips along attached sidewalk members on road bridges
            if (sidewalkCollector && br.category === 'road') {
                for (const m of br.members) {
                    if (m.category !== 'ped') continue;
                    const sL = Math.max(rMin[i] + 0.08, m.meanLateralR - m.halfW);
                    const sR = Math.min(rMax[i] - 0.08, m.meanLateralR + m.halfW);
                    if (sR - sL < 0.4) continue;
                    emitSectionBoxStrip(
                        sidewalkCollector,
                        p0, p1, ux[i], uz[i], rx[i], rz[i], rx[i + 1], rz[i + 1],
                        sL, sR, sL, sR,
                        y0 + 0.01, y0 + 0.13,
                        y1 + 0.01, y1 + 0.13,
                    );
                }
            }
        }

        if (!coveredByCustomStructure) {

            // 2. Solid concrete abutment headwalls + short wing walls at BOTH ends
            //    (seals the cutting/embankment bank cleanly down below the lower corridor!).
            const emitAbutment = (endIdx, outSign) => {
                const ep = pts[endIdx];
                if (!insideTile(ep[0], ep[1], frame, 6.0)) return;
                const eUx = ux[endIdx] * outSign;
                const eUz = uz[endIdx] * outSign;
                const eRx = rx[endIdx];
                const eRz = rz[endIdx];
                const rL = rMin[endIdx] - 0.35;
                const rR = rMax[endIdx] + 0.35;
                const midR = (rL + rR) * 0.5;
                const halfSpanR = (rR - rL) * 0.5;
                const topY = deckYs[endIdx] - 0.02;
                // Foot below the ground just in front of the wall, across the whole width.
                let footY = topY;
                for (const r of [rL, midR, rR]) {
                    for (const d of [0.8, 3.0]) {
                        footY = Math.min(footY, sampleTerrainY(ep[0] - eUx * d + eRx * r, ep[1] - eUz * d + eRz * r));
                    }
                }
                footY -= 1.0;
                const wallH = topY - footY;
                if (wallH < 0.8) return;
                // Place abutment stem slightly outward into the bank so it NEVER intrudes
                // into the lower track/road clearance envelope underneath the bridge.
                const stemThick = 1.25;
                let recess = stemThick * 0.5;
                if (pointClearFn && indexedRail) {
                    const testX = ep[0] + eUx * 0.3 + eRx * midR;
                    const testZ = ep[1] + eUz * 0.3 + eRz * midR;
                    if (!pointClearFn(testX, testZ, indexedRail, 2.5)) {
                        recess += 1.05;
                    }
                }
                // The top of the wall is level; where the street falls away behind it, it stays under the street.
                const backU = recess + stemThick * 0.5;
                const streetY = u => sampleTerrainY(ep[0] + eUx * u + eRx * midR, ep[1] + eUz * u + eRz * midR);
                const falls = (streetY(0.5) - streetY(backU)) * backU / (backU - 0.5);
                const stemH = wallH - (falls > 0 ? Math.min(0.3, falls) : 0);
                // The wall and its wings leave out whatever passes below or beside the deck.
                const room = topY - 1.4 - footY;
                const clearAt = (u, r) => room <= 0
                    || nextEdgeAt(ep[0] + eUx * u + eRx * r, ep[1] + eUz * u + eRz * r, footY + 1, room - 1) > 0.35;
                const stemClear = r => clearAt(recess - stemThick * 0.5, r) && clearAt(recess + stemThick * 0.5, r);
                const strips = Math.max(2, Math.ceil((halfSpanR * 2) / 0.6));
                const stripW = (halfSpanR * 2) / strips;
                let from = null;
                for (let k = 0; k <= strips; k += 1) {
                    const ok = k < strips && stemClear(rL + (k + 0.5) * stripW);
                    if (ok && from === null) from = k;
                    if (ok || from === null) continue;
                    const mr = rL + (from + k) * 0.5 * stripW;
                    emitOrientedBox(
                        structCollector,
                        ep[0] + eUx * recess + eRx * mr, footY, ep[1] + eUz * recess + eRz * mr,
                        eUx, eUz, eRx, eRz,
                        stemThick * 0.5, (k - from) * 0.5 * stripW, stemH,
                    );
                    from = null;
                }
                // Left & right wing walls extending 3.2 m back into the approach embankment
                for (const sideR of [rL + 0.25, rR - 0.25]) {
                    if (![0, 1.5, 3].every(u => clearAt(stemThick + u, sideR))) continue;
                    const wx = ep[0] + eUx * (stemThick + 1.5) + eRx * sideR;
                    const wz = ep[1] + eUz * (stemThick + 1.5) + eRz * sideR;
                    emitOrientedBox(
                        structCollector,
                        wx, footY, wz,
                        eUx, eUz, eRx, eRz,
                        1.6, 0.28, wallH + 0.25,
                    );
                }
            };
            if (br.landsAt[0]) emitAbutment(0, -1);
            if (br.landsAt[1]) emitAbutment(n - 1, +1);

            // 3. Obstacle-free intermediate piers (ONLY for multi-span viaducts > 28 m!)
            if (totalLen > CLEAR_SINGLE_SPAN_MAX_M) {
                const pierCount = Math.max(1, Math.floor((totalLen - 12.0) / DEFAULT_PIER_SPACING_M));
                const spacing = totalLen / (pierCount + 1);
                const shifts = [0, 3.0, -3.0, 6.0, -6.0, 9.0, -9.0, 12.0, -12.0];

                const columnClear = (cx, cz, colBotY, colTopY, marginM) => {
                    if (pointClearFn && !pointClearOfAnyLower(cx, cz, indexedAsphalt, indexedRail, pointClearFn)) {
                        return false;
                    }
                    // Reject any road, track, or footway passing at or below the column's height range.
                    if (nextEdgeAt(cx, cz, colBotY, Math.max(2.0, colTopY - colBotY)) < marginM) {
                        return false;
                    }
                    // Never drop an upper viaduct pier through or onto a lower bridge deck.
                    for (const other of plan.bridges) {
                        if (other === br) continue;
                        const loc = deckLocation(other, cx, cz, marginM);
                        if (loc && loc.y < colTopY + 0.5 && loc.y > colBotY - 2.0) return false;
                    }
                    return true;
                };

                for (let pi = 1; pi <= pierCount; pi += 1) {
                    const targetS = spacing * pi;
                    let chosenS = null;
                    for (const ds of shifts) {
                        const candS = targetS + ds;
                        if (candS < 8.5 || candS > totalLen - 8.5) continue;
                        // Interpolate spine pose at candS
                        let lo = 0;
                        let hi = n - 1;
                        while (lo + 1 < hi) {
                            const mid = (lo + hi) >> 1;
                            if (cum[mid] <= candS) lo = mid;
                            else hi = mid;
                        }
                        const t = (candS - cum[lo]) / Math.max(1e-6, cum[hi] - cum[lo]);
                        const px = pts[lo][0] + (pts[hi][0] - pts[lo][0]) * t;
                        const pz = pts[lo][1] + (pts[hi][1] - pts[lo][1]) * t;
                        if (!insideTile(px, pz, frame, 2.0)) continue;
                        const width = rMax[lo] - rMin[lo];
                        const midR = (rMin[lo] + rMax[lo]) * 0.5;
                        const capTopY = br.deckAtS(candS) - girderDepthM + 0.04;
                        const colTopY = capTopY - 0.72;
                        let colsClear = true;
                        if (width > 7.5) {
                            for (const offR of [midR - width * 0.28, midR + width * 0.28]) {
                                const cx = px + rx[lo] * offR;
                                const cz = pz + rz[lo] * offR;
                                const cGy = sampleTerrainY(cx, cz) - 1.2;
                                if (!columnClear(cx, cz, cGy, colTopY, 1.35)) {
                                    colsClear = false;
                                    break;
                                }
                            }
                        } else {
                            const cx = px + rx[lo] * midR;
                            const cz = pz + rz[lo] * midR;
                            const cGy = sampleTerrainY(cx, cz) - 1.2;
                            const colHalfW = Math.min(1.5, Math.max(0.65, width * 0.24));
                            if (!columnClear(cx, cz, cGy, colTopY, colHalfW + 0.75)) {
                                colsClear = false;
                            }
                        }
                        if (!colsClear) continue;
                        chosenS = { s: candS, lo, hi, t, px, pz };
                        break;
                    }
                    if (!chosenS) continue;

                    const { s, lo, px, pz } = chosenS;
                    const pUx = ux[lo];
                    const pUz = uz[lo];
                    const pRx = rx[lo];
                    const pRz = rz[lo];
                    const rL = rMin[lo];
                    const rR = rMax[lo];
                    const width = rR - rL;
                    const midR = (rL + rR) * 0.5;
                    const capTopY = br.deckAtS(s) - girderDepthM + 0.04;
                    const capH = 0.72;
                    const gy = sampleTerrainY(px + pRx * midR, pz + pRz * midR) - 1.2;
                    const colTopY = capTopY - capH;
                    const colH = colTopY - gy;
                    if (colH < 1.4) continue;

                    // Concrete pier cap beam supporting the full composite girder width
                    emitOrientedBox(
                        structCollector,
                        px + pRx * midR, colTopY, pz + pRz * midR,
                        pUx, pUz, pRx, pRz,
                        0.68, Math.max(1.2, width * 0.44), capH,
                    );

                    // Twin columns for wide decks (> 7.5 m), single sturdy pier for narrower decks
                    if (width > 7.5) {
                        for (const offR of [midR - width * 0.28, midR + width * 0.28]) {
                            const cx = px + pRx * offR;
                            const cz = pz + pRz * offR;
                            const cGy = sampleTerrainY(cx, cz) - 1.2;
                            emitOrientedBox(
                                structCollector,
                                cx, cGy, cz,
                                pUx, pUz, pRx, pRz,
                                0.55, 0.55, colTopY - cGy + 0.05,
                            );
                        }
                    } else {
                        emitOrientedBox(
                            structCollector,
                            px + pRx * midR, gy, pz + pRz * midR,
                            pUx, pUz, pRx, pRz,
                            0.55, Math.min(1.5, Math.max(0.65, width * 0.24)), colH + 0.05,
                        );
                    }
                }
            }
        }

        // 4. Emit sleepers & steel rails on rail/tram decks and fallback dashed lane
        //    markings on road decks not already covered by solved laneTopology.
        const bridgeMarkingHeightAt = (x, z) => br.elevAt(x, z) + DECK_SKIN_M + markingBaseOffsetM;
        for (const m of br.members) {
            const hasSolvedTopology = Boolean(
                topologyCoveredWays
                && ((m.osmId && topologyCoveredWays.has(String(m.osmId)))
                    || (m.osmIds && [...m.osmIds].some(id => topologyCoveredWays.has(String(id))))),
            );
            if (!hasSolvedTopology && m.category === 'road' && m.laneOffsets?.length
                && roadMarkingCollector && addDashedLaneMarkingsFn) {
                addDashedLaneMarkingsFn(roadMarkingCollector, m.line, m.laneOffsets, bridgeMarkingHeightAt, frame);
            }
            if (!(m.gaugeM > 0)) continue;
            const sm = smoothRailPolyline(m.line, {
                maxFilletM: 14.0,
                minTurnDeg: 2.0,
                sampleSpacingM: 1.8,
                segMeta: m.segMeta,
            });
            const smoothLine = sm.pts;
            const provOpts = outRailWays ? {
                segMeta: sm.segMeta,
                mode: m.railType === 'rail' ? 'rail' : 'tram',
                inTunnel: false,
                onBridge: true,
                boreIndex: -1,
                outRailWays,
            } : null;
            if (m.railType === 'rail') {
                const layer = sleeperLayers ? (sleeperLayers[railMemberIdx++] || 0) : 0;
                const sleeperLiftM = 0.02 + layer * 0.02;
                const railLiftM = Math.max(0.04, sleeperLiftM + 0.012);
                if (addRailSleeperStripFn && railSleeperCollector) {
                    addRailSleeperStripFn(railSleeperCollector, smoothLine, m.gaugeM, br.elevAt, frame, sleeperLiftM, provOpts);
                }
                if (addSteelRailsFn && railSteelCollector) {
                    addSteelRailsFn(railSteelCollector, smoothLine, m.gaugeM, br.elevAt, frame, railLiftM, 0.045, null, provOpts);
                }
            } else if (addSteelRailsFn && railSteelCollector) {
                addSteelRailsFn(railSteelCollector, smoothLine, m.gaugeM, br.elevAt, frame, 0.03, 0.035, null, provOpts);
            }
        }
    }
}
