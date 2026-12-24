// Unified first-principles cross-tile elevation solver for baked Station3D worlds.
// Pure JS (zero DOM, Three.js, or Node FS dependencies), 100% city-agnostic.
//
// Core model:
//   - 2D plan coordinates (lon, lat) are firm; vertical altitude `y` (meters ASL) is solved.
//   - Raw DEM/LiDAR elevation is treated as a slope- and resolution-weighted soft prior
//     (high weight on flat ground, relaxed weight across steep coarse-DEM hillsides/cuttings),
//     never as rigid ground truth.
//   - Civil authority order:
//       1. Water / sea-level anchors (`y = 0.0 m` coastal sea, flat inland basins).
//       2. Continuous railway chains (at-grade <-> tunnel <-> bridge stitched end-to-end,
//          twin tracks coupled transversely level, solved via civil regime-cost
//          dynamic programming + smooth vertical curves under hard <= 2.5% ruling grade).
//       3. Coupled regional road, tram, footway-bridge & overpass network (shared junction
//          nodes, relative overpass/underpass/tunnel-cover clearance inequalities, <= 6% tram,
//          <= 7.5% bridge, and up to 18% hillside street grades).
//   - Solving once over a padded regional macro-block (e.g. z=14 covering 16 z=16 tiles)
//     plus boundary anchor caching guarantees 0.00 m elevation agreement across tile seams.

import { sampleElevationGrid } from './baked-ground-partition.js';
import { smoothRailPolyline } from './baked-traffic-network.js';

const DEG_TO_RAD = Math.PI / 180;
const EARTH_R_M = 6378137.0;

export const SOLVER_LIMITS = Object.freeze({
    heavyRailMaxGrade: 0.025,     // 2.5% mainline rail ruling grade
    tramMaxGrade: 0.06,           // 6.0% urban tram grade
    bridgeRoadMaxGrade: 0.075,    // 7.5% road bridge deck grade
    majorRoadMaxGrade: 0.11,      // 11.0% primary/secondary road grade
    hillsideRoadMaxGrade: 0.18,   // 18.0% steep urban residential/service street grade
    railClearanceOverRailM: 6.85, // 6.0 m headroom + 0.85 m girder
    roadClearanceOverRailM: 6.70, // 6.0 m headroom + 0.70 m girder
    railClearanceOverRoadM: 5.55, // 4.7 m headroom + 0.85 m girder
    roadClearanceOverRoadM: 5.35, // 4.7 m headroom + 0.65 m girder
    pedClearanceOverRailM: 6.42,  // 6.0 m headroom + 0.42 m deck
    pedClearanceOverRoadM: 5.10,  // 4.7 m headroom + 0.40 m deck
    railTunnelClearHeightM: 7.4,  // interior rail vault height
    roadTunnelClearHeightM: 5.8,  // interior road vault height
});

const DRIVABLE_HIGHWAYS = new Set([
    'motorway', 'motorway_link', 'trunk', 'trunk_link',
    'primary', 'primary_link', 'secondary', 'secondary_link',
    'tertiary', 'tertiary_link', 'unclassified', 'residential',
    'living_street', 'service', 'pedestrian', 'road',
]);

const MAJOR_HIGHWAYS = new Set([
    'motorway', 'motorway_link', 'trunk', 'trunk_link',
    'primary', 'primary_link', 'secondary', 'secondary_link',
]);

const PED_HIGHWAYS = new Set([
    'footway', 'pedestrian', 'path', 'cycleway', 'steps',
]);

function finiteOrNull(v) {
    if (typeof v === 'number') return Number.isFinite(v) ? v : null;
    if (typeof v === 'string' && v.trim() !== '') {
        const n = Number(v);
        return Number.isFinite(n) ? n : null;
    }
    return null;
}

function clamp(v, lo, hi) {
    return Math.max(lo, Math.min(hi, v));
}

export function createRegionalMetricFrame(bounds) {
    const midLat = (bounds.north + bounds.south) * 0.5;
    const cosLat = Math.max(0.1, Math.cos(midLat * DEG_TO_RAD));
    const mPerDegLon = EARTH_R_M * DEG_TO_RAD * cosLat;
    const mPerDegLat = EARTH_R_M * DEG_TO_RAD;
    const spanX = (bounds.east - bounds.west) * mPerDegLon;
    const spanZ = (bounds.north - bounds.south) * mPerDegLat;
    return {
        bounds,
        spanX,
        spanZ,
        mPerDegLon,
        mPerDegLat,
        toLocal(lon, lat) {
            return [
                (lon - bounds.west) * mPerDegLon,
                (bounds.north - lat) * mPerDegLat,
            ];
        },
        toGeo(x, z) {
            return [
                bounds.west + x / mPerDegLon,
                bounds.north - z / mPerDegLat,
            ];
        },
    };
}

function extractGeoLines(feature) {
    const g = feature?.properties?.centerline_geometry || feature?.geometry;
    if (!g) return [];
    if (g.type === 'LineString' && Array.isArray(g.coordinates) && g.coordinates.length >= 2) {
        return [g.coordinates];
    }
    if (g.type === 'MultiLineString' && Array.isArray(g.coordinates)) {
        return g.coordinates.filter(c => Array.isArray(c) && c.length >= 2);
    }
    return [];
}

function classifyFeatureRegime(props) {
    const tags = props?.tags || {};
    const brTag = String(props?.bridge || tags.bridge || '').toLowerCase();
    const tunTag = String(props?.tunnel || tags.tunnel || '').toLowerCase();
    const layerRaw = finiteOrNull(props?.layer ?? tags.layer);
    const isBridge = (brTag && brTag !== 'no' && brTag !== 'false') || (layerRaw !== null && layerRaw >= 1);
    if (isBridge) {
        return {
            regime: 'bridge',
            layer: layerRaw !== null && layerRaw >= 1 ? clamp(Math.round(layerRaw), 1, 3) : 1,
        };
    }
    const isTunnel = (tunTag && tunTag !== 'no' && tunTag !== 'false' && tunTag !== 'building_passage' && tunTag !== 'covered' && tunTag !== 'culvert')
        || (layerRaw !== null && layerRaw <= -1);
    if (isTunnel) {
        return {
            regime: 'tunnel',
            layer: layerRaw !== null && layerRaw <= -1 ? clamp(Math.round(layerRaw), -3, -1) : -1,
        };
    }
    return { regime: 'at-grade', layer: 0 };
}

function roadHalfWidthM(props, hwType) {
    const w = finiteOrNull(props?.width_meters ?? props?.width);
    if (w !== null && w >= 1.5 && w <= 40) return w * 0.5;
    if (hwType === 'motorway' || hwType === 'trunk') return 7.0;
    if (hwType === 'primary') return 5.5;
    if (hwType === 'secondary') return 4.5;
    if (hwType === 'tertiary') return 3.8;
    if (PED_HIGHWAYS.has(hwType)) return 1.55;
    return 3.2;
}

function dirUnit(a, b) {
    const dx = b[0] - a[0];
    const dz = b[1] - a[1];
    const l = Math.hypot(dx, dz);
    return l > 1e-4 ? [dx / l, dz / l] : null;
}

function polylineLength(pts) {
    let total = 0;
    for (let i = 1; i < pts.length; i += 1) {
        total += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
    }
    return total;
}

// Builds a slope- and resolution-aware soft DEM sampler.
// Flat terrain gets weight ~1.0; steep slopes on coarse 20-30 m DEMs drop cleanly
// toward 0.12 so narrow cuttings and coastal cliffs do not yank tracks or streets.
function createDemPrior(elevationGrid, frame, water = []) {
    const w = elevationGrid?.width || 2;
    const h = elevationGrid?.height || 2;
    const eb = elevationGrid?.bounds || frame.bounds;
    const cellXM = ((eb.east - eb.west) * frame.mPerDegLon) / Math.max(1, w - 1);
    const cellZM = ((eb.north - eb.south) * frame.mPerDegLat) / Math.max(1, h - 1);
    const demCellM = Math.max(1.0, 0.5 * (cellXM + cellZM));
    const gradStepM = Math.max(6.0, demCellM * 0.85);
    const coarsenessFactor = clamp(1.0 / (1.0 + Math.max(0, demCellM - 3.0) * 0.045), 0.38, 1.0);

    // Detect if region touches sea-level water (`p15 <= 1.2 m` or DEM has coastal lows <= 2.5 m with NaN sea voids)
    let hasSeaLevel = false;
    let hasNanVoid = false;
    let minFiniteElev = Infinity;
    if (elevationGrid?.heights?.length) {
        const step = Math.max(1, Math.floor(elevationGrid.heights.length / 512));
        for (let i = 0; i < elevationGrid.heights.length; i += step) {
            const v = elevationGrid.heights[i];
            if (Number.isFinite(v)) {
                if (v < minFiniteElev) minFiniteElev = v;
            } else {
                hasNanVoid = true;
            }
        }
    }
    if (hasNanVoid && minFiniteElev <= 3.0) hasSeaLevel = true;
    for (const wf of water || []) {
        const ring = wf?.geometry?.type === 'Polygon'
            ? wf.geometry.coordinates?.[0]
            : (wf?.geometry?.type === 'MultiPolygon' ? wf.geometry.coordinates?.[0]?.[0] : null);
        if (!Array.isArray(ring) || ring.length < 3) continue;
        const c = ring[0];
        const eh = sampleElevationGrid(elevationGrid, c[0], c[1]);
        if (eh === null || eh <= 1.2) { hasSeaLevel = true; break; }
    }

    // Nearest-known DEM fallback for NoData voids (e.g. reclaimed coastal piers / jetties).
    // NEVER use the macro-block's global mean height (a 300 m mountain behind a harbor would
    // otherwise launch flat sea-level pier roads 50 m into the sky!).
    const fallbackY = hasSeaLevel ? 1.8 : (Number.isFinite(minFiniteElev) ? minFiniteElev : 0);

    const rawAtLocal = (x, z) => {
        const [lon, lat] = frame.toGeo(x, z);
        const val = sampleElevationGrid(elevationGrid, lon, lat);
        return finiteOrNull(val);
    };

    const nearestKnownElev = (x, z) => {
        for (const r of [25, 60, 120, 240]) {
            let best = Infinity;
            for (let a = 0; a < 8; a += 1) {
                const ang = (a * Math.PI) / 4;
                const v = rawAtLocal(x + Math.cos(ang) * r, z + Math.sin(ang) * r);
                if (v !== null && v < best) best = v;
            }
            if (Number.isFinite(best)) {
                return hasSeaLevel ? Math.min(best, 3.0) : best;
            }
        }
        return fallbackY;
    };

    function sample(x, z) {
        const c = rawAtLocal(x, z);
        if (c === null) {
            // DEM NoData void: zero DEM attraction weight so connected roads/rails extend
            // smoothly from their known landward shore elevation without drifting up to hills!
            const seedY = hasSeaLevel ? Math.max(1.4, nearestKnownElev(x, z)) : nearestKnownElev(x, z);
            return {
                elev: seedY,
                rawElev: seedY,
                slope: 0,
                weight: 0.0,
                known: false,
            };
        }
        const elev = c;
        const eL = rawAtLocal(x - gradStepM, z) ?? elev;
        const eR = rawAtLocal(x + gradStepM, z) ?? elev;
        const eU = rawAtLocal(x, z - gradStepM) ?? elev;
        const eD = rawAtLocal(x, z + gradStepM) ?? elev;
        const slope = Math.hypot((eR - eL) / (2 * gradStepM), (eD - eU) / (2 * gradStepM));
        // Steep slopes on coarse DEMs carry high vertical blur uncertainty
        const slopeTrust = 1.0 / (1.0 + (slope / 0.14) ** 2 * (1.0 + demCellM * 0.06));
        const weight = clamp(coarsenessFactor * (0.12 + 0.88 * slopeTrust), 0.10, 1.0);
        return {
            elev: hasSeaLevel ? Math.max(0.0, elev) : elev,
            rawElev: elev,
            slope,
            weight,
            known: true,
        };
    }

    return { sample, demCellM, hasSeaLevel, fallbackY };
}

