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
//   3. Computes exact clearance over every lower rail, tram, road, water, and
//      lower-layer bridge passing underneath, solving smooth grade-limited
//      longitudinal profiles without roller-coaster arches on short spans.
//   4. Produces abutment elevation pins fed back into `planCivilFormations` so
//      connecting ground-level approach roads/rails ramp flush to both abutments
//      with zero vertical steps, while solid concrete abutment headwalls and
//      wing walls retain the hillside/embankment on each side.
//   5. Uses clear single spans for bridges <= 28 m and shifts multi-span viaduct
//      piers clear of ALL lower railways, carriageways, and tracks.

import { smoothRailPolyline } from './baked-traffic-network.js';

const SPINE_STEP_M = 3.5;
const CLEAR_SINGLE_SPAN_MAX_M = 28.0;
const DEFAULT_PIER_SPACING_M = 24.0;

// Structural headroom (underside of girder above lower surface) & girder depth.
const CLEARANCE_BY_LOWER_KIND = Object.freeze({
    rail: 6.0,
    tram: 5.1,
    road: 4.7,
    water: 2.8,
    ped: 3.2,
});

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

function maxGradeForCategory(category) {
    if (category === 'rail') return 0.025;
    if (category === 'tram') return 0.06;
    return 0.075;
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
        .map(e => ({
            ...e,
            line: e.line.slice(),
            layer: Number.isFinite(e.layer) ? Math.max(1, Math.min(3, Math.round(e.layer))) : 1,
        }))
        .sort((a, b) => polylineLength(b.line) - polylineLength(a.line));

    const used = new Uint8Array(items.length);
    const out = [];
    for (let i = 0; i < items.length; i += 1) {
        if (used[i]) continue;
        used[i] = 1;
        const cur = { ...items[i], line: items[i].line.slice() };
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
                } else if (Math.hypot(tail[0] - c1[0], tail[1] - c1[1]) <= 1.8 && cEndDir && ok(tailDir, [-cEndDir[0], -cEndDir[1]])) {
                    cur.line = chain.concat(c.slice(0, -1).reverse());
                } else if (Math.hypot(head[0] - c1[0], head[1] - c1[1]) <= 1.8 && ok(cEndDir, headDir)) {
                    cur.line = c.slice(0, -1).concat(chain);
                } else if (Math.hypot(head[0] - c0[0], head[1] - c0[1]) <= 1.8 && cStartDir && ok([-cStartDir[0], -cStartDir[1]], headDir)) {
                    cur.line = c.slice(1).reverse().concat(chain);
                } else {
                    continue;
                }
                cur.halfW = Math.max(cur.halfW, cand.halfW);
                used[j] = 1;
                grew = true;
                break;
            }
        }
        out.push(cur);
    }
    return out;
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
    const assigned = new Uint8Array(sorted.length);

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
                if (cand.layer !== primary.layer) continue;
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
        clusters.push({
            layer: primary.layer,
            category: primary.category,
            primary,
            members,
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

// Smooth grade-limited vertical profile solver respecting lower-bound clearance `minDeckY[i]`
// while anchoring both ends at `yStart`, `yEnd`.
function solveBridgeVerticalProfile(cum, yStart, yEnd, minDeckY, maxGrade) {
    const n = cum.length;
    const totalLen = Math.max(0.1, cum[n - 1]);
    const y = new Float64Array(n);
    for (let i = 0; i < n; i += 1) {
        const frac = cum[i] / totalLen;
        const chord = yStart + (yEnd - yStart) * frac;
        y[i] = Math.max(chord, minDeckY[i]);
    }
    y[0] = yStart;
    y[n - 1] = yEnd;

    // Iteratively smooth interior crests while strictly honoring minDeckY[i] and maxGrade
    for (let iter = 0; iter < 18; iter += 1) {
        // Gentle Laplacian smoothing of interior points without dropping below clearance envelope
        for (let i = 1; i < n - 1; i += 1) {
            const avg = (y[i - 1] + y[i + 1]) * 0.5;
            if (avg > y[i]) y[i] = avg;
            else y[i] = Math.max(minDeckY[i], y[i] * 0.55 + avg * 0.45);
        }
        // Forward & backward grade-limit propagation (raises neighbors so profile never kinks)
        for (let i = 1; i < n - 1; i += 1) {
            const ds = Math.max(0.1, cum[i] - cum[i - 1]);
            if (y[i] < y[i - 1] - ds * maxGrade) y[i] = y[i - 1] - ds * maxGrade;
        }
        for (let i = n - 2; i >= 1; i -= 1) {
            const ds = Math.max(0.1, cum[i + 1] - cum[i]);
            if (y[i] < y[i + 1] - ds * maxGrade) y[i] = y[i + 1] - ds * maxGrade;
        }
        // Enforce clearance floor strictly
        for (let i = 1; i < n - 1; i += 1) {
            if (y[i] < minDeckY[i]) y[i] = minDeckY[i];
        }
    }
    return y;
}

// Helper: query all lower-layer corridors at point (x, z) to compute required deck elevation.
function evaluateUnderCrossingAt(x, z, cluster, lowerBridges, civilFormations, sampleTerrainY, waterYAt, girderDepthM, nearAbutment = false) {
    let reqY = -Infinity;
    let lowestUnderY = Infinity;
    let hitKind = null;

    // 1. Lower ground-level heavy rail / tram formations
    if (civilFormations?.sampleRailAt) {
        const railHit = civilFormations.sampleRailAt(x, z, NaN);
        if (railHit?.owned && finite(railHit.y)) {
            // Distinguish heavy rail vs tram by clearance (heavy rail needs overhead catenary headroom)
            const clearH = CLEARANCE_BY_LOWER_KIND.rail;
            const need = railHit.y + clearH + girderDepthM;
            if (need > reqY) { reqY = need; hitKind = 'rail'; }
            if (railHit.y < lowestUnderY) lowestUnderY = railHit.y;
        }
    }

    // 2. Lower ground-level drivable road formations
    //    Skip within 14 m of a road/ped bridge's own abutment so the bridge never mistakes its
    //    own connecting approach ramp for a lower crossing and self-boosts +5 m into the sky!
    if (civilFormations?.sampleRoadAt && !(nearAbutment && (cluster.category === 'road' || cluster.category === 'ped'))) {
        const roadHit = civilFormations.sampleRoadAt(x, z, NaN);
        if (roadHit?.owned && finite(roadHit.y)) {
            const clearH = CLEARANCE_BY_LOWER_KIND.road;
            const need = roadHit.y + clearH + girderDepthM;
            if (need > reqY) { reqY = need; hitKind = 'road'; }
            if (roadHit.y < lowestUnderY) lowestUnderY = roadHit.y;
        }
    }

    // 3. Lower-layer already-solved bridges (layer < cluster.layer)
    for (const lb of lowerBridges) {
        const proj = projectOntoSpine(x, z, lb.pts, lb.cum);
        if (proj.s < -1.5 || proj.s > lb.totalLen + 1.5) continue;
        const stIdx = Math.max(0, Math.min(lb.pts.length - 1, Math.round((proj.s / lb.totalLen) * (lb.pts.length - 1))));
        if (proj.r < lb.rMin[stIdx] - 1.0 || proj.r > lb.rMax[stIdx] + 1.0) continue;
        const lbY = lb.deckAtS(proj.s);
        const clearH = lb.category === 'rail' ? CLEARANCE_BY_LOWER_KIND.rail : CLEARANCE_BY_LOWER_KIND.road;
        const need = lbY + clearH + girderDepthM;
        if (need > reqY) { reqY = need; hitKind = lb.category; }
        if (lbY < lowestUnderY) lowestUnderY = lbY;
    }

    // 4. Water underneath
    if (typeof waterYAt === 'function') {
        const wy = waterYAt(x, z);
        if (finite(wy)) {
            const need = wy + CLEARANCE_BY_LOWER_KIND.water + girderDepthM;
            if (need > reqY) { reqY = need; hitKind = 'water'; }
            if (wy < lowestUnderY) lowestUnderY = wy;
        }
    }

    // 5. Fallback terrain clearance (ensures soffit never buries into ground)
    const gy = sampleTerrainY(x, z);
    if (finite(gy)) {
        if (gy < lowestUnderY) lowestUnderY = gy;
    }

    return { reqY, lowestUnderY, hitKind };
}

// Samples natural abutment elevation behind a bridge end, stepping outside any
// lower rail/road cutting so coarse DTM averaging across a cutting never drags
// an overpass abutment down into the track bed.
function sampleAbutmentApproachY(endX, endZ, outUx, outUz, category, civilFormations, sampleTerrainY) {
    const probes = [2.5, 6.0, 11.0, 17.0, 24.0];
    let bestY = -Infinity;
    let foundClean = false;

    for (const dist of probes) {
        const px = endX + outUx * dist;
        const pz = endZ + outUz * dist;
        // Skip probes still inside a lower rail cutting when solving a road/ped bridge
        if (category !== 'rail' && civilFormations?.sampleRailAt) {
            const rh = civilFormations.sampleRailAt(px, pz, NaN);
            if (rh?.owned) continue;
        }
        // Prefer the matching connecting civil formation's solved elevation
        if (category === 'rail' && civilFormations?.sampleRailAt) {
            const rh = civilFormations.sampleRailAt(px, pz, NaN);
            if (rh?.owned && finite(rh.y)) {
                if (!foundClean) { bestY = rh.y; foundClean = true; }
                else bestY = Math.max(bestY, rh.y);
                if (dist >= 6.0) break;
                continue;
            }
        } else if ((category === 'road' || category === 'ped') && civilFormations?.sampleRoadAt) {
            const rh = civilFormations.sampleRoadAt(px, pz, NaN);
            if (rh?.owned && finite(rh.y)) {
                if (!foundClean) { bestY = rh.y; foundClean = true; }
                else bestY = Math.max(bestY, rh.y);
                if (dist >= 6.0) break;
                continue;
            }
        }
        const gy = sampleTerrainY(px, pz);
        if (finite(gy) && gy > bestY) {
            bestY = gy;
            if (dist >= 11.0) break;
        }
    }

    if (!finite(bestY)) {
        const fallback = sampleTerrainY(endX, endZ);
        return finite(fallback) ? fallback : 0;
    }
    return bestY;
}

// Main planner: clusters parallel spans, solves layer-ordered clearances and
// vertical alignments, and outputs abutment pins for ground-level approaches.
export function planGradeSeparations({
    bridgeEntries = [],
    civilFormations = null,
    sampleTerrainY,
    waterYAt = null,
    querySolvedBridgeY = null,
    frame,
}) {
    const stitched = stitchBridgeSpans(bridgeEntries);
    const clusters = clusterCompositeBridges(stitched);
    // Already sorted by ascending layer (1 -> 2 -> 3)
    const solvedClusters = [];
    const abutmentPins = [];
    const underBridgeZones = [];

    for (const cl of clusters) {
        const { pts, cum, totalLen, ux, uz, rx, rz, rMin, rMax, girderDepthM, category } = cl;
        const n = pts.length;
        const lowerBridges = solvedClusters.filter(lb => lb.layer < cl.layer);

        // 1. Measure natural approach elevations behind both abutments (preferring unified regional solve)
        const preY0 = typeof querySolvedBridgeY === 'function' ? querySolvedBridgeY(pts[0][0], pts[0][1], cl.layer) : null;
        const preY1 = typeof querySolvedBridgeY === 'function' ? querySolvedBridgeY(pts[n - 1][0], pts[n - 1][1], cl.layer) : null;
        let yStart = finite(preY0)
            ? preY0
            : sampleAbutmentApproachY(pts[0][0], pts[0][1], -ux[0], -uz[0], category, civilFormations, sampleTerrainY);
        let yEnd = finite(preY1)
            ? preY1
            : sampleAbutmentApproachY(pts[n - 1][0], pts[n - 1][1], ux[n - 1], uz[n - 1], category, civilFormations, sampleTerrainY);

        // 2. Scan every spine station (center + left/right deck edges) for lower crossings
        const minDeckY = new Float64Array(n).fill(-Infinity);
        let maxCrossingReqY = -Infinity;
        let minUnderY = Infinity;
        let hasActiveCrossing = false;

        for (let i = 0; i < n; i += 1) {
            const frac = cum[i] / Math.max(0.1, totalLen);
            const [sx, sz] = pts[i];
            const lateralSamples = [0, rMin[i] * 0.65, rMax[i] * 0.65];
            let stationReq = -Infinity;
            let stationUnder = Infinity;
            const nearAbutment = cum[i] < 14.0 || (totalLen - cum[i]) < 14.0;
            for (const lr of lateralSamples) {
                const px = sx + rx[i] * lr;
                const pz = sz + rz[i] * lr;
                const res = evaluateUnderCrossingAt(
                    px, pz, cl, lowerBridges, civilFormations, sampleTerrainY, waterYAt, girderDepthM, nearAbutment,
                );
                if (res.hitKind && finite(res.reqY)) {
                    // Only enforce crossing clearance away from the very abutment lip (first/last 2.5 m)
                    if (cum[i] >= 1.5 && cum[i] <= totalLen - 1.5) {
                        if (res.reqY > stationReq) stationReq = res.reqY;
                        hasActiveCrossing = true;
                    }
                }
                if (finite(res.lowestUnderY) && res.lowestUnderY < stationUnder) {
                    stationUnder = res.lowestUnderY;
                }
            }
            if (finite(stationUnder) && stationUnder < minUnderY) minUnderY = stationUnder;
            if (finite(stationReq)) {
                minDeckY[i] = stationReq;
                if (stationReq > maxCrossingReqY) maxCrossingReqY = stationReq;
            } else if (frac >= 0.12 && frac <= 0.88 && finite(stationUnder)) {
                // Keep soffit clear over valley dips even when no vector corridor crosses
                minDeckY[i] = stationUnder + girderDepthM + 0.35;
            }
        }

        if (!finite(minUnderY)) minUnderY = Math.min(yStart, yEnd);

        // 3. Coupled abutment lifting:
        //    For short/medium bridges (<= 55 m, e.g., 16 m cutting overpass), lift the
        //    abutment elevations cleanly so the bridge itself is a straight / gently sloped
        //    structural slab (no cartoon sine-wave bump!), and pin the connecting approach
        //    roads to ramp smoothly up to the abutments over 25-40 m!
        const maxGrade = maxGradeForCategory(category);
        if (hasActiveCrossing && finite(maxCrossingReqY)) {
            if (totalLen <= 55.0) {
                const targetMid = maxCrossingReqY;
                const chordMid = (yStart + yEnd) * 0.5;
                if (targetMid > chordMid + 0.25) {
                    const lift = targetMid - chordMid;
                    // Cap excessive approach lift for realistic grades (road ramps <= 45 m)
                    const maxLift = category === 'rail' ? 3.5 : 6.5;
                    const appliedLift = Math.min(lift, maxLift);
                    // Bring both abutments up evenly so the span stays straight and clean
                    yStart = Math.max(yStart, targetMid - Math.min(1.2, totalLen * maxGrade * 0.35));
                    yEnd = Math.max(yEnd, targetMid - Math.min(1.2, totalLen * maxGrade * 0.35));
                    // Respect natural higher bank if one hillside is already above targetMid
                    if (yStart < chordMid + appliedLift) yStart = Math.max(yStart, Math.min(targetMid, yStart + appliedLift));
                    if (yEnd < chordMid + appliedLift) yEnd = Math.max(yEnd, Math.min(targetMid, yEnd + appliedLift));
                }
            } else {
                // Long viaduct: only lift an abutment if a required crossing sits right beside it
                for (let i = 0; i < n; i += 1) {
                    if (!finite(minDeckY[i])) continue;
                    const dStart = cum[i];
                    const dEnd = totalLen - cum[i];
                    if (dStart < 24.0) {
                        const needStart = minDeckY[i] - dStart * maxGrade;
                        if (needStart > yStart) yStart = needStart;
                    }
                    if (dEnd < 24.0) {
                        const needEnd = minDeckY[i] - dEnd * maxGrade;
                        if (needEnd > yEnd) yEnd = needEnd;
                    }
                }
            }
        } else if (!hasActiveCrossing) {
            // Pure terrain/valley bridge with no detected vector crossing under it:
            // keep flush abutment-to-abutment grade, ensuring soffit clears the dip.
            const chordMid = (yStart + yEnd) * 0.5;
            if (minUnderY > chordMid - girderDepthM - 1.2) {
                // Flat terrain without detected vector crossing (e.g. unmapped stream):
                // gentle 3.2 m clearance arch only if abutments are flat.
                const midIdx = Math.floor(n / 2);
                minDeckY[midIdx] = Math.max(minDeckY[midIdx], minUnderY + (category === 'ped' ? 3.2 : 4.2));
            }
        }

        // 4. Solve the unified structural longitudinal profile deckY[0..n-1]
        const deckYs = solveBridgeVerticalProfile(cum, yStart, yEnd, minDeckY, maxGrade);

        const deckAtS = (s) => {
            const clamped = Math.max(0, Math.min(totalLen, s));
            let lo = 0;
            let hi = n - 1;
            while (lo + 1 < hi) {
                const mid = (lo + hi) >> 1;
                if (cum[mid] <= clamped) lo = mid;
                else hi = mid;
            }
            const span = Math.max(1e-6, cum[hi] - cum[lo]);
            const t = (clamped - cum[lo]) / span;
            return deckYs[lo] + (deckYs[hi] - deckYs[lo]) * t;
        };

        const elevAt = (x, z) => {
            const proj = projectOntoSpine(x, z, pts, cum);
            return deckAtS(proj.s);
        };

        const solved = {
            ...cl,
            yStart,
            yEnd,
            minUnderY,
            deckYs,
            deckAtS,
            elevAt,
        };
        solvedClusters.push(solved);

        // 5. Export abutment pins for EVERY member span (carriageway, rail, AND attached sidewalks)
        //    so connecting ground-level approach corridors ramp flush into the bridge ends!
        const rampLenM = category === 'rail' ? 42.0 : 28.0;
        for (const m of cl.members) {
            const ml = m.line;
            const mStart = ml[0];
            const mEnd = ml[ml.length - 1];
            const dStart = dirUnit(ml[0], ml[1]) || [ux[0], uz[0]];
            const dEnd = dirUnit(ml[ml.length - 2], ml[ml.length - 1]) || [ux[n - 1], uz[n - 1]];
            const p0 = projectOntoSpine(mStart[0], mStart[1], pts, cum);
            const p1 = projectOntoSpine(mEnd[0], mEnd[1], pts, cum);
            const curbLift = (cl.category === 'road' && m.category === 'ped') ? 0.12 : 0;
            abutmentPins.push(
                {
                    x: mStart[0],
                    z: mStart[1],
                    // Outward direction into the ground-level approach
                    outUx: -dStart[0],
                    outUz: -dStart[1],
                    y: deckAtS(p0.s) + curbLift,
                    halfW: Math.max(2.2, m.halfW + 1.2),
                    category: m.category,
                    rampLenM,
                },
                {
                    x: mEnd[0],
                    z: mEnd[1],
                    outUx: dEnd[0],
                    outUz: dEnd[1],
                    y: deckAtS(p1.s) + curbLift,
                    halfW: Math.max(2.2, m.halfW + 1.2),
                    category: m.category,
                    rampLenM,
                },
            );
        }

        // Record under-bridge clear envelope so terrain grading under the span stays below soffit
        underBridgeZones.push({
            pts,
            cum,
            totalLen,
            rMin,
            rMax,
            deckAtS,
            girderDepthM,
            minUnderY,
        });
    }

    return {
        bridges: solvedClusters,
        abutmentPins,
        underBridgeZones,
        bridgeCount: solvedClusters.length,
    };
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
    pointToPolylineDistFn = null,
    addRailSleeperStripFn = null,
    addSteelRailsFn = null,
    assignSleeperLayersFn = null,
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
        let coveredByCustomModel = false;
        if (localCustomModels?.length && pointToPolylineDistFn) {
            for (const cm of localCustomModels) {
                const threshold = Math.max(10, Math.min(24, cm.radiusM * 0.78));
                if (pointToPolylineDistFn(cm.x, cm.z, br.primary.line) <= threshold) {
                    coveredByCustomModel = true;
                    break;
                }
            }
        }

        const { pts, cum, totalLen, ux, uz, rx, rz, rMin, rMax, deckYs, girderDepthM, parapetH } = br;
        const n = pts.length;
        const parapetW = 0.28;

        if (!coveredByCustomModel) {
            // 1. Unified composite deck + box-girder + ONLY TWO outer parapets
            for (let i = 0; i < n - 1; i += 1) {
                const p0 = pts[i];
                const p1 = pts[i + 1];
                if (!insideTile((p0[0] + p1[0]) * 0.5, (p0[1] + p1[1]) * 0.5, frame, 4.0)) continue;
                const y0 = deckYs[i];
                const y1 = deckYs[i + 1];

                // Walkable/drivable top roadbed surface (+0.02 m above girder top)
                const d0L = [p0[0] + rx[i] * rMin[i], y0 + 0.02, p0[1] + rz[i] * rMin[i]];
                const d0R = [p0[0] + rx[i] * rMax[i], y0 + 0.02, p0[1] + rz[i] * rMax[i]];
                const d1L = [p1[0] + rx[i + 1] * rMin[i + 1], y1 + 0.02, p1[1] + rz[i + 1] * rMin[i + 1]];
                const d1R = [p1[0] + rx[i + 1] * rMax[i + 1], y1 + 0.02, p1[1] + rz[i + 1] * rMax[i + 1]];
                pushOrientedQuad(deckCollector, d0L, d1L, d1R, d0R, 0, 1, 0);

                // ONE unified structural concrete girder slab with crisp underside soffit
                emitSectionBoxStrip(
                    structCollector,
                    p0, p1, ux[i], uz[i], rx[i], rz[i], rx[i + 1], rz[i + 1],
                    rMin[i] - 0.18, rMax[i] + 0.18,
                    rMin[i + 1] - 0.18, rMax[i + 1] + 0.18,
                    y0 - girderDepthM, y0,
                    y1 - girderDepthM, y1,
                );

                // Left outer parapet + coping cap
                emitSectionBoxStrip(
                    structCollector,
                    p0, p1, ux[i], uz[i], rx[i], rz[i], rx[i + 1], rz[i + 1],
                    rMin[i] - 0.20, rMin[i] - 0.20 + parapetW,
                    rMin[i + 1] - 0.20, rMin[i + 1] - 0.20 + parapetW,
                    y0, y0 + parapetH,
                    y1, y1 + parapetH,
                );
                // Right outer parapet + coping cap
                emitSectionBoxStrip(
                    structCollector,
                    p0, p1, ux[i], uz[i], rx[i], rz[i], rx[i + 1], rz[i + 1],
                    rMax[i] + 0.20 - parapetW, rMax[i] + 0.20,
                    rMax[i + 1] + 0.20 - parapetW, rMax[i + 1] + 0.20,
                    y0, y0 + parapetH,
                    y1, y1 + parapetH,
                );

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
                const localGround = sampleTerrainY(ep[0], ep[1]);
                const footY = Math.min(br.minUnderY, finite(localGround) ? localGround : topY) - 2.2;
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
                const cx = ep[0] + eUx * recess + eRx * midR;
                const cz = ep[1] + eUz * recess + eRz * midR;
                emitOrientedBox(
                    structCollector,
                    cx, footY, cz,
                    eUx, eUz, eRx, eRz,
                    stemThick * 0.5, halfSpanR, wallH,
                );
                // Left & right wing walls extending 3.2 m back into the approach embankment
                for (const sideR of [rL + 0.25, rR - 0.25]) {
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
            emitAbutment(0, -1);
            emitAbutment(n - 1, +1);

            // 3. Obstacle-free intermediate piers (ONLY for multi-span viaducts > 28 m!)
            if (totalLen > CLEAR_SINGLE_SPAN_MAX_M) {
                const pierCount = Math.max(1, Math.floor((totalLen - 12.0) / DEFAULT_PIER_SPACING_M));
                const spacing = totalLen / (pierCount + 1);
                const shifts = [0, 3.0, -3.0, 6.0, -6.0, 9.0, -9.0];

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
                        if (pointClearFn && !pointClearOfAnyLower(px, pz, indexedAsphalt, indexedRail, pointClearFn)) {
                            continue;
                        }
                        // Also check twin-column lateral positions for wide viaducts
                        const width = rMax[lo] - rMin[lo];
                        const midR = (rMin[lo] + rMax[lo]) * 0.5;
                        let colsClear = true;
                        if (pointClearFn && width > 7.5) {
                            for (const offR of [midR - width * 0.28, midR + width * 0.28]) {
                                const cx = px + rx[lo] * offR;
                                const cz = pz + rz[lo] * offR;
                                if (!pointClearOfAnyLower(cx, cz, indexedAsphalt, indexedRail, pointClearFn)) {
                                    colsClear = false;
                                    break;
                                }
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
                    const gy = sampleTerrainY(px, pz) - 1.2;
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

        // 4. Emit sleepers & steel rails on all rail/tram bridge members at exact composite deckY
        for (const m of br.members) {
            if (!(m.gaugeM > 0)) continue;
            const smoothLine = smoothRailPolyline(m.line, {
                maxFilletM: 14.0,
                minTurnDeg: 2.0,
                sampleSpacingM: 1.8,
            }).pts;
            if (m.railType === 'rail') {
                const layer = sleeperLayers ? (sleeperLayers[railMemberIdx++] || 0) : 0;
                const sleeperLiftM = 0.02 + layer * 0.02;
                const railLiftM = Math.max(0.04, sleeperLiftM + 0.012);
                if (addRailSleeperStripFn && railSleeperCollector) {
                    addRailSleeperStripFn(railSleeperCollector, smoothLine, m.gaugeM, br.elevAt, frame, sleeperLiftM);
                }
                if (addSteelRailsFn && railSteelCollector) {
                    addSteelRailsFn(railSteelCollector, smoothLine, m.gaugeM, br.elevAt, frame, railLiftM, 0.045);
                }
            } else if (addSteelRailsFn && railSteelCollector) {
                addSteelRailsFn(railSteelCollector, smoothLine, m.gaugeM, br.elevAt, frame, 0.03, 0.035);
            }
        }
    }
}