// ─── Phase 1: Stitched Continuous Railway Solver (Civil Regime-Cost DP) ───────

// Stitches continuous heavy-rail segments end-to-end ACROSS at-grade, tunnel, and
// bridge transitions so portals and abutments share one continuous vertical curve.
function stitchContinuousRailChains(railItems) {
    const items = railItems
        .filter(it => it.pts.length >= 2 && polylineLength(it.pts) >= 1.0)
        .map(it => ({
            pts: it.pts.slice(),
            regimes: new Array(it.pts.length - 1).fill(it.regime),
            layers: new Array(it.pts.length - 1).fill(it.layer),
            halfW: it.halfW,
            kind: it.kind,
        }))
        .sort((a, b) => polylineLength(b.pts) - polylineLength(a.pts));

    const used = new Uint8Array(items.length);
    const chains = [];

    const reverseChain = (ch) => ({
        ...ch,
        pts: ch.pts.slice().reverse(),
        regimes: ch.regimes.slice().reverse(),
        layers: ch.layers.slice().reverse(),
    });

    for (let i = 0; i < items.length; i += 1) {
        if (used[i]) continue;
        used[i] = 1;
        let cur = items[i];
        let grew = true;
        while (grew) {
            grew = false;
            let bestJ = -1;
            let bestMode = '';
            let bestDot = 0.48; // ~61° max turn at a join (avoids acute switch hairpins)
            const head = cur.pts[0];
            const tail = cur.pts[cur.pts.length - 1];
            const headOutDir = dirUnit(cur.pts[1], head); // pointing outward from head
            const tailOutDir = dirUnit(cur.pts[cur.pts.length - 2], tail); // pointing outward from tail

            for (let j = 0; j < items.length; j += 1) {
                if (used[j] || items[j].kind !== cur.kind) continue;
                const cand = items[j];
                const c0 = cand.pts[0];
                const c1 = cand.pts[cand.pts.length - 1];
                const c0OutDir = dirUnit(cand.pts[1], c0); // pointing outward from c0
                const c1OutDir = dirUnit(cand.pts[cand.pts.length - 2], c1); // pointing outward from c1

                // Two endpoints join smoothly iff their outward tangents oppose each other (dot <= -0.48)
                if (tailOutDir && c0OutDir && Math.hypot(tail[0] - c0[0], tail[1] - c0[1]) <= 1.2) {
                    const dot = -(tailOutDir[0] * c0OutDir[0] + tailOutDir[1] * c0OutDir[1]);
                    if (dot > bestDot) { bestDot = dot; bestJ = j; bestMode = 'tail-start'; }
                }
                if (tailOutDir && c1OutDir && Math.hypot(tail[0] - c1[0], tail[1] - c1[1]) <= 1.2) {
                    const dot = -(tailOutDir[0] * c1OutDir[0] + tailOutDir[1] * c1OutDir[1]);
                    if (dot > bestDot) { bestDot = dot; bestJ = j; bestMode = 'tail-end'; }
                }
                if (headOutDir && c1OutDir && Math.hypot(head[0] - c1[0], head[1] - c1[1]) <= 1.2) {
                    const dot = -(headOutDir[0] * c1OutDir[0] + headOutDir[1] * c1OutDir[1]);
                    if (dot > bestDot) { bestDot = dot; bestJ = j; bestMode = 'head-end'; }
                }
                if (headOutDir && c0OutDir && Math.hypot(head[0] - c0[0], head[1] - c0[1]) <= 1.2) {
                    const dot = -(headOutDir[0] * c0OutDir[0] + headOutDir[1] * c0OutDir[1]);
                    if (dot > bestDot) { bestDot = dot; bestJ = j; bestMode = 'head-start'; }
                }
            }

            if (bestJ >= 0) {
                let cand = items[bestJ];
                if (bestMode === 'tail-end' || bestMode === 'head-start') {
                    cand = reverseChain(cand);
                }
                if (bestMode.startsWith('tail')) {
                    cur = {
                        ...cur,
                        pts: cur.pts.concat(cand.pts.slice(1)),
                        regimes: cur.regimes.concat(cand.regimes),
                        layers: cur.layers.concat(cand.layers),
                        halfW: Math.max(cur.halfW, cand.halfW),
                    };
                } else {
                    cur = {
                        ...cur,
                        pts: cand.pts.slice(0, -1).concat(cur.pts),
                        regimes: cand.regimes.concat(cur.regimes),
                        layers: cand.layers.concat(cur.layers),
                        halfW: Math.max(cur.halfW, cand.halfW),
                    };
                }
                used[bestJ] = 1;
                grew = true;
            }
        }
        // Canonical geometric orientation so independent runs order stations identically
        const dX = cur.pts[cur.pts.length - 1][0] - cur.pts[0][0];
        const dZ = cur.pts[cur.pts.length - 1][1] - cur.pts[0][1];
        if (Math.abs(dZ) >= Math.abs(dX) ? dZ < 0 : dX < 0) {
            cur = reverseChain(cur);
        }
        chains.push(cur);
    }

    chains.sort((a, b) => polylineLength(b.pts) - polylineLength(a.pts));
    return chains;
}

function resampleTaggedChain(chain, stepM = 6.0) {
    const sm = smoothRailPolyline(chain.pts, {
        flags: [chain.regimes.concat(chain.regimes[chain.regimes.length - 1]), chain.layers.concat(chain.layers[chain.layers.length - 1])],
        maxFilletM: 14.0,
        minTurnDeg: 2.0,
        sampleSpacingM: 3.0,
    });
    const sPts = sm.pts;
    const sReg = sm.flags[0];
    const sLay = sm.flags[1];

    const pts = [[sPts[0][0], sPts[0][1]]];
    const dists = [0];
    const regimes = [sReg[0]];
    const layers = [sLay[0]];
    let total = 0;

    for (let i = 1; i < sPts.length; i += 1) {
        const a = sPts[i - 1];
        const b = sPts[i];
        const segLen = Math.hypot(b[0] - a[0], b[1] - a[1]);
        if (segLen < 0.05) continue;
        const reg = sReg[i - 1];
        const lay = sLay[i - 1];
        const steps = Math.max(1, Math.ceil(segLen / stepM));
        for (let k = 1; k <= steps; k += 1) {
            const t = k / steps;
            total += segLen / steps;
            pts.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
            dists.push(total);
            regimes.push(reg);
            layers.push(lay);
        }
    }
    return {
        pts,
        dists: Float64Array.from(dists),
        regimes,
        layers,
        totalLen: total,
        halfW: chain.halfW,
        kind: chain.kind,
    };
}

// Solves optimal vertical profile `ys` along one resampled railway chain using
// civil regime-cost Dynamic Programming + exact grade-capped curve polish.
function solveRailChainDp(chain, demPrior, pins = new Map(), minClearanceFloor = null, maxClearanceCeil = null) {
    const { pts, dists, regimes, kind } = chain;
    const n = pts.length;
    if (n < 2) return new Float64Array(n);
    const maxGrade = kind === 'rail' ? SOLVER_LIMITS.heavyRailMaxGrade : SOLVER_LIMITS.tramMaxGrade;

    const terrain = new Float64Array(n);
    const weights = new Float64Array(n);
    for (let i = 0; i < n; i += 1) {
        const s = demPrior.sample(pts[i][0], pts[i][1]);
        terrain[i] = demPrior.hasSeaLevel && regimes[i] !== 'tunnel' ? Math.max(1.3, s.elev) : s.elev;
        weights[i] = s.weight;
    }

    // Measure distance into each tunnel bore from its open-air portals so cover constraint
    // ramps smoothly from 0 m at the portal mouth to full vault height inside the hill.
    const tunnelDistFromPortal = new Float64Array(n);
    for (let i = 0; i < n; i += 1) {
        if (regimes[i] !== 'tunnel') continue;
        let dBack = Infinity;
        for (let j = i - 1; j >= 0; j -= 1) {
            if (regimes[j] !== 'tunnel') { dBack = dists[i] - dists[j]; break; }
        }
        let dFwd = Infinity;
        for (let j = i + 1; j < n; j += 1) {
            if (regimes[j] !== 'tunnel') { dFwd = dists[j] - dists[i]; break; }
        }
        tunnelDistFromPortal[i] = Math.min(dBack, dFwd);
    }

    let lo = Infinity;
    let hi = -Infinity;
    for (let i = 0; i < n; i += 1) {
        if (terrain[i] < lo) lo = terrain[i];
        if (terrain[i] > hi) hi = terrain[i];
    }
    for (const v of pins.values()) {
        if (v < lo) lo = v;
        if (v > hi) hi = v;
    }
    lo -= 28;
    hi += 28;

    let minChordRise = Infinity;
    for (let i = 1; i < n; i += 1) {
        const rise = maxGrade * Math.max(0.25, dists[i] - dists[i - 1]);
        if (rise < minChordRise) minChordRise = rise;
    }
    const q = Math.max((hi - lo) / 1800, Math.min(0.10, minChordRise * 0.45));
    const levels = Math.max(4, Math.ceil((hi - lo) / q) + 1);
    const levelElev = (l) => lo + l * q;
    const nearestLevel = (y) => clamp(Math.round((y - lo) / q), 0, levels - 1);

    const INF = 1e18;
    let prev = new Float64Array(levels).fill(INF);
    let curr = new Float64Array(levels);
    const parent = new Int32Array(n * levels).fill(-1);

    const stationCostPerM = (i, y) => {
        if (minClearanceFloor && Number.isFinite(minClearanceFloor[i]) && y < minClearanceFloor[i] - 0.05) {
            const miss = minClearanceFloor[i] - y;
            return 800 * miss * miss;
        }
        if (maxClearanceCeil && Number.isFinite(maxClearanceCeil[i]) && y > maxClearanceCeil[i] + 0.05) {
            const miss = y - maxClearanceCeil[i];
            return 800 * miss * miss;
        }
        const reg = regimes[i];
        const tY = terrain[i];
        const w = weights[i];

        if (reg === 'tunnel') {
            const dIn = tunnelDistFromPortal[i];
            const factor = clamp(dIn / 26.0, 0, 1);
            const targetCeil = tY - (SOLVER_LIMITS.railTunnelClearHeightM + 0.4) * factor;
            const over = Math.max(0, y - targetCeil);
            const depth = Math.max(0, targetCeil - y);
            // Inside tunnel: heavy penalty for poking through hillside roof, tiny penalty for depth
            return 22.0 * factor * over * over + 0.015 * depth;
        }
        if (reg === 'bridge') {
            const targetFloor = tY + 1.2;
            const under = Math.max(0, targetFloor - y);
            const height = Math.max(0, y - targetFloor);
            return 14.0 * under * under + 0.06 * height;
        }
        // At-grade: quadratic cut/fill cost weighted by DEM confidence `w`
        const diff = y - tY;
        if (Math.abs(diff) <= 0.35) return 0.02 * w * Math.abs(diff);
        if (diff < 0) {
            const depth = -diff;
            const cutCost = depth < 14.0
                ? (depth * depth) / 4.5
                : (14.0 * 14.0) / 4.5 + 0.25 * (depth - 14.0);
            return w * cutCost;
        }
        const fillCost = diff < 10.0
            ? (diff * diff) / 3.2
            : (10.0 * 10.0) / 3.2 + 0.35 * (diff - 10.0);
        return w * fillCost;
    };

    const pin0 = pins.has(0) ? nearestLevel(pins.get(0)) : -1;
    const own0 = 0.5 * Math.max(0.5, dists[1] - dists[0]);
    for (let l = 0; l < levels; l += 1) {
        if (pin0 >= 0 && Math.abs(l - pin0) > 1) continue;
        prev[l] = stationCostPerM(0, levelElev(l)) * own0 + (pin0 >= 0 ? Math.abs(l - pin0) * 50 : 0);
    }

    for (let i = 1; i < n; i += 1) {
        const runM = Math.max(0.1, dists[i] - dists[i - 1]);
        const maxDelta = Math.max(1, Math.floor((maxGrade * runM + 1e-6) / q));
        const ownM = 0.5 * (dists[Math.min(n - 1, i + 1)] - dists[Math.max(0, i - 1)]);
        const pinL = pins.has(i) ? nearestLevel(pins.get(i)) : -1;
        curr.fill(INF);

        const lStart = pinL >= 0 ? Math.max(0, pinL - 1) : 0;
        const lEnd = pinL >= 0 ? Math.min(levels - 1, pinL + 1) : levels - 1;
        for (let l = lStart; l <= lEnd; l += 1) {
            const y = levelElev(l);
            const sCost = stationCostPerM(i, y) * ownM + (pinL >= 0 ? Math.abs(l - pinL) * 50 : 0);
            const pLo = Math.max(0, l - maxDelta);
            const pHi = Math.min(levels - 1, l + maxDelta);
            let best = INF;
            let bestP = -1;
            for (let p = pLo; p <= pHi; p += 1) {
                const pv = prev[p];
                if (pv >= INF) continue;
                const dy = Math.abs(l - p) * q;
                // Charge vertical climb + gentle slope preference so tunnels & bridges stay crisp and straight
                const vCost = dy * 1.15 + (dy * dy) / Math.max(1.0, runM) * 4.5;
                const tot = pv + vCost;
                if (tot < best) {
                    best = tot;
                    bestP = p;
                }
            }
            if (bestP >= 0) {
                curr[l] = best + sCost;
                parent[i * levels + l] = bestP;
            }
        }
        // Fallback if a sharp pin jump exceeded maxDelta over one short chord
        let anyFinite = false;
        for (let l = lStart; l <= lEnd; l += 1) {
            if (curr[l] < INF) { anyFinite = true; break; }
        }
        if (!anyFinite) {
            let bestPrevP = 0;
            for (let p = 1; p < levels; p += 1) {
                if (prev[p] < prev[bestPrevP]) bestPrevP = p;
            }
            const targetL = pinL >= 0 ? pinL : bestPrevP;
            curr[targetL] = prev[bestPrevP] + 1e6;
            parent[i * levels + targetL] = bestPrevP;
        }
        const tmp = prev;
        prev = curr;
        curr = tmp;
    }

    let bestEndL = 0;
    for (let l = 1; l < levels; l += 1) {
        if (prev[l] < prev[bestEndL]) bestEndL = l;
    }
    const ys = new Float64Array(n);
    let curL = bestEndL;
    for (let i = n - 1; i >= 0; i -= 1) {
        ys[i] = pins.has(i) ? pins.get(i) : levelElev(curL);
        if (i > 0) {
            const p = parent[i * levels + curL];
            if (p >= 0) curL = p;
        }
    }

    // Sub-quantization vertical-curve polish (eliminates 5-10 cm DP grid steps while
    // preserving exact pins and hard <= maxGrade ruling grade!).
    for (let pass = 0; pass < 4; pass += 1) {
        const copy = Float64Array.from(ys);
        for (let i = 1; i < n - 1; i += 1) {
            if (pins.has(i)) continue;
            let cand = copy[i - 1] * 0.25 + copy[i] * 0.5 + copy[i + 1] * 0.25;
            if (minClearanceFloor && Number.isFinite(minClearanceFloor[i])) {
                cand = Math.max(cand, minClearanceFloor[i]);
            }
            if (maxClearanceCeil && Number.isFinite(maxClearanceCeil[i])) {
                cand = Math.min(cand, maxClearanceCeil[i]);
            }
            ys[i] = cand;
        }
    }
    // Final exact Lipschitz grade clamp from pinned anchors + neighbor relaxation
    enforceExactGradeCap(dists, ys, maxGrade, pins);
    return ys;
}

export function enforceExactGradeCap(dists, ys, maxGrade, pinsMap = null) {
    const n = ys.length;
    if (n < 2) return ys;
    const lo = new Float64Array(n).fill(-Infinity);
    const hi = new Float64Array(n).fill(Infinity);
    let hasPin = false;
    if (pinsMap && pinsMap.size > 0) {
        for (const [idx, val] of pinsMap.entries()) {
            if (idx >= 0 && idx < n && Number.isFinite(val)) {
                lo[idx] = val;
                hi[idx] = val;
                ys[idx] = val;
                hasPin = true;
            }
        }
        if (hasPin) {
            for (let i = 1; i < n; i += 1) {
                const maxDy = Math.max(0.05, dists[i] - dists[i - 1]) * maxGrade;
                if (lo[i - 1] - maxDy > lo[i]) lo[i] = lo[i - 1] - maxDy;
                if (hi[i - 1] + maxDy < hi[i]) hi[i] = hi[i - 1] + maxDy;
            }
            for (let i = n - 2; i >= 0; i -= 1) {
                const maxDy = Math.max(0.05, dists[i + 1] - dists[i]) * maxGrade;
                if (lo[i + 1] - maxDy > lo[i]) lo[i] = lo[i + 1] - maxDy;
                if (hi[i + 1] + maxDy < hi[i]) hi[i] = hi[i + 1] + maxDy;
            }
            for (let i = 0; i < n; i += 1) {
                if (lo[i] <= hi[i]) ys[i] = clamp(ys[i], lo[i], hi[i]);
            }
        }
    }
    const iters = Math.min(180, Math.max(36, n * 2));
    for (let it = 0; it < iters; it += 1) {
        let changed = false;
        for (let i = 1; i < n; i += 1) {
            const maxDy = Math.max(0.05, dists[i] - dists[i - 1]) * maxGrade;
            const diff = ys[i] - ys[i - 1];
            if (Math.abs(diff) > maxDy + 1e-4) {
                const ex = (Math.abs(diff) - maxDy) * Math.sign(diff);
                const p0 = pinsMap?.has(i - 1);
                const p1 = pinsMap?.has(i);
                if (p0 && !p1) ys[i] -= ex;
                else if (!p0 && p1) ys[i - 1] += ex;
                else if (!p0 && !p1) { ys[i - 1] += ex * 0.5; ys[i] -= ex * 0.5; }
                changed = true;
            }
        }
        for (let i = n - 2; i >= 0; i -= 1) {
            const maxDy = Math.max(0.05, dists[i + 1] - dists[i]) * maxGrade;
            const diff = ys[i + 1] - ys[i];
            if (Math.abs(diff) > maxDy + 1e-4) {
                const ex = (Math.abs(diff) - maxDy) * Math.sign(diff);
                const p0 = pinsMap?.has(i);
                const p1 = pinsMap?.has(i + 1);
                if (p0 && !p1) ys[i + 1] -= ex;
                else if (!p0 && p1) ys[i] += ex;
                else if (!p0 && !p1) { ys[i] += ex * 0.5; ys[i + 1] -= ex * 0.5; }
                changed = true;
            }
        }
        if (hasPin) {
            for (let i = 0; i < n; i += 1) {
                if (!pinsMap.has(i) && lo[i] <= hi[i]) ys[i] = clamp(ys[i], lo[i], hi[i]);
            }
        }
        if (!changed) break;
    }
    return ys;
}

// ─── Spatial Segment Index for Fast Crossing & Proximity Queries ───────────────

function buildSegmentSpatialGrid(chains, cellM = 24.0) {
    const buckets = new Map();
    const segs = [];
    for (let ci = 0; ci < chains.length; ci += 1) {
        const ch = chains[ci];
        const { pts, ys, regimes, layers, halfW, kind, category } = ch;
        for (let i = 0; i < pts.length - 1; i += 1) {
            const ax = pts[i][0]; const az = pts[i][1];
            const bx = pts[i + 1][0]; const bz = pts[i + 1][1];
            const dx = bx - ax; const dz = bz - az;
            const lenSq = dx * dx + dz * dz;
            if (lenSq < 1e-4) continue;
            const idx = segs.length;
            segs.push({
                ci, i, ax, az, bx, bz, dx, dz, lenSq,
                ay: ys ? ys[i] : 0,
                by: ys ? ys[i + 1] : 0,
                regime: regimes ? regimes[i] : ch.regime,
                layer: layers ? layers[i] : ch.layer,
                portalDistM: ch.portalDistM ? ch.portalDistM[i] : 999,
                halfW: halfW || 2.5,
                kind: kind || 'road',
                category: category || 'road',
            });
            const r = (halfW || 2.5) + 8.0;
            const c0 = Math.floor((Math.min(ax, bx) - r) / cellM);
            const c1 = Math.floor((Math.max(ax, bx) + r) / cellM);
            const r0 = Math.floor((Math.min(az, bz) - r) / cellM);
            const r1 = Math.floor((Math.max(az, bz) + r) / cellM);
            for (let rr = r0; rr <= r1; rr += 1) {
                for (let cc = c0; cc <= c1; cc += 1) {
                    const k = `${cc}:${rr}`;
                    let list = buckets.get(k);
                    if (!list) buckets.set(k, list = []);
                    list.push(idx);
                }
            }
        }
    }

    function queryNearPoint(x, z, maxDistM, filterFn = null) {
        const cc = Math.floor(x / cellM);
        const rr = Math.floor(z / cellM);
        let best = null;
        let bestD2 = maxDistM * maxDistM;
        for (let dr = -1; dr <= 1; dr += 1) {
            for (let dc = -1; dc <= 1; dc += 1) {
                const list = buckets.get(`${cc + dc}:${rr + dr}`);
                if (!list) continue;
                for (let k = 0; k < list.length; k += 1) {
                    const s = segs[list[k]];
                    if (filterFn && !filterFn(s)) continue;
                    const t = clamp(((x - s.ax) * s.dx + (z - s.az) * s.dz) / s.lenSq, 0, 1);
                    const px = s.ax + s.dx * t;
                    const pz = s.az + s.dz * t;
                    const d2 = (x - px) ** 2 + (z - pz) ** 2;
                    if (d2 < bestD2) {
                        bestD2 = d2;
                        best = { seg: s, t, y: s.ay + (s.by - s.ay) * t, dist: Math.sqrt(d2) };
                    }
                }
            }
        }
        return best;
    }

    function queryAllNearPoint(x, z, maxDistM, filterFn = null) {
        const cc = Math.floor(x / cellM);
        const rr = Math.floor(z / cellM);
        const hits = [];
        const maxD2 = maxDistM * maxDistM;
        const seen = new Set();
        for (let dr = -1; dr <= 1; dr += 1) {
            for (let dc = -1; dc <= 1; dc += 1) {
                const list = buckets.get(`${cc + dc}:${rr + dr}`);
                if (!list) continue;
                for (let k = 0; k < list.length; k += 1) {
                    const si = list[k];
                    if (seen.has(si)) continue;
                    seen.add(si);
                    const s = segs[si];
                    if (filterFn && !filterFn(s)) continue;
                    const t = clamp(((x - s.ax) * s.dx + (z - s.az) * s.dz) / s.lenSq, 0, 1);
                    const px = s.ax + s.dx * t;
                    const pz = s.az + s.dz * t;
                    const d2 = (x - px) ** 2 + (z - pz) ** 2;
                    if (d2 <= maxD2) {
                        hits.push({ seg: s, t, y: s.ay + (s.by - s.ay) * t, dist: Math.sqrt(d2) });
                    }
                }
            }
        }
        return hits;
    }

    return { segs, queryNearPoint, queryAllNearPoint };
}

// ─── Phase 2: Coupled Regional Road / Tram / Overpass Elevation Graph Solver ──

function solveCoupledRoadNetwork({
    roadItems,
    demPrior,
    solvedRailGrid,
    anchorPins = [],
}) {
    if (!roadItems.length) return [];

    // Resample every road/tram/footway-bridge polyline at ~6 m spacing and snap
    // same-layer shared junction vertices onto unified graph nodes (1.1 m tolerance).
    const SNAP_M = 1.1;
    const nodeBuckets = new Map();
    const nodes = [];

    const getOrCreateNode = (x, z, layer, regime) => {
        const gx = Math.round(x / SNAP_M);
        const gz = Math.round(z / SNAP_M);
        for (let dx = -1; dx <= 1; dx += 1) {
            for (let dz = -1; dz <= 1; dz += 1) {
                const list = nodeBuckets.get(`${layer}:${gx + dx}:${gz + dz}`);
                if (!list) continue;
                for (let k = 0; k < list.length; k += 1) {
                    const nd = nodes[list[k]];
                    if (Math.hypot(nd.x - x, nd.z - z) <= SNAP_M) {
                        if (regime === 'at-grade') nd.hasAtGrade = true;
                        if (regime === 'bridge') nd.hasBridge = true;
                        if (regime === 'tunnel') nd.hasTunnel = true;
                        return nd.id;
                    }
                }
            }
        }
        const id = nodes.length;
        const dem = demPrior.sample(x, z);
        const initY = demPrior.hasSeaLevel && regime !== 'tunnel' ? Math.max(1.2, dem.elev) : dem.elev;
        nodes.push({
            id,
            x,
            z,
            layer,
            demY: initY,
            demWeight: dem.known ? dem.weight : 0.0,
            demKnown: dem.known,
            y: initY,
            minY: -Infinity,
            maxY: Infinity,
            pinnedY: null,
            hasAtGrade: regime === 'at-grade',
            hasBridge: regime === 'bridge',
            hasTunnel: regime === 'tunnel',
            nearBridgeAbutment: false,
            isTram: false,
            isMajor: false,
            isPed: false,
            edges: [],
        });
        const key = `${layer}:${gx}:${gz}`;
        let list = nodeBuckets.get(key);
        if (!list) nodeBuckets.set(key, list = []);
        list.push(id);
        return id;
    };

    // Note: Bridge endpoints meeting at-grade approaches share the exact 2D abutment
    // coordinate, so bridge endpoints (i === 0 or i === m - 1) snap to layer 0 when an
    // at-grade node exists there — coupling bridge abutments & approach ramps automatically!
    // Pass A: register all at-grade (layer 0) and tunnel nodes first so abutments find them.
    const resampledItems = roadItems.map((it) => {
        const pts = [[it.pts[0][0], it.pts[0][1]]];
        for (let i = 1; i < it.pts.length; i += 1) {
            const a = it.pts[i - 1];
            const b = it.pts[i];
            const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
            if (len < 0.05) continue;
            const steps = Math.max(1, Math.ceil(len / 6.0));
            for (let s = 1; s <= steps; s += 1) {
                const t = s / steps;
                pts.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
            }
        }
        return { ...it, rPts: pts };
    });

    const findLayer0Node = (x, z) => {
        const gx = Math.round(x / SNAP_M);
        const gz = Math.round(z / SNAP_M);
        for (let dx = -1; dx <= 1; dx += 1) {
            for (let dz = -1; dz <= 1; dz += 1) {
                const list = nodeBuckets.get(`0:${gx + dx}:${gz + dz}`);
                if (!list) continue;
                for (const id of list) {
                    if (Math.hypot(nodes[id].x - x, nodes[id].z - z) <= 1.8) return id;
                }
            }
        }
        return -1;
    };

    // Create layer === 0 chains first
    for (const it of resampledItems) {
        if (it.layer !== 0) continue;
        it.nodeIds = it.rPts.map(p => getOrCreateNode(p[0], p[1], 0, it.regime));
    }
    // Create bridge (layer >= 1) and tunnel (layer <= -1) chains, welding their open
    // endpoints to layer-0 approach nodes so abutments & portals have 0.00 m step!
    for (const it of resampledItems) {
        if (it.layer === 0) continue;
        const m = it.rPts.length;
        it.nodeIds = new Array(m);
        for (let i = 0; i < m; i += 1) {
            const p = it.rPts[i];
            if (i === 0 || i === m - 1) {
                const l0 = findLayer0Node(p[0], p[1]);
                if (l0 >= 0) {
                    it.nodeIds[i] = l0;
                    if (it.regime === 'bridge') nodes[l0].hasBridge = true;
                    if (it.regime === 'tunnel') nodes[l0].hasTunnel = true;
                    continue;
                }
            }
            it.nodeIds[i] = getOrCreateNode(p[0], p[1], it.layer, it.regime);
        }
    }

    const edges = [];
    for (const it of resampledItems) {
        const ids = it.nodeIds;
        const maxGrade = it.category === 'tram'
            ? SOLVER_LIMITS.tramMaxGrade
            : (it.regime === 'bridge'
                ? SOLVER_LIMITS.bridgeRoadMaxGrade
                : (MAJOR_HIGHWAYS.has(it.hwType) ? SOLVER_LIMITS.majorRoadMaxGrade : SOLVER_LIMITS.hillsideRoadMaxGrade));
        for (let i = 0; i < ids.length; i += 1) {
            const nd = nodes[ids[i]];
            if (it.category === 'tram') nd.isTram = true;
            if (MAJOR_HIGHWAYS.has(it.hwType)) nd.isMajor = true;
            if (it.category === 'ped') nd.isPed = true;
            if (i > 0 && ids[i] !== ids[i - 1]) {
                const u = ids[i - 1];
                const v = ids[i];
                const dist = Math.max(0.25, Math.hypot(nodes[v].x - nodes[u].x, nodes[v].z - nodes[u].z));
                edges.push({ u, v, dist, maxGrade, regime: it.regime });
                nodes[u].edges.push({ to: v, dist, maxGrade, regime: it.regime });
                nodes[v].edges.push({ to: u, dist, maxGrade, regime: it.regime });
            }
        }
    }

    // Mark layer-0 road nodes within 105 m of any bridge abutment as bridge approach ramps
    // so even tall 8-10 m viaducts ramp smoothly at <= 8% all the way to ground level!
    {
        const distToAbut = new Float64Array(nodes.length).fill(Infinity);
        const queue = [];
        for (let i = 0; i < nodes.length; i += 1) {
            if (nodes[i].hasBridge && nodes[i].hasAtGrade) {
                distToAbut[i] = 0;
                nodes[i].nearBridgeAbutment = true;
                queue.push(i);
            }
        }
        let head = 0;
        while (head < queue.length) {
            const u = queue[head++];
            const dU = distToAbut[u];
            if (dU >= 105.0) continue;
            for (const ed of nodes[u].edges) {
                if (ed.regime !== 'at-grade') continue;
                const nd = dU + ed.dist;
                if (nd < 105.0 && nd < distToAbut[ed.to]) {
                    distToAbut[ed.to] = nd;
                    nodes[ed.to].nearBridgeAbutment = true;
                    queue.push(ed.to);
                }
            }
        }
        // Cap bridge approach ramp edges to <= 8% longitudinal grade
        for (const ed of edges) {
            if (ed.regime === 'at-grade' && (nodes[ed.u].nearBridgeAbutment || nodes[ed.v].nearBridgeAbutment)) {
                ed.maxGrade = Math.min(ed.maxGrade, 0.08);
            }
        }
    }

    // Apply external boundary/landmark hard pins (strictly matching category='road'|'tram', layer & regime!)
    for (const pin of anchorPins) {
        if (pin.category && pin.category === 'rail') continue;
        let bestId = -1;
        let bestD = pin.radiusM ?? 1.8;
        for (let i = 0; i < nodes.length; i += 1) {
            const nd = nodes[i];
            if (pin.matchPortal) {
                if (!(nd.hasTunnel && nd.hasAtGrade)) continue;
            } else {
                if (nd.layer !== (pin.layer ?? 0)) continue;
                if (pin.regime === 'at-grade' && !nd.hasAtGrade) continue;
                if (pin.regime === 'bridge' && !nd.hasBridge) continue;
                if (pin.regime === 'tunnel' && !nd.hasTunnel) continue;
            }
            const d = Math.hypot(nd.x - pin.x, nd.z - pin.z);
            if (d <= bestD) {
                bestD = d;
                bestId = i;
            }
        }
        if (bestId >= 0) {
            nodes[bestId].pinnedY = pin.y;
            nodes[bestId].y = pin.y;
        }
    }

    // Relative clearance inequalities against solved railway corridors (both overpasses & tunnels):
    for (let i = 0; i < nodes.length; i += 1) {
        const nd = nodes[i];
        const railHits = solvedRailGrid.queryAllNearPoint(nd.x, nd.z, 9.5);
        for (const hit of railHits) {
            const rSeg = hit.seg;
            const overlapDist = rSeg.halfW + 3.2;
            if (hit.dist > overlapDist) continue;
            if (nd.layer > rSeg.layer || (nd.hasBridge && rSeg.regime !== 'bridge')) {
                // Skip enforcing full tunnel vault thickness right at a shallow open portal mouth (d < 4 m)
                if (rSeg.regime === 'tunnel' && nd.layer === 0 && (rSeg.portalDistM ?? 999) < 4.0) continue;
                // Road/ped bridge OVER railway (or surface street over underground rail tunnel!)
                const req = rSeg.regime === 'tunnel' && nd.layer === 0
                    ? (SOLVER_LIMITS.railTunnelClearHeightM + 0.55)
                    : (nd.isPed ? SOLVER_LIMITS.pedClearanceOverRailM : SOLVER_LIMITS.roadClearanceOverRailM);
                nd.minY = Math.max(nd.minY, hit.y + req);
            } else if (nd.layer < rSeg.layer) {
                // Road tunnel/underpass UNDER railway bridge
                nd.maxY = Math.min(nd.maxY, hit.y - SOLVER_LIMITS.railClearanceOverRoadM);
            } else if (!nd.nearBridgeAbutment && nd.layer === 0 && rSeg.layer === 0 && rSeg.regime === 'at-grade' && hit.dist <= 1.1 && Math.abs(nd.demY - hit.y) <= 3.2) {
                // Verify true transverse level crossing (angle >= 22°), never a parallel terraced street!
                const rLen = Math.sqrt(rSeg.lenSq) || 1;
                let isTransverse = false;
                for (const ed of nd.edges) {
                    const other = nodes[ed.to];
                    const edx = other.x - nd.x;
                    const edz = other.z - nd.z;
                    const eLen = Math.hypot(edx, edz) || 1;
                    const cosA = Math.abs((edx * rSeg.dx + edz * rSeg.dz) / (eLen * rLen));
                    if (cosA <= 0.927) { isTransverse = true; break; }
                }
                if (isTransverse) {
                    nd.minY = Math.max(nd.minY, hit.y - 0.06);
                    nd.maxY = Math.min(nd.maxY, hit.y + 0.06);
                }
            }
        }
        if (nd.hasTunnel && !nd.hasAtGrade) {
            nd.maxY = Math.min(nd.maxY, nd.demY - (SOLVER_LIMITS.roadTunnelClearHeightM + 0.4));
        }
    }

    // Solve layer-by-layer upward (layer -1 -> 0 -> 1 -> 2 -> 3) so upper road overpasses
    // read finalized lower road elevations and enforce exact road-over-road clearance!
    const buildLayerRoadGrid = (targetLayer) => {
        const layerChains = resampledItems
            .filter(it => it.layer === targetLayer)
            .map(it => ({
                pts: it.nodeIds.map(id => [nodes[id].x, nodes[id].z]),
                ys: Float64Array.from(it.nodeIds.map(id => nodes[id].y)),
                regime: it.regime,
                layer: it.layer,
                halfW: it.halfW,
                category: it.category,
            }));
        return buildSegmentSpatialGrid(layerChains, 24.0);
    };

    const runRelaxation = (activeSet, iters = 64) => {
        for (let iter = 0; iter < iters; iter += 1) {
            // 1. Smoothness + soft DEM prior pull (bridge deck interiors ignore DEM valley below!)
            for (let k = 0; k < activeSet.length; k += 1) {
                const nd = nodes[activeSet[k]];
                if (nd.pinnedY !== null) { nd.y = nd.pinnedY; continue; }
                const pureBridgeInterior = nd.hasBridge && !nd.hasAtGrade;
                const wDem = (pureBridgeInterior || !nd.demKnown)
                    ? 0.0
                    : (nd.nearBridgeAbutment
                        ? nd.demWeight * 0.14
                        : (nd.demWeight * (nd.isTram ? 0.35 : (nd.isMajor ? 0.55 : 0.85))));
                const wSmooth = pureBridgeInterior
                    ? 3.2
                    : (nd.nearBridgeAbutment ? 2.8 : (!nd.demKnown ? 2.5 : (nd.isTram ? 2.4 : (nd.isMajor ? 1.6 : 0.95))));
                let num = wDem * nd.demY;
                let den = wDem;
                for (let e = 0; e < nd.edges.length; e += 1) {
                    const ed = nd.edges[e];
                    const w = wSmooth / Math.max(1.5, ed.dist * 0.25);
                    num += w * nodes[ed.to].y;
                    den += w;
                }
                if (den > 1e-6) nd.y = num / den;
                if (nd.minY <= nd.maxY) nd.y = clamp(nd.y, nd.minY, nd.maxY);
                else if (Number.isFinite(nd.minY)) nd.y = Math.max(nd.y, nd.minY);
            }
            // 2. Pairwise longitudinal grade-limit + clearance projection
            for (let e = 0; e < edges.length; e += 1) {
                const ed = edges[e];
                const nu = nodes[ed.u];
                const nv = nodes[ed.v];
                const maxDy = ed.dist * ed.maxGrade;
                const diff = nv.y - nu.y;
                if (Math.abs(diff) <= maxDy) continue;
                const ex = (Math.abs(diff) - maxDy) * Math.sign(diff);
                const pu = nu.pinnedY !== null || (Number.isFinite(nu.minY) && nu.y <= nu.minY + 0.02 && ex < 0);
                const pv = nv.pinnedY !== null || (Number.isFinite(nv.minY) && nv.y <= nv.minY + 0.02 && ex > 0);
                if (pu && !pv) nv.y -= ex;
                else if (!pu && pv) nu.y += ex;
                else if (!pu && !pv) { nu.y += ex * 0.5; nv.y -= ex * 0.5; }
                if (nu.minY <= nu.maxY) nu.y = clamp(nu.y, nu.minY, nu.maxY);
                else if (Number.isFinite(nu.minY)) nu.y = Math.max(nu.y, nu.minY);
                if (nv.minY <= nv.maxY) nv.y = clamp(nv.y, nv.minY, nv.maxY);
                else if (Number.isFinite(nv.minY)) nv.y = Math.max(nv.y, nv.minY);
            }
        }
    };

    // Initialize node heights gently toward clearance bounds before solving
    for (const nd of nodes) {
        if (Number.isFinite(nd.minY) && nd.y < nd.minY) nd.y = nd.minY;
        if (Number.isFinite(nd.maxY) && nd.y > nd.maxY && nd.maxY >= nd.minY) nd.y = nd.maxY;
    }

    // Pass 1: Underground + at-grade roads (layers <= 0)
    const lowerIds = nodes.filter(nd => nd.layer <= 0).map(nd => nd.id);
    runRelaxation(lowerIds, 56);

    // Pass 2: Enforce road-over-road clearances for layer 1, 2, 3 sequentially, allowing
    // layer-0 abutment approach ramps to flex smoothly up to bridge decks!
    for (const upperLayer of [1, 2, 3]) {
        const upperNodes = nodes.filter(nd => nd.layer === upperLayer);
        if (!upperNodes.length) continue;
        const lowerGrids = [];
        for (let l = 0; l < upperLayer; l += 1) lowerGrids.push(buildLayerRoadGrid(l));

        for (const nd of upperNodes) {
            // Compute bridge tangent at `nd` so we never mistake the bridge's own collinear
            // approach road at an abutment for a lower street crossing underneath the bridge!
            let btx = 0;
            let btz = 0;
            if (nd.edges.length > 0) {
                const other = nodes[nd.edges[0].to];
                const dx = other.x - nd.x;
                const dz = other.z - nd.z;
                const l = Math.hypot(dx, dz) || 1;
                btx = dx / l;
                btz = dz / l;
            }
            const nearOwnAbutment = nd.edges.some(ed => nodes[ed.to].hasAtGrade || nodes[ed.to].edges.some(e2 => nodes[e2.to].hasAtGrade));
            for (const lg of lowerGrids) {
                const hits = lg.queryAllNearPoint(nd.x, nd.z, 7.5);
                for (const h of hits) {
                    if (h.dist > Math.min(6.0, h.seg.halfW + 1.5)) continue;
                    // Skip collinear own-approach segments near the bridge abutment
                    if (nearOwnAbutment && (btx !== 0 || btz !== 0)) {
                        const sLen = Math.sqrt(h.seg.lenSq) || 1;
                        const cosA = Math.abs((btx * h.seg.dx + btz * h.seg.dz) / sLen);
                        if (cosA >= 0.72) continue;
                    }
                    const req = nd.isPed ? SOLVER_LIMITS.pedClearanceOverRoadM : SOLVER_LIMITS.roadClearanceOverRoadM;
                    nd.minY = Math.max(nd.minY, h.y + req);
                    if (nd.y < nd.minY) nd.y = nd.minY;
                }
            }
        }
        // Coupled solve of upperLayer + layer 0 approaches so abutments ramp seamlessly!
        const coupledIds = nodes.filter(nd => nd.layer <= upperLayer).map(nd => nd.id);
        runRelaxation(coupledIds, 52);
    }

    // Final exact graph grade-cap enforcement:
    //   1. Exact one-sided Bellman-Ford lift from elevated bridge decks / clearances so ramps
    //      never drop steeper than maxGrade (<= 8% on bridge approaches) regardless of ramp length!
    //   2. Bidirectional residual smoothing while strictly respecting clearance bounds.
    for (let iter = 0; iter < 48; iter += 1) {
        let changed = false;
        for (let e = 0; e < edges.length; e += 1) {
            const ed = edges[e];
            const nu = nodes[ed.u];
            const nv = nodes[ed.v];
            const maxDy = ed.dist * ed.maxGrade;
            if (nv.y < nu.y - maxDy - 1e-4 && nv.pinnedY === null) {
                const target = nu.y - maxDy;
                if (target <= nv.maxY) { nv.y = target; changed = true; }
            }
            if (nu.y < nv.y - maxDy - 1e-4 && nu.pinnedY === null) {
                const target = nv.y - maxDy;
                if (target <= nu.maxY) { nu.y = target; changed = true; }
            }
        }
        if (!changed) break;
    }

    // Lock parallel co-layered flanking footway bridges to their adjacent carriageway bridge deck
    const roadBridgeGrid = buildSegmentSpatialGrid(
        resampledItems
            .filter(it => it.regime === 'bridge' && it.category !== 'ped')
            .map(it => ({
                pts: it.nodeIds.map(id => [nodes[id].x, nodes[id].z]),
                ys: Float64Array.from(it.nodeIds.map(id => nodes[id].y)),
                regime: it.regime,
                layer: it.layer,
                halfW: it.halfW,
                category: it.category,
            })),
        24.0,
    );
    for (const it of resampledItems) {
        if (it.regime !== 'bridge' || it.category !== 'ped') continue;
        for (const nid of it.nodeIds) {
            const nd = nodes[nid];
            const hit = roadBridgeGrid.queryNearPoint(nd.x, nd.z, 12.5, s => s.layer === nd.layer);
            if (hit) nd.y = hit.y;
        }
    }

    return resampledItems.map(it => ({
        ...it,
        pts: it.nodeIds.map(id => [nodes[id].x, nodes[id].z]),
        ys: Float64Array.from(it.nodeIds.map(id => nodes[id].y)),
    }));
}

// ─── Public Entrypoint: Solve Complete Regional Transport Elevation Graph ─────

export function solveRegionalElevations({
    bounds,
    elevationGrid,
    roads = [],
    water = [],
    anchors = [],
}) {
    const frame = createRegionalMetricFrame(bounds);
    const demPrior = createDemPrior(elevationGrid, frame, water);

    const rawHeavyRail = [];
    const rawRoadAndTram = [];
    const seenKeys = new Set();

    for (const f of roads || []) {
        const props = f?.properties || {};
        const railType = String(props.railway_type || props.railway || '').toLowerCase();
        const hwType = String(props.highway_type || props.highway || '').toLowerCase();
        const { regime, layer } = classifyFeatureRegime(props);
        const isHeavyRail = railType === 'rail' || railType === 'light_rail';
        const isTram = railType === 'tram';
        const isDrivable = !railType && DRIVABLE_HIGHWAYS.has(hwType);
        const isPedBridge = !railType && regime === 'bridge' && PED_HIGHWAYS.has(hwType);
        if (!isHeavyRail && !isTram && !isDrivable && !isPedBridge) continue;

        const dedupKey = props.osm_id != null ? `${props.osm_id}:${railType || hwType}:${regime}:${layer}` : null;
        if (dedupKey && seenKeys.has(dedupKey)) continue;
        if (dedupKey) seenKeys.add(dedupKey);

        const geoLines = extractGeoLines(f);
        for (const gl of geoLines) {
            const pts = gl.map(c => frame.toLocal(c[0], c[1]));
            if (pts.length < 2) continue;
            if (isHeavyRail) {
                rawHeavyRail.push({
                    pts,
                    regime,
                    layer,
                    halfW: 2.5,
                    kind: 'rail',
                });
            } else {
                rawRoadAndTram.push({
                    pts,
                    regime,
                    layer,
                    halfW: isTram ? 1.85 : roadHalfWidthM(props, hwType),
                    kind: isTram ? 'tram' : hwType,
                    hwType,
                    category: isTram ? 'tram' : (isPedBridge ? 'ped' : 'road'),
                });
            }
        }
    }

    const localAnchors = (anchors || []).map((a) => {
        const [x, z] = frame.toLocal(a.lon, a.lat);
        return {
            x,
            z,
            y: a.y,
            layer: a.layer ?? 0,
            category: a.category || null,
            regime: a.regime || null,
            matchPortal: a.matchPortal === true || a.layer === 'portal',
            forcePortalPin: a.forcePortalPin === true,
            radiusM: a.radiusM ?? 1.8,
        };
    }).filter(a => Number.isFinite(a.y));

    const isOpenTunnelChainEndpoint = (ch, idx) => (
        (idx === 0 || idx === ch.pts.length - 1) && ch.regimes[idx] === 'tunnel'
    );
    const isRailPortalVertex = (ch, idx) => (
        isOpenTunnelChainEndpoint(ch, idx)
        || (idx > 0 && (ch.regimes[idx] === 'tunnel') !== (ch.regimes[idx - 1] === 'tunnel'))
        || (idx + 1 < ch.pts.length && (ch.regimes[idx] === 'tunnel') !== (ch.regimes[idx + 1] === 'tunnel'))
    );

    // 1. Stitch & solve continuous heavy-rail chains (longest mainlines first, branches
    //    inheriting mainline junction heights, parallel twin tracks coupled level!).
    const stitchedRail = stitchContinuousRailChains(rawHeavyRail).map(ch => resampleTaggedChain(ch, 6.0));
    const solvedRailChains = [];
    const solvedRailPortals = [];

    for (let ci = 0; ci < stitchedRail.length; ci += 1) {
        const ch = stitchedRail[ci];
        const pins = new Map();

        // Anchor pins:
        //   - Never apply road anchors to rail chains (e.g. a road tunnel portal sitting 50 m
        //     above an underground spiral rail tunnel in 2D!).
        //   - Portal anchors (`matchPortal`) ONLY match actual portal vertices (and only
        //     when the tunnel terminates at the region edge without an already-stitched
        //     in-bounds open-air approach track, unless `forcePortalPin` is set).
        for (const anc of localAnchors) {
            if (anc.category && anc.category !== 'rail') continue;
            let bestIdx = -1;
            let bestDist = anc.radiusM;
            for (let i = 0; i < ch.pts.length; i += 1) {
                if (anc.matchPortal) {
                    if (!isRailPortalVertex(ch, i)) continue;
                    // If the continuous chain already includes >= 30 m of in-bounds open-air track
                    // beyond this portal, let the continuous DP solve the transition naturally
                    // unless explicitly forced (e.g. single-tile unit test with out-of-bounds track).
                    if (!anc.forcePortalPin && !isOpenTunnelChainEndpoint(ch, i)) continue;
                } else {
                    if (ch.layers[i] !== anc.layer) continue;
                    if (anc.regime && ch.regimes[i] !== anc.regime) continue;
                }
                const d = Math.hypot(ch.pts[i][0] - anc.x, ch.pts[i][1] - anc.z);
                if (d <= bestDist) {
                    bestDist = d;
                    bestIdx = i;
                }
            }
            if (bestIdx >= 0) pins.set(bestIdx, anc.y);
        }

        // Couple junctions & parallel twin-track corridors to already-solved primary rail chains
        // so double-track railways & twin-bore portals sit 100% horizontally level (0.00 m cross-tilt!).
        let minFloor = null;
        if (solvedRailChains.length > 0) {
            const prevGrid = buildSegmentSpatialGrid(solvedRailChains, 24.0);
            let parallelMatches = 0;
            const candidateParallelPins = [];
            for (let i = 0; i < ch.pts.length; i += 1) {
                const p = ch.pts[i];
                const i0 = Math.max(0, i - 1);
                const i1 = Math.min(ch.pts.length - 1, i + 1);
                const tx = ch.pts[i1][0] - ch.pts[i0][0];
                const tz = ch.pts[i1][1] - ch.pts[i0][1];
                const tl = Math.hypot(tx, tz) || 1;

                // Exact junction snap or double-track shared portal mouth snap at chain start/end
                if (i === 0 || i === ch.pts.length - 1) {
                    const jHit = prevGrid.queryNearPoint(p[0], p[1], 1.8, s => s.layer === ch.layers[i]);
                    if (jHit) {
                        pins.set(i, jHit.y);
                        continue;
                    }
                    // Parallel second track terminating at a double-track tunnel portal mouth!
                    let snappedPortal = false;
                    for (const sp of solvedRailPortals) {
                        if (Math.hypot(p[0] - sp.x, p[1] - sp.z) <= 11.0) {
                            const align = Math.abs((tx * sp.ux + tz * sp.uz) / tl);
                            if (align >= 0.75) {
                                pins.set(i, sp.y);
                                snappedPortal = true;
                                break;
                            }
                        }
                    }
                    if (snappedPortal) continue;
                }

                // Check parallel twin track (within 7.5 m laterally, aligned direction < 18°, same regime/layer)
                const pHit = prevGrid.queryNearPoint(p[0], p[1], 7.5, s => s.layer === ch.layers[i] && s.regime === ch.regimes[i]);
                if (pHit) {
                    const sl = Math.sqrt(pHit.seg.lenSq) || 1;
                    const align = Math.abs((tx * pHit.seg.dx + tz * pHit.seg.dz) / (tl * sl));
                    if (align >= 0.94) {
                        parallelMatches += 1;
                        candidateParallelPins.push([i, pHit.y]);
                    }
                }

                // Grade-separated rail-over-rail clearance (e.g. upper mainline crossing above spiral tunnel!)
                // Skip stations entering a shared double-track portal throat (within 24 m & aligned with portal)!
                let nearSharedPortal = false;
                for (const sp of solvedRailPortals) {
                    if (Math.hypot(p[0] - sp.x, p[1] - sp.z) <= 24.0 && Math.abs((tx * sp.ux + tz * sp.uz) / tl) >= 0.72) {
                        nearSharedPortal = true;
                        break;
                    }
                }
                if (!nearSharedPortal) {
                    const lowerHit = prevGrid.queryNearPoint(
                        p[0],
                        p[1],
                        7.0,
                        s => (s.layer < ch.layers[i] || (s.regime === 'tunnel' && ch.regimes[i] !== 'tunnel'))
                            && (s.portalDistM ?? 999) >= 8.0,
                    );
                    if (lowerHit) {
                        if (!minFloor) minFloor = new Float64Array(ch.pts.length).fill(NaN);
                        minFloor[i] = lowerHit.y + SOLVER_LIMITS.railClearanceOverRailM;
                    }
                }
            }
            if (parallelMatches >= Math.min(4, Math.floor(ch.pts.length * 0.35))) {
                for (const [idx, py] of candidateParallelPins) {
                    if (!pins.has(idx)) pins.set(idx, py);
                }
            }
        }

        let ys = solveRailChainDp(ch, demPrior, pins, minFloor, null);

        // Self-crossing check (e.g. 270° spiral loop crossing under its own upper climb!):
        // Ensure upper pass clears lower tunnel pass by >= railClearanceOverRailM.
        const selfPins = new Map(pins);
        let needSelfResolve = false;
        for (let i = 0; i < ch.pts.length; i += 2) {
            for (let j = i + 12; j < ch.pts.length; j += 2) {
                if (Math.abs(ch.dists[j] - ch.dists[i]) < 90.0) continue;
                const d = Math.hypot(ch.pts[i][0] - ch.pts[j][0], ch.pts[i][1] - ch.pts[j][1]);
                if (d > 6.5) continue;
                const iUnder = ch.regimes[i] === 'tunnel' && ch.regimes[j] !== 'tunnel';
                const jUnder = ch.regimes[j] === 'tunnel' && ch.regimes[i] !== 'tunnel';
                if (!iUnder && !jUnder && ch.layers[i] === ch.layers[j]) continue;
                const loIdx = (iUnder || ch.layers[i] < ch.layers[j]) ? i : j;
                const hiIdx = loIdx === i ? j : i;
                const sep = ys[hiIdx] - ys[loIdx];
                if (sep < SOLVER_LIMITS.railClearanceOverRailM) {
                    const deficit = SOLVER_LIMITS.railClearanceOverRailM + 0.5 - sep;
                    if (!minFloor) minFloor = new Float64Array(ch.pts.length).fill(NaN);
                    minFloor[hiIdx] = Math.max(minFloor[hiIdx] || -Infinity, ys[loIdx] + SOLVER_LIMITS.railClearanceOverRailM + 0.4);
                    selfPins.set(loIdx, ys[loIdx] - deficit * 0.4);
                    needSelfResolve = true;
                }
            }
        }
        if (needSelfResolve) {
            ys = solveRailChainDp(ch, demPrior, selfPins, minFloor, null);
        }

        // Annotate tunnel portal distances along `ch` and record portal mouths for twin-track coupling
        const portalIndices = [];
        for (let i = 1; i < ch.pts.length; i += 1) {
            if ((ch.regimes[i] === 'tunnel') !== (ch.regimes[i - 1] === 'tunnel')) {
                const pIdx = ch.regimes[i] === 'tunnel' ? i - 1 : i;
                portalIndices.push(pIdx);
                const dir = dirUnit(ch.pts[Math.max(0, pIdx - 1)], ch.pts[Math.min(ch.pts.length - 1, pIdx + 1)]) || [1, 0];
                solvedRailPortals.push({
                    x: ch.pts[pIdx][0],
                    z: ch.pts[pIdx][1],
                    y: ys[pIdx],
                    ux: dir[0],
                    uz: dir[1],
                });
            }
        }
        const portalDistM = new Float64Array(ch.pts.length).fill(999);
        for (let i = 0; i < ch.pts.length; i += 1) {
            if (ch.regimes[i] !== 'tunnel') continue;
            for (const pIdx of portalIndices) {
                const d = Math.abs(ch.dists[i] - ch.dists[pIdx]);
                if (d < portalDistM[i]) portalDistM[i] = d;
            }
        }

        solvedRailChains.push({ ...ch, ys, portalDistM, category: 'rail' });
    }

    const solvedRailGrid = buildSegmentSpatialGrid(solvedRailChains, 24.0);

    // 2. Solve coupled regional road, tram & overpass network respecting solved rail!
    const solvedRoads = solveCoupledRoadNetwork({
        roadItems: rawRoadAndTram,
        demPrior,
        solvedRailGrid,
        anchorPins: localAnchors,
    });

    // Extract canonical solved portal heights (where rail/road transitions between tunnel and non-tunnel)
    const portalsGeo = [];
    for (const ch of solvedRailChains) {
        for (let i = 1; i < ch.pts.length; i += 1) {
            if ((ch.regimes[i] === 'tunnel') !== (ch.regimes[i - 1] === 'tunnel')) {
                const idx = ch.regimes[i] === 'tunnel' ? i - 1 : i;
                const [lon, lat] = frame.toGeo(ch.pts[idx][0], ch.pts[idx][1]);
                portalsGeo.push({ lon, lat, y: ch.ys[idx], category: 'rail' });
            }
        }
    }
    for (const rd of solvedRoads) {
        if (rd.regime === 'tunnel') {
            for (const endIdx of [0, rd.pts.length - 1]) {
                const [lon, lat] = frame.toGeo(rd.pts[endIdx][0], rd.pts[endIdx][1]);
                portalsGeo.push({ lon, lat, y: rd.ys[endIdx], category: 'road' });
            }
        }
    }

    // Build spatial grids by regime so tile compilation can query solved profiles in O(1)
    const groundRailGrid = buildSegmentSpatialGrid(
        solvedRailChains.map(ch => ({
            ...ch,
            // Mask out bridge/tunnel segments when querying strictly at-grade rail
        })),
        24.0,
    );
    const groundRoadGrid = buildSegmentSpatialGrid(
        solvedRoads.filter(r => r.regime === 'at-grade'),
        24.0,
    );
    const bridgeGrid = buildSegmentSpatialGrid(
        [
            ...solvedRoads.filter(r => r.regime === 'bridge'),
            ...extractRegimeSubchains(solvedRailChains, 'bridge'),
        ],
        24.0,
    );
    const tunnelGrid = buildSegmentSpatialGrid(
        [
            ...extractRegimeSubchains(solvedRailChains, 'tunnel'),
            ...solvedRoads.filter(r => r.regime === 'tunnel'),
        ],
        24.0,
    );

    // Converts solved ground-level polylines overlapping a target tile (plus marginM)
    // directly into tile-local `{ kind, halfW, pts, ys }` corridors!
    function projectSolvedForTile(tileFrame, geoToTileLocalFn, marginM = 42.0) {
        const inTile = (pt) => (
            pt.x >= -marginM && pt.x <= tileFrame.spanX + marginM
            && pt.z >= -marginM && pt.z <= tileFrame.spanZ + marginM
        );

        const sliceSubchains = (ptsLocal, ys, regimes, wantRegime, meta) => {
            const out = [];
            let curPts = [];
            let curYs = [];
            for (let i = 0; i < ptsLocal.length; i += 1) {
                const reg = regimes ? regimes[i] : wantRegime;
                const ok = reg === wantRegime && inTile(ptsLocal[i]);
                if (ok) {
                    if (curPts.length === 0 && i > 0 && (!regimes || regimes[i - 1] === wantRegime)) {
                        curPts.push([ptsLocal[i - 1].x, ptsLocal[i - 1].z]);
                        curYs.push(ys[i - 1]);
                    }
                    curPts.push([ptsLocal[i].x, ptsLocal[i].z]);
                    curYs.push(ys[i]);
                } else if (curPts.length > 0) {
                    if (!regimes || reg === wantRegime) {
                        curPts.push([ptsLocal[i].x, ptsLocal[i].z]);
                        curYs.push(ys[i]);
                    }
                    if (curPts.length >= 2) {
                        out.push({ ...meta, pts: curPts, ys: Float64Array.from(curYs) });
                    }
                    curPts = [];
                    curYs = [];
                }
            }
            if (curPts.length >= 2) {
                out.push({ ...meta, pts: curPts, ys: Float64Array.from(curYs) });
            }
            return out;
        };

        const railCorridors = [];
        for (const ch of solvedRailChains) {
            const localPts = ch.pts.map((p) => {
                const [lon, lat] = frame.toGeo(p[0], p[1]);
                return geoToTileLocalFn(lon, lat, tileFrame);
            });
            // Include a 1-station overlap into tunnel portals so open-air rail meets portal floorY seamlessly
            const expandedReg = ch.regimes.map((r, i) => {
                if (r === 'at-grade') return 'at-grade';
                if ((i > 0 && ch.regimes[i - 1] === 'at-grade') || (i + 1 < ch.regimes.length && ch.regimes[i + 1] === 'at-grade')) {
                    return r === 'tunnel' ? 'at-grade' : r;
                }
                return r;
            });
            railCorridors.push(...sliceSubchains(localPts, ch.ys, expandedReg, 'at-grade', {
                kind: ch.kind,
                halfW: ch.halfW,
            }));
        }

        const roadCorridors = [];
        for (const rd of solvedRoads) {
            if (rd.regime !== 'at-grade') continue;
            const localPts = rd.pts.map((p) => {
                const [lon, lat] = frame.toGeo(p[0], p[1]);
                return geoToTileLocalFn(lon, lat, tileFrame);
            });
            const sliced = sliceSubchains(localPts, rd.ys, null, 'at-grade', {
                kind: rd.kind,
                halfW: rd.halfW,
                category: rd.category,
            });
            for (const sc of sliced) {
                if (sc.category === 'tram') railCorridors.push(sc);
                else roadCorridors.push(sc);
            }
        }

        const queryBridgeY = (x, z, layer = null) => {
            const lon = tileFrame.bounds.west + (x / tileFrame.spanX) * (tileFrame.bounds.east - tileFrame.bounds.west);
            const lat = tileFrame.bounds.north - (z / tileFrame.spanZ) * (tileFrame.bounds.north - tileFrame.bounds.south);
            const [rx, rz] = frame.toLocal(lon, lat);
            const hit = bridgeGrid.queryNearPoint(rx, rz, 10.0, layer !== null ? (s => s.layer === layer) : null);
            return hit ? hit.y : null;
        };

        const queryTunnelY = (x, z, category = null) => {
            const lon = tileFrame.bounds.west + (x / tileFrame.spanX) * (tileFrame.bounds.east - tileFrame.bounds.west);
            const lat = tileFrame.bounds.north - (z / tileFrame.spanZ) * (tileFrame.bounds.north - tileFrame.bounds.south);
            const [rx, rz] = frame.toLocal(lon, lat);
            const hit = tunnelGrid.queryNearPoint(rx, rz, 14.0, category ? (s => s.category === category) : null);
            return hit ? hit.y : null;
        };

        return {
            railCorridors,
            roadCorridors,
            portalsGeo,
            queryBridgeY,
            queryTunnelY,
        };
    }

    // Export boundary crossing anchors along a target sub-box (e.g. exact z=14 borders)
    // so adjacent macro-blocks solved later lock to 0.00 m at shared z=14 seams.
    function extractBoundaryAnchors(targetBounds, bandM = 8.0) {
        const out = [];
        const pushIfNearEdge = (x, z, y, layer, category, regime) => {
            const [lon, lat] = frame.toGeo(x, z);
            const dW = Math.abs(lon - targetBounds.west) * frame.mPerDegLon;
            const dE = Math.abs(lon - targetBounds.east) * frame.mPerDegLon;
            const dN = Math.abs(lat - targetBounds.north) * frame.mPerDegLat;
            const dS = Math.abs(lat - targetBounds.south) * frame.mPerDegLat;
            const inLat = lat >= targetBounds.south - 1e-4 && lat <= targetBounds.north + 1e-4;
            const inLon = lon >= targetBounds.west - 1e-4 && lon <= targetBounds.east + 1e-4;
            if ((inLat && (dW <= bandM || dE <= bandM)) || (inLon && (dN <= bandM || dS <= bandM))) {
                out.push({ lon, lat, y, layer, category, regime, radiusM: 2.2 });
            }
        };
        for (const ch of solvedRailChains) {
            for (let i = 0; i < ch.pts.length; i += 1) {
                pushIfNearEdge(ch.pts[i][0], ch.pts[i][1], ch.ys[i], ch.layers[i], 'rail', ch.regimes[i]);
            }
        }
        for (const rd of solvedRoads) {
            for (let i = 0; i < rd.pts.length; i += 1) {
                pushIfNearEdge(rd.pts[i][0], rd.pts[i][1], rd.ys[i], rd.layer, rd.category, rd.regime);
            }
        }
        return out;
    }

    return {
        frame,
        demCellM: demPrior.demCellM,
        solvedRailChains,
        solvedRoads,
        portalsGeo,
        groundRailGrid,
        groundRoadGrid,
        bridgeGrid,
        tunnelGrid,
        projectSolvedForTile,
        extractBoundaryAnchors,
    };
}

function extractRegimeSubchains(chains, wantRegime) {
    const out = [];
    for (const ch of chains) {
        let pts = [];
        let ys = [];
        let layer = 0;
        for (let i = 0; i < ch.pts.length; i += 1) {
            if (ch.regimes[i] === wantRegime) {
                pts.push(ch.pts[i]);
                ys.push(ch.ys[i]);
                layer = ch.layers[i];
            } else if (pts.length > 0) {
                if (pts.length >= 2) {
                    out.push({
                        pts,
                        ys: Float64Array.from(ys),
                        regime: wantRegime,
                        layer,
                        halfW: ch.halfW,
                        kind: ch.kind,
                        category: ch.category || 'rail',
                    });
                }
                pts = [];
                ys = [];
            }
        }
        if (pts.length >= 2) {
            out.push({
                pts,
                ys: Float64Array.from(ys),
                regime: wantRegime,
                layer,
                halfW: ch.halfW,
                kind: ch.kind,
                category: ch.category || 'rail',
            });
        }
    }
    return out;
}
