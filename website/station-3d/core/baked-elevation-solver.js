// Regional elevation solver for baked Station3D worlds.
// Pure JS (no DOM, Three.js or file access), city-agnostic.
//
// Plan positions are firm; only heights are unknown. Every vertex of every road,
// tram, railway and footbridge is one unknown height, and vertices the map shares
// between ways are one unknown, so junctions, abutments and portals join exactly.
//
// The heights minimise one convex cost:
//   - closeness to the ground model, trusted less on steep ground and coarse grids;
//     cutting is cheap near a portal, filling is cheap near an abutment;
//   - vertical curvature, so profiles have long sags and crests;
// under intervals that bend only when they contradict each other:
//   - steepest grade per kind of way;
//   - headroom plus structure depth wherever one way passes over another;
//   - earth cover over bores, and quays above the sea;
//   - ways that overlap at the same level share that level.
//
// Everything else (tile corridors, decks, bores) only reads the solved heights, so
// no later stage can disagree with another one.

import { sampleElevationGrid } from './baked-ground-partition.js';
import { classifyWayRegime, drawnHalfWidthM } from './baked-way-regime.js';
import { createLdlSolver } from './sparse-ldl.js';

const DEG_TO_RAD = Math.PI / 180;
const EARTH_R_M = 6378137.0;
const STEP_M = 6.0;
const CELL_M = 24.0;
// The solve stops once no height moves more than this in one step.
const SETTLED_M = 0.0008;
const MAX_NEWTON_STEPS = 60;
const GROUND_REWEIGHTS = 10;
// Solved heights are formation tops, level with the kerbs: a road's wearing surface lies this far below.
export const ROAD_SURFACE_BELOW_FORMATION_M = 0.12;

export const SOLVER_LIMITS = Object.freeze({
    heavyRailMaxGrade: 0.025,
    tramMaxGrade: 0.06,
    bridgeRoadMaxGrade: 0.075,
    approachRoadMaxGrade: 0.08,
    majorRoadMaxGrade: 0.10,
    hillsideRoadMaxGrade: 0.18,
    pedMaxGrade: 0.12,
    stepsMaxGrade: 0.60,
    // Free height above the lower way.
    headroomM: Object.freeze({ rail: 6.0, tram: 5.1, road: 4.7, ped: 3.1 }),
    // Deck and girder below the upper way's surface.
    structureM: Object.freeze({ rail: 0.85, tram: 0.68, road: 0.75, ped: 0.42 }),
    // Inside height of a bore, and the least cover between its crown and the surface.
    boreHeightM: Object.freeze({ rail: 5.6, tram: 5.6, road: 4.9, ped: 3.0 }),
    boreCoverM: 0.9,
});

// How far two overlapping ways are held apart on either side of their crossing.
const OVERLAP_WALK_M = 120;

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
const PED_HIGHWAYS = new Set(['footway', 'path', 'cycleway', 'steps']);

function finiteOrNull(v) {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
}

function clamp(v, lo, hi) {
    return Math.max(lo, Math.min(hi, v));
}

export function createRegionalMetricFrame(bounds) {
    const midLat = (bounds.north + bounds.south) * 0.5;
    const mPerDegLon = EARTH_R_M * DEG_TO_RAD * Math.max(0.1, Math.cos(midLat * DEG_TO_RAD));
    const mPerDegLat = EARTH_R_M * DEG_TO_RAD;
    return {
        bounds,
        spanX: (bounds.east - bounds.west) * mPerDegLon,
        spanZ: (bounds.north - bounds.south) * mPerDegLat,
        mPerDegLon,
        mPerDegLat,
        toLocal: (lon, lat) => [(lon - bounds.west) * mPerDegLon, (bounds.north - lat) * mPerDegLat],
        toGeo: (x, z) => [bounds.west + x / mPerDegLon, bounds.north - z / mPerDegLat],
    };
}

function wayLines(feature) {
    const g = feature?.properties?.centerline_geometry || feature?.geometry;
    if (g?.type === 'LineString') return g.coordinates?.length >= 2 ? [g.coordinates] : [];
    if (g?.type === 'MultiLineString') return (g.coordinates || []).filter(c => c?.length >= 2);
    return [];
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

// ─── Ground prior ─────────────────────────────────────────────────────────────

function createGroundPrior(elevationGrid, frame, water) {
    const b = elevationGrid?.bounds || frame.bounds;
    const cellM = Math.max(1, 0.5 * (
        ((b.east - b.west) * frame.mPerDegLon) / Math.max(1, (elevationGrid?.width || 2) - 1)
        + ((b.north - b.south) * frame.mPerDegLat) / Math.max(1, (elevationGrid?.height || 2) - 1)
    ));
    // Detail of the survey behind the grid: a 20 m model resampled to 5 m is still a 20 m model.
    const detailM = Math.max(cellM, finiteOrNull(elevationGrid?.sourceResolutionM) ?? cellM);
    const heights = elevationGrid?.heights || [];
    let lowest = Infinity;
    let hasVoid = false;
    for (let i = 0; i < heights.length; i += Math.max(1, Math.floor(heights.length / 4096))) {
        if (Number.isFinite(heights[i])) lowest = Math.min(lowest, heights[i]);
        else hasVoid = true;
    }
    let hasSea = hasVoid && lowest <= 3.0;
    for (const f of water || []) {
        const ring = f?.geometry?.type === 'Polygon' ? f.geometry.coordinates?.[0]
            : (f?.geometry?.type === 'MultiPolygon' ? f.geometry.coordinates?.[0]?.[0] : null);
        if (hasSea || !ring?.length) continue;
        const h = sampleElevationGrid(elevationGrid, ring[0][0], ring[0][1]);
        if (h === null || h <= 1.2) hasSea = true;
    }
    const fallback = hasSea ? 1.8 : (Number.isFinite(lowest) ? lowest : 0);

    const heightAt = (x, z) => {
        const [lon, lat] = frame.toGeo(x, z);
        if (lon < b.west || lon > b.east || lat < b.south || lat > b.north) return null;
        const h = sampleElevationGrid(elevationGrid, lon, lat);
        return Number.isFinite(h) ? h : null;
    };
    const probe = Math.max(5, detailM * 0.6);
    return {
        hasSea,
        fallback,
        detailM,
        // sigma: how far the true surface may lie from the model here.
        sample(x, z) {
            const h = heightAt(x, z);
            if (h === null) return { y: fallback, sigma: 40, known: false };
            const gx = ((heightAt(x + probe, z) ?? h) - (heightAt(x - probe, z) ?? h)) / (2 * probe);
            const gz = ((heightAt(x, z + probe) ?? h) - (heightAt(x, z - probe) ?? h)) / (2 * probe);
            const slope = Math.hypot(gx, gz);
            return { y: h, sigma: 0.3 + slope * Math.min(8, 0.6 + detailM * 0.35), known: true };
        },
    };
}

// ─── Graph of ways ────────────────────────────────────────────────────────────

const vertexKey = (c) => `${Math.round(c[0] * 1e6)},${Math.round(c[1] * 1e6)}`;

function collectWays(features, frame) {
    const ways = [];
    const seen = new Set();
    const pedAtGrade = [];
    for (const f of features || []) {
        const props = f?.properties || {};
        const railType = String(props.railway_type || props.railway || '').toLowerCase();
        const hwType = String(props.highway_type || props.highway || '').toLowerCase();
        const { regime, layer } = classifyWayRegime(props);
        let category = null;
        if (railType === 'rail' || railType === 'light_rail') category = 'rail';
        else if (railType === 'tram') category = 'tram';
        else if (!railType && DRIVABLE_HIGHWAYS.has(hwType)) category = 'road';
        else if (!railType && PED_HIGHWAYS.has(hwType) && regime !== 'tunnel') category = 'ped';
        if (!category) continue;
        const id = props.osm_id != null ? `${props.osm_id}:${railType || hwType}` : `anon${ways.length + pedAtGrade.length}`;
        if (seen.has(id)) continue;
        seen.add(id);
        const maxHeight = finiteOrNull(String(props.tags?.maxheight ?? '').replace(',', '.'));
        wayLines(f).forEach((coords, part) => {
            const way = {
                key: `${id}#${part}`,
                category,
                kind: railType || hwType,
                hwType,
                regime,
                layer,
                halfW: category === 'rail' ? 2.5 : (category === 'tram' ? 1.85 : (drawnHalfWidthM(f) ?? roadHalfWidthM(props, hwType))),
                major: MAJOR_HIGHWAYS.has(hwType),
                headroomM: maxHeight >= 1.8 && maxHeight <= 6 ? maxHeight + 0.2 : null,
                coords,
            };
            if (category === 'ped' && regime === 'at-grade') pedAtGrade.push(way);
            else ways.push(way);
        });
    }
    for (const w of ways) w.map = w.coords.map(c => frame.toLocal(c[0], c[1]));
    for (const w of pedAtGrade) w.map = w.coords.map(c => frame.toLocal(c[0], c[1]));

    // Paths at grade follow the ground on their own, EXCEPT those leading onto a
    // footbridge or passing beneath a bridge/overpass (which need a headroom-cleared
    // underpass profile so DTM/LiDAR bridge-deck artifacts cannot dam the opening).
    const ends = new Set();
    for (const w of ways) {
        if (w.category !== 'ped') continue;
        ends.add(vertexKey(w.coords[0]));
        ends.add(vertexKey(w.coords[w.coords.length - 1]));
    }
    const bridges = ways.filter(w => w.regime === 'bridge' && w.map.length >= 2).map((w) => {
        let minX = Infinity; let maxX = -Infinity; let minZ = Infinity; let maxZ = -Infinity;
        for (const [x, z] of w.map) {
            if (x < minX) minX = x;
            if (x > maxX) maxX = x;
            if (z < minZ) minZ = z;
            if (z > maxZ) maxZ = z;
        }
        const pad = w.halfW + 2.0;
        return { w, minX: minX - pad, maxX: maxX + pad, minZ: minZ - pad, maxZ: maxZ + pad };
    });
    const segsCrossOrNear = (ax, az, bx, bz, cx, cz, dx, dz, maxDist) => {
        const abx = bx - ax; const abz = bz - az;
        const cdx = dx - cx; const cdz = dz - cz;
        const den = abx * cdz - abz * cdx;
        if (Math.abs(den) > 1e-8) {
            const t = ((cx - ax) * cdz - (cz - az) * cdx) / den;
            const u = ((cx - ax) * abz - (cz - az) * abx) / den;
            if (t >= 0 && t <= 1 && u >= 0 && u <= 1) return true;
        }
        const maxD2 = maxDist * maxDist;
        const ptSegD2 = (px, pz, sx, sz, vx, vz) => {
            const l2 = vx * vx + vz * vz;
            const f = l2 > 1e-9 ? clamp(((px - sx) * vx + (pz - sz) * vz) / l2, 0, 1) : 0;
            const ex = px - sx - vx * f;
            const ez = pz - sz - vz * f;
            return ex * ex + ez * ez;
        };
        return ptSegD2(ax, az, cx, cz, cdx, cdz) <= maxD2
            || ptSegD2(bx, bz, cx, cz, cdx, cdz) <= maxD2
            || ptSegD2(cx, cz, ax, az, abx, abz) <= maxD2
            || ptSegD2(dx, dz, ax, az, abx, abz) <= maxD2;
    };
    if (bridges.length > 0) {
        for (const w of pedAtGrade) {
            if (w.taken || w.map.length < 2) continue;
            let pMinX = Infinity; let pMaxX = -Infinity; let pMinZ = Infinity; let pMaxZ = -Infinity;
            for (const [x, z] of w.map) {
                if (x < pMinX) pMinX = x;
                if (x > pMaxX) pMaxX = x;
                if (z < pMinZ) pMinZ = z;
                if (z > pMaxZ) pMaxZ = z;
            }
            let underBridge = false;
            for (let bi = 0; bi < bridges.length && !underBridge; bi += 1) {
                const b = bridges[bi];
                if (pMaxX < b.minX - w.halfW || pMinX > b.maxX + w.halfW
                    || pMaxZ < b.minZ - w.halfW || pMinZ > b.maxZ + w.halfW) continue;
                const reach = b.w.halfW + w.halfW + 1.5;
                for (let i = 1; i < w.map.length && !underBridge; i += 1) {
                    const [ax, az] = w.map[i - 1];
                    const [bx, bz] = w.map[i];
                    for (let j = 1; j < b.w.map.length; j += 1) {
                        const [cx, cz] = b.w.map[j - 1];
                        const [dx, dz] = b.w.map[j];
                        if (segsCrossOrNear(ax, az, bx, bz, cx, cz, dx, dz, reach)) {
                            underBridge = true;
                            break;
                        }
                    }
                }
            }
            if (underBridge) {
                w.taken = true;
                ways.push(w);
                for (const c of w.coords) ends.add(vertexKey(c));
            }
        }
    }
    for (let hop = 0; hop < 2; hop += 1) {
        const next = [];
        for (const w of pedAtGrade) {
            if (w.taken || !w.coords.some(c => ends.has(vertexKey(c)))) continue;
            w.taken = true;
            ways.push(w);
            for (const c of w.coords) next.push(vertexKey(c));
        }
        for (const k of next) ends.add(k);
    }
    // Identical order in every block, whatever order the features came in.
    ways.sort((a, b) => (a.key < b.key ? -1 : (a.key > b.key ? 1 : 0)));
    return ways;
}

// Many short ways tagged as tunnels are lanes under a viaduct or through a building.
// A road is only bored where a hill or another street really lies on top of it.
function openShallowTunnels(ways, prior) {
    const bores = ways.filter(w => w.regime === 'tunnel' && w.category === 'road');
    const chainOf = new Map(bores.map(w => [w, [w]]));
    const byEnd = new Map();
    for (const w of bores) {
        for (const c of [w.coords[0], w.coords[w.coords.length - 1]]) {
            const k = vertexKey(c);
            const other = byEnd.get(k);
            if (!other) { byEnd.set(k, w); continue; }
            const a = chainOf.get(w);
            const b = chainOf.get(other);
            if (a === b) continue;
            b.push(...a);
            for (const x of a) chainOf.set(x, b);
        }
    }
    const length = w => w.map.reduce((sum, p, i) => (i ? sum + Math.hypot(p[0] - w.map[i - 1][0], p[1] - w.map[i - 1][1]) : 0), 0);
    const crosses = (a, b) => a.map.some((p, i) => i > 0 && b.map.some((q, j) => {
        if (!j) return false;
        const o = a.map[i - 1];
        const r = b.map[j - 1];
        const den = (p[0] - o[0]) * (q[1] - r[1]) - (p[1] - o[1]) * (q[0] - r[0]);
        if (Math.abs(den) < 1e-9) return false;
        const t = ((r[0] - o[0]) * (q[1] - r[1]) - (r[1] - o[1]) * (q[0] - r[0])) / den;
        const u = ((r[0] - o[0]) * (p[1] - o[1]) - (r[1] - o[1]) * (p[0] - o[0])) / den;
        return t > 0.02 && t < 0.98 && u >= 0 && u <= 1;
    }));
    const surface = ways.filter(w => w.regime === 'at-grade' && w.category !== 'ped');
    // Runs into the footprint of a way it does not join, such as a railway beside it.
    const intrudes = (w, o) => {
        const joined = new Set([o.coords[0], o.coords[o.coords.length - 1], ...o.coords].map(vertexKey));
        if (w.coords.some(c => joined.has(vertexKey(c)))) return false;
        const reach = w.halfW + o.halfW - 0.5;
        const near = (p, line) => line.some((q, i) => {
            if (!i) return false;
            const a = line[i - 1];
            const dx = q[0] - a[0];
            const dz = q[1] - a[1];
            const t = clamp(((p[0] - a[0]) * dx + (p[1] - a[1]) * dz) / (dx * dx + dz * dz || 1), 0, 1);
            return Math.hypot(p[0] - a[0] - dx * t, p[1] - a[1] - dz * t) < reach;
        });
        return w.map.some(p => near(p, o.map));
    };
    const opened = new Set();
    for (const chain of new Set(chainOf.values())) {
        if (chain.reduce((sum, w) => sum + length(w), 0) > 90) continue;
        if (chain.some(w => surface.some(o => crosses(w, o) || (o.category === 'rail' && intrudes(w, o))))) continue;
        // Cover: how far the ground rises above the lower of the two mouths.
        const cover = Math.max(...chain.map((w) => {
            const [a, b] = [w.map[0], w.map[w.map.length - 1]].map(p => prior.sample(p[0], p[1]).y);
            return Math.max(...w.map.map(p => prior.sample(p[0], p[1]).y), prior.sample((w.map[0][0] + w.map[w.map.length - 1][0]) / 2, (w.map[0][1] + w.map[w.map.length - 1][1]) / 2).y) - Math.max(a, b);
        }));
        if (cover > 3.0) continue;
        for (const w of chain) {
            w.regime = 'at-grade';
            w.layer = 0;
            opened.add(w.key.split(':')[0]);
        }
    }
    return opened;
}

function buildGraph(ways, prior) {
    const uses = new Map();
    for (const w of ways) {
        for (const c of w.coords) uses.set(vertexKey(c), (uses.get(vertexKey(c)) || 0) + 1);
    }
    const nodes = [];
    const shared = new Map();
    const addNode = (x, z) => {
        const g = prior.sample(x, z);
        nodes.push({
            x, z, ground: g.y, sigma: g.sigma, known: g.known,
            grade: false, bridge: false, tunnel: false, ped: true, edges: [],
        });
        return nodes.length - 1;
    };
    for (const w of ways) {
        w.nodes = [];
        w.pts = [];
        const last = w.map.length - 1;
        let from = null;
        for (let i = 0; i <= last; i += 1) {
            const [x, z] = w.map[i];
            const key = vertexKey(w.coords[i]);
            const junction = i === 0 || i === last || uses.get(key) > 1;
            // Crowded shape vertices carry no height information of their own.
            if (!junction && Math.hypot(x - from[0], z - from[1]) < 1.5) continue;
            if (from) {
                const len = Math.hypot(x - from[0], z - from[1]);
                const steps = Math.max(1, Math.ceil(len / STEP_M));
                for (let s = 1; s < steps; s += 1) {
                    const t = s / steps;
                    const px = from[0] + (x - from[0]) * t;
                    const pz = from[1] + (z - from[1]) * t;
                    w.nodes.push(addNode(px, pz));
                    w.pts.push([px, pz]);
                }
            }
            let id = shared.get(key);
            if (id === undefined) shared.set(key, id = addNode(x, z));
            if (w.nodes[w.nodes.length - 1] !== id) {
                w.nodes.push(id);
                w.pts.push([x, z]);
            }
            from = [x, z];
        }
        w.dists = new Float64Array(w.pts.length);
        for (let i = 0; i < w.nodes.length; i += 1) {
            const nd = nodes[w.nodes[i]];
            if (w.regime === 'bridge') nd.bridge = true;
            else if (w.regime === 'tunnel') nd.tunnel = true;
            else nd.grade = true;
            if (w.category !== 'ped') nd.ped = false;
            if (i === 0) continue;
            const d = Math.max(0.05, Math.hypot(w.pts[i][0] - w.pts[i - 1][0], w.pts[i][1] - w.pts[i - 1][1]));
            w.dists[i] = w.dists[i - 1] + d;
            nodes[w.nodes[i - 1]].edges.push({ to: w.nodes[i], d, way: w });
            nd.edges.push({ to: w.nodes[i - 1], d, way: w });
        }
    }
    return nodes;
}

// Distance along the network from the nearest seed, through edges `pass` allows.
function networkDistance(nodes, seeds, limitM, pass) {
    const dist = new Float64Array(nodes.length).fill(Infinity);
    let front = [];
    for (const s of seeds) { dist[s] = 0; front.push(s); }
    while (front.length) {
        const next = [];
        for (const u of front) {
            for (const e of nodes[u].edges) {
                const d = dist[u] + e.d;
                if (d >= limitM || d >= dist[e.to] || !pass(e.way)) continue;
                dist[e.to] = d;
                next.push(e.to);
            }
        }
        front = next;
    }
    return dist;
}

function buildSegmentGrid(ways, padM = 10) {
    const cells = new Map();
    const segs = [];
    for (const w of ways) {
        for (let i = 0; i + 1 < w.pts.length; i += 1) {
            const [ax, az] = w.pts[i];
            const [bx, bz] = w.pts[i + 1];
            const dx = bx - ax;
            const dz = bz - az;
            const len = Math.hypot(dx, dz);
            if (len < 1e-3) continue;
            const seg = { way: w, i, ax, az, bx, bz, dx, dz, len, id: segs.length };
            segs.push(seg);
            const c0 = Math.floor((Math.min(ax, bx) - padM) / CELL_M);
            const c1 = Math.floor((Math.max(ax, bx) + padM) / CELL_M);
            const r0 = Math.floor((Math.min(az, bz) - padM) / CELL_M);
            const r1 = Math.floor((Math.max(az, bz) + padM) / CELL_M);
            for (let r = r0; r <= r1; r += 1) {
                for (let c = c0; c <= c1; c += 1) {
                    const k = c * 65536 + r;
                    const list = cells.get(k);
                    if (list) list.push(seg);
                    else cells.set(k, [seg]);
                }
            }
        }
    }
    const EMPTY = [];
    return {
        segs,
        near: (x, z) => cells.get(Math.floor(x / CELL_M) * 65536 + Math.floor(z / CELL_M)) || EMPTY,
        // Nearest segment within maxDistM (<= padM) that passes the filter.
        nearest(x, z, maxDistM, filter = null) {
            let best = null;
            let bestD = maxDistM;
            for (const s of this.near(x, z)) {
                if (filter && !filter(s.way)) continue;
                const t = clamp(((x - s.ax) * s.dx + (z - s.az) * s.dz) / (s.len * s.len), 0, 1);
                const d = Math.hypot(x - s.ax - s.dx * t, z - s.az - s.dz * t);
                if (d <= bestD) { bestD = d; best = { seg: s, t, dist: d }; }
            }
            return best;
        },
    };
}

// ─── Cost terms ───────────────────────────────────────────────────────────────

function maxGradeOf(way, nearStructure) {
    const L = SOLVER_LIMITS;
    if (way.category === 'rail') return L.heavyRailMaxGrade;
    if (way.category === 'tram') return L.tramMaxGrade;
    if (way.category === 'ped') return way.hwType === 'steps' ? L.stepsMaxGrade : L.pedMaxGrade;
    if (way.regime !== 'at-grade') return L.bridgeRoadMaxGrade;
    const g = way.major ? L.majorRoadMaxGrade : L.hillsideRoadMaxGrade;
    return nearStructure ? Math.min(g, L.approachRoadMaxGrade) : g;
}

// Curvature (1/m) at which bending costs as much as one sigma of ground error.
function curvatureScale(way) {
    if (way.category === 'rail') return 1 / 3000;
    if (way.category === 'tram') return 1 / 800;
    if (way.regime !== 'at-grade') return way.category === 'ped' ? 1 / 200 : 1 / 1200;
    if (way.category === 'ped') return 1 / 60;
    return way.major ? 1 / 500 : 1 / 160;
}

function headroomOver(lower, upper) {
    const L = SOLVER_LIMITS;
    if (lower.regime === 'tunnel') {
        return L.boreHeightM[lower.category] + L.boreCoverM
            + (upper.regime === 'tunnel' ? 0.6 : 0);
    }
    const free = lower.category === 'road' && lower.headroomM ? Math.min(lower.headroomM, L.headroomM.road) : L.headroomM[lower.category];
    return free + L.structureM[upper.category];
}

const levelOf = (w) => (w.regime === 'tunnel' ? w.layer : (w.regime === 'bridge' ? w.layer : 0));

// Finds plan crossings between ways that do not meet there, and reports each once.
function findCrossings(grid) {
    const out = [];
    const seen = new Set();
    for (const s of grid.segs) {
        for (const q of [[s.ax, s.az], [s.bx, s.bz]]) {
            for (const o of grid.near(q[0], q[1])) {
                if (o.id <= s.id) continue;
                const key = s.id * 1e6 + o.id;
                if (seen.has(key)) continue;
                seen.add(key);
                const den = s.dx * o.dz - s.dz * o.dx;
                if (Math.abs(den) < 1e-6 * s.len * o.len) continue;
                const t = ((o.ax - s.ax) * o.dz - (o.az - s.az) * o.dx) / den;
                const u = ((o.ax - s.ax) * s.dz - (o.az - s.az) * s.dx) / den;
                if (t < 0 || t > 1 || u < 0 || u > 1) continue;
                if (s.way.nodes[s.i] === o.way.nodes[o.i] || s.way.nodes[s.i + 1] === o.way.nodes[o.i + 1]
                    || s.way.nodes[s.i] === o.way.nodes[o.i + 1] || s.way.nodes[s.i + 1] === o.way.nodes[o.i]) continue;
                out.push({ a: s, b: o, t, u, sin: Math.abs(den) / (s.len * o.len) });
            }
        }
    }
    return out;
}

// Plan position at chainage `s` of a way.
function pointAt(way, s) {
    const d = way.dists;
    let i = 1;
    while (i + 1 < d.length && d[i] < s) i += 1;
    const t = clamp((s - d[i - 1]) / Math.max(1e-6, d[i] - d[i - 1]), 0, 1);
    const a = way.pts[i - 1];
    const b = way.pts[i];
    return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
}

// Chainage and distance of the point of a way nearest to p.
function nearestOnWay(way, p) {
    let best = { s: 0, d: Infinity };
    for (let i = 1; i < way.pts.length; i += 1) {
        const a = way.pts[i - 1];
        const dx = way.pts[i][0] - a[0];
        const dz = way.pts[i][1] - a[1];
        const t = clamp(((p[0] - a[0]) * dx + (p[1] - a[1]) * dz) / Math.max(1e-9, dx * dx + dz * dz), 0, 1);
        const d = Math.hypot(p[0] - a[0] - dx * t, p[1] - a[1] - dz * t);
        if (d < best.d) best = { s: way.dists[i - 1] + (way.dists[i] - way.dists[i - 1]) * t, d };
    }
    return best;
}

// Weights [node, share, node, share] of the height at chainage `s` of a way.
function heightRowAt(way, s) {
    const d = way.dists;
    const c = clamp(s, 0, d[d.length - 1]);
    let lo = 0;
    let hi = d.length - 1;
    while (lo + 1 < hi) {
        const mid = (lo + hi) >> 1;
        if (d[mid] <= c) lo = mid;
        else hi = mid;
    }
    const t = clamp((c - d[lo]) / Math.max(1e-6, d[hi] - d[lo]), 0, 1);
    return [way.nodes[lo], 1 - t, way.nodes[hi], t];
}

// ─── Solve ────────────────────────────────────────────────────────────────────

// Minimises  sum of weighted squares + soft interval penalties  over node heights.
// The sum is convex and quadratic piece by piece, so Newton steps that count only the
// intervals violated at the moment, each with an exact line search, reach its minimum.
// `squares` rows are fixed; ground terms are re-weighted in the first steps.
function solveHeights(nodes, squares, intervals, groundWeight) {
    const n = nodes.length;
    const I = [];
    const J = [];
    const addPattern = (row) => {
        for (let a = 0; a < row.length; a += 2) {
            for (let b = 0; b < a; b += 2) { I.push(row[a]); J.push(row[b]); }
        }
    };
    for (const s of squares) addPattern(s.row);
    for (const c of intervals) addPattern(c.row);
    const ldl = createLdlSolver(n, I, J);

    const z = Float64Array.from(nodes, nd => nd.ground);
    const m = intervals.length;
    const weight = new Float64Array(n);
    const diag = new Float64Array(n);
    const off = new Float64Array(I.length);
    const rhs = new Float64Array(n);
    const next = new Float64Array(n);
    const step = new Float64Array(n);
    const at = new Float64Array(m);
    const rate = new Float64Array(m);
    const dot = (row, x) => {
        let sum = 0;
        for (let k = 0; k < row.length; k += 2) sum += row[k + 1] * x[row[k]];
        return sum;
    };

    for (let it = 0; it < MAX_NEWTON_STEPS; it += 1) {
        if (it < GROUND_REWEIGHTS) for (let i = 0; i < n; i += 1) weight[i] = groundWeight(i, z[i]);
        off.fill(0);
        let e = 0;
        const addRow = (row, w) => {
            for (let a = 0; a < row.length; a += 2) {
                diag[row[a]] += w * row[a + 1] * row[a + 1];
                for (let b = 0; b < a; b += 2) { off[e] = w * row[a + 1] * row[b + 1]; e += 1; }
            }
        };
        for (let i = 0; i < n; i += 1) {
            diag[i] = weight[i];
            rhs[i] = weight[i] * nodes[i].ground;
        }
        for (const s of squares) {
            addRow(s.row, s.w);
            if (s.target) {
                for (let a = 0; a < s.row.length; a += 2) rhs[s.row[a]] += s.w * s.target * s.row[a + 1];
            }
        }
        for (let k = 0; k < m; k += 1) {
            const c = intervals[k];
            at[k] = dot(c.row, z);
            const bound = at[k] < c.lo ? c.lo : (at[k] > c.hi ? c.hi : null);
            addRow(c.row, bound === null ? 0 : c.w);
            if (bound === null) continue;
            for (let a = 0; a < c.row.length; a += 2) rhs[c.row[a]] += c.w * bound * c.row[a + 1];
        }
        ldl.factorize(diag, off);
        ldl.solve(rhs, next);

        // Slope of the objective along the step; it only grows, so its zero is the best length.
        let g0 = 0;
        let g1 = 0;
        for (let i = 0; i < n; i += 1) {
            step[i] = next[i] - z[i];
            g0 += weight[i] * (z[i] - nodes[i].ground) * step[i];
            g1 += weight[i] * step[i] * step[i];
        }
        for (const s of squares) {
            const r = dot(s.row, step);
            g0 += s.w * (dot(s.row, z) - (s.target || 0)) * r;
            g1 += s.w * r * r;
        }
        for (let k = 0; k < m; k += 1) rate[k] = dot(intervals[k].row, step);
        const slope = (t) => {
            let g = g0 + g1 * t;
            for (let k = 0; k < m; k += 1) {
                const c = intervals[k];
                const y = at[k] + rate[k] * t;
                if (y < c.lo) g += c.w * (y - c.lo) * rate[k];
                else if (y > c.hi) g += c.w * (y - c.hi) * rate[k];
            }
            return g;
        };
        let t = 1;
        if (slope(1) > 0) {
            let lo = 0;
            for (let k = 0; k < 18; k += 1) {
                const mid = (lo + t) * 0.5;
                if (slope(mid) > 0) t = mid;
                else lo = mid;
            }
        }
        let moved = 0;
        for (let i = 0; i < n; i += 1) {
            z[i] += step[i] * t;
            moved = Math.max(moved, Math.abs(step[i]));
        }
        if (it >= GROUND_REWEIGHTS && moved < SETTLED_M) break;
    }
    return z;
}

export function solveRegionalElevations({
    bounds,
    elevationGrid,
    roads = [],
    water = [],
    elevationPins = [],
}) {
    const frame = createRegionalMetricFrame(bounds);
    const prior = createGroundPrior(elevationGrid, frame, water);
    const ways = collectWays(roads, frame);
    const openedTunnels = openShallowTunnels(ways, prior);
    const nodes = buildGraph(ways, prior);
    const grid = buildSegmentGrid(ways, 12);

    const abutments = [];
    const portals = [];
    nodes.forEach((nd, i) => {
        if (nd.bridge && nd.grade) abutments.push(i);
        if (nd.tunnel && (nd.grade || nd.bridge)) portals.push(i);
    });
    const toAbutment = networkDistance(nodes, abutments, 160, w => w.regime === 'at-grade');
    const toPortal = networkDistance(nodes, portals, 120, w => w.regime === 'at-grade');
    const intoBore = networkDistance(nodes, portals, 120, w => w.regime === 'tunnel');

    const squares = [];
    const intervals = [];
    const interval = (row, lo, hi, w) => intervals.push({ row, lo, hi, w });

    // 1. Curvature along each way, and through joints where a way simply continues.
    const bend = (a, b, c, d1, d2, way) => {
        const s1 = Math.max(1.5, d1);
        const s2 = Math.max(1.5, d2);
        const k = 2 / (s1 + s2);
        const w = ((s1 + s2) * 0.5 / STEP_M) / (curvatureScale(way) ** 2);
        squares.push({ row: [a, k / s1, b, -k / s1 - k / s2, c, k / s2], w });
    };
    nodes.forEach((nd, b) => {
        for (let i = 0; i < nd.edges.length; i += 1) {
            for (let j = i + 1; j < nd.edges.length; j += 1) {
                const p = nd.edges[i];
                const q = nd.edges[j];
                if (p.to === q.to || p.way.category !== q.way.category) continue;
                const A = nodes[p.to];
                const C = nodes[q.to];
                const cos = -((A.x - nd.x) * (C.x - nd.x) + (A.z - nd.z) * (C.z - nd.z)) / (p.d * q.d);
                if (p.way !== q.way && cos < 0.82) continue;
                bend(p.to, b, q.to, p.d, q.d, curvatureScale(p.way) > curvatureScale(q.way) ? p.way : q.way);
            }
        }
    });

    // 2. Grades.
    for (const w of ways) {
        for (let i = 1; i < w.nodes.length; i += 1) {
            const a = w.nodes[i - 1];
            const b = w.nodes[i];
            const near = Math.min(toAbutment[a], toAbutment[b]) < 110;
            const d = w.dists[i] - w.dists[i - 1];
            const g = maxGradeOf(w, near) * d;
            const stiff = w.category === 'rail' ? 12000 : 6000;
            interval([a, -1, b, 1], -g, g, stiff / Math.max(0.25, d / STEP_M));
        }
    }

    // 3. Quays stay above the sea; bores stay under the ground once inside the hill.
    nodes.forEach((nd, i) => {
        if (prior.hasSea && !nd.tunnel) interval([i, 1], 1.0, Infinity, 400);
        if (nd.tunnel && !nd.grade && nd.known) {
            const way = nd.edges[0].way;
            const ramp = clamp((Math.min(120, intoBore[i]) - 6) / 34, 0, 1);
            if (ramp > 0) {
                const need = SOLVER_LIMITS.boreHeightM[way.category] + SOLVER_LIMITS.boreCoverM;
                interval([i, 1], -Infinity, nd.ground + nd.sigma * 0.5 + (1 - ramp) * 6 - need, 12 * ramp);
            }
        }
    });

    // 4. Ways that overlap in plan at the same level share it: a side road meets the
    //    main road flush, twin tracks and dual carriageways are level with each other.
    const separate = (a, b, na) => {
        // A ramp climbing to its bridge is not tied to the street beside it.
        const reach = Math.min(toAbutment[na.id], toPortal[na.id]);
        const other = Math.min(toAbutment[na.to0], toAbutment[na.to1], toPortal[na.to0], toPortal[na.to1]);
        return a !== b && Math.min(reach, other) < 110 && Math.abs(Math.min(reach, 160) - Math.min(other, 160)) > 14;
    };
    for (const w of ways) {
        for (let i = 0; i < w.nodes.length; i += 1) {
            const id = w.nodes[i];
            const [x, z] = w.pts[i];
            const p = w.pts[Math.max(0, i - 1)];
            const q = w.pts[Math.min(w.pts.length - 1, i + 1)];
            const tl = Math.hypot(q[0] - p[0], q[1] - p[1]) || 1;
            const best = new Map();
            for (const s of grid.near(x, z)) {
                const o = s.way;
                if (o === w || o.regime !== w.regime || o.layer !== w.layer) continue;
                const t = clamp(((x - s.ax) * s.dx + (z - s.az) * s.dz) / (s.len * s.len), 0, 1);
                const d = Math.hypot(x - s.ax - s.dx * t, z - s.az - s.dz * t);
                const inside = d < o.halfW + 0.4;
                const along = Math.abs((q[0] - p[0]) * s.dx + (q[1] - p[1]) * s.dz) / (tl * s.len) > 0.93;
                const gap = w.regime !== 'at-grade' ? 4.6 : (w.category === 'rail' && o.category === 'rail' ? 2.0 : 0.3);
                if (!inside && !(along && d < w.halfW + o.halfW + gap)) continue;
                const n0 = o.nodes[s.i];
                const n1 = o.nodes[s.i + 1];
                if (n0 === id || n1 === id || separate(w, o, { id, to0: n0, to1: n1 })) continue;
                const prev = best.get(o);
                if (!prev || d < prev.d) best.set(o, { d, inside, n0, n1, t });
            }
            for (const [o, h] of best) {
                const tight = w.regime === 'bridge' || (w.category === 'rail' && o.category === 'rail');
                const sigma = tight ? 0.03 : (h.inside ? 0.08 : 0.35);
                squares.push({ row: [id, 1, h.n0, h.t - 1, h.n1, -h.t], w: 1 / (sigma * sigma) });
            }
        }
    }

    // 5. Headroom where ways cross at different levels. Two bores on the same layer
    //    are ordered by where a first solve puts them.
    const undecided = [];
    const underpassSeeds = new Set();
    const separateLevels = (up, sUp, low, sLow, sin) => {
        const need = headroomOver(low, up);
        const markUnderpass = (row) => {
            if (up.regime === 'bridge' && low.regime === 'at-grade' && low.category === 'ped') {
                underpassSeeds.add(row[0]);
                underpassSeeds.add(row[2]);
            }
        };
        const apart = (atUp, atLow) => {
            const a = heightRowAt(up, atUp);
            const b = heightRowAt(low, atLow);
            markUnderpass(b);
            interval([...a, b[0], -b[1], b[2], -b[3]], need, Infinity, low.category === 'rail' ? 3000 : 1500);
        };
        const s = Math.max(0.35, sin);
        const alongUp = Math.min(18, (low.halfW + 1) / s);
        const alongLow = Math.min(18, (up.halfW + 0.8) / s);
        for (const [du, dl] of [[0, 0], [alongUp, 0], [-alongUp, 0], [0, alongLow], [0, -alongLow]]) apart(sUp + du, sLow + dl);
        // At a shallow angle one stays over the other for a long way; hold them apart
        // until their edges are clear of each other, unless they join up later.
        if (low.nodes.some(n => up.nodes.includes(n))) return;
        const width = low.halfW + up.halfW + 1;
        for (const dir of [-1, 1]) {
            for (let d = 6; d <= OVERLAP_WALK_M; d += 6) {
                const at = sLow + dir * d;
                if (at < 0 || at > low.dists[low.dists.length - 1]) break;
                const hit = nearestOnWay(up, pointAt(low, at));
                if (hit.d > width) break;
                apart(hit.s, at);
            }
        }
    };
    for (const c of findCrossings(grid)) {
        const A = c.a.way;
        const B = c.b.way;
        const sa = A.dists[c.a.i] + (A.dists[c.a.i + 1] - A.dists[c.a.i]) * c.t;
        const sb = B.dists[c.b.i] + (B.dists[c.b.i + 1] - B.dists[c.b.i]) * c.u;
        const la = levelOf(A);
        const lb = levelOf(B);
        if (la !== lb) {
            if (la > lb) separateLevels(A, sa, B, sb, c.sin);
            else separateLevels(B, sb, A, sa, c.sin);
        } else if (A.regime === 'tunnel' && B.regime === 'tunnel') {
            undecided.push({ A, sa, B, sb, sin: c.sin });
        } else {
            const a = heightRowAt(A, sa);
            const b = heightRowAt(B, sb);
            squares.push({ row: [...a, b[0], -b[1], b[2], -b[3]], w: 1 / 0.05 ** 2 });
        }
    }

    // 6. Surveyed / engineered civil structure elevation pins (bridge arch crowns,
    //    navigation clearances, multi-level flyover decks, fixed rail trusses).
    //    Solved jointly with grade limits and shared junction vertices so approach
    //    corridors grade smoothly into custom structures with zero step.
    if (Array.isArray(elevationPins) && elevationPins.length > 0) {
        const waysByOsmId = new Map();
        for (const w of ways) {
            const osmId = w.key.split(':')[0];
            const list = waysByOsmId.get(osmId);
            if (list) list.push(w);
            else waysByOsmId.set(osmId, [w]);
        }
        for (const pin of elevationPins) {
            if (!pin || !Number.isFinite(pin.lon) || !Number.isFinite(pin.lat) || !Number.isFinite(pin.y)) continue;
            const [px, pz] = frame.toLocal(pin.lon, pin.lat);
            if (px < -40 || px > frame.spanX + 40 || pz < -40 || pz > frame.spanZ + 40) continue;
            const candidates = pin.osmId
                ? (waysByOsmId.get(String(pin.osmId)) || [])
                : ways.filter(w => (!pin.regime || w.regime === pin.regime) && (pin.layer == null || w.layer === pin.layer));
            let bestWay = null;
            let bestHit = null;
            for (const w of candidates) {
                if (pin.layer != null && Number.isFinite(pin.layer) && w.layer !== pin.layer) continue;
                const hit = nearestOnWay(w, [px, pz]);
                if (hit.d <= Math.max(14, w.halfW * 2.5) && (!bestHit || hit.d < bestHit.d)) {
                    bestWay = w;
                    bestHit = hit;
                }
            }
            if (!bestWay || !bestHit) continue;
            // Convert wearing-surface height to solver formation-top height (elevated/tunnel
            // road decks sit 0.12 m below formation top, matching at-grade kerbs).
            const formationOffset = (pin.datum !== 'formation' && bestWay.category === 'road' && bestWay.regime !== 'at-grade')
                ? ROAD_SURFACE_BELOW_FORMATION_M
                : 0;
            const sigma = Number.isFinite(pin.sigmaM) ? clamp(pin.sigmaM, 0.03, 4.0) : 0.06;
            squares.push({
                row: heightRowAt(bestWay, bestHit.s),
                target: pin.y + formationOffset,
                w: 1 / (sigma * sigma),
            });
        }
    }

    // Pedestrian/cycle underpasses beneath bridges often sit under fake LiDAR/DTM
    // bridge-deck elevation spikes; soften downward cutting resistance on ped nodes
    // near crossings so the bridge stays at road grade while the underpass stays open.
    const toUnderpass = underpassSeeds.size
        ? networkDistance(nodes, underpassSeeds, 45, w => w.regime === 'at-grade' && w.category === 'ped')
        : null;

    // Ground closeness: linear beyond the slack, so one bad cell cannot pull a road.
    const groundWeight = (i, y) => {
        const nd = nodes[i];
        if (nd.tunnel && !nd.grade) return 1e-7;
        if (nd.bridge && !nd.grade) return 1e-6;
        if (!nd.known) return 1e-4;
        const r = y - nd.ground;
        let w = 1 / (nd.sigma * nd.sigma);
        const slack = 1.5 * nd.sigma;
        if (Math.abs(r) > slack) w *= slack / Math.abs(r);
        if (r > 0 && toAbutment[i] < 140) w *= 0.12 + 0.88 * (toAbutment[i] / 140) ** 2;
        if (r < 0 && toPortal[i] < 100) w *= 0.03 + 0.97 * (toPortal[i] / 100) ** 2;
        if (r < 0 && nd.ped && toUnderpass && toUnderpass[i] < 45) w *= 0.04 + 0.96 * (toUnderpass[i] / 45) ** 2;
        return w;
    };

    const repeated = (row) => {
        // A crossing beside a shared vertex can name one node twice; merge its shares.
        const sum = new Map();
        for (let k = 0; k < row.length; k += 2) sum.set(row[k], (sum.get(row[k]) || 0) + row[k + 1]);
        return [...sum].filter(([, c]) => Math.abs(c) > 1e-9).flat();
    };
    const tidy = (list) => {
        for (const c of list) c.row = repeated(c.row);
        return list.filter(c => c.row.length > 0);
    };
    let heights = nodes.length ? solveHeights(nodes, tidy(squares), tidy(intervals), groundWeight) : new Float64Array(0);
    if (undecided.length) {
        const at = (row) => row[1] * heights[row[0]] + row[3] * heights[row[2]];
        for (const u of undecided) {
            const aOver = at(heightRowAt(u.A, u.sa)) >= at(heightRowAt(u.B, u.sb));
            if (aOver) separateLevels(u.A, u.sa, u.B, u.sb, u.sin);
            else separateLevels(u.B, u.sb, u.A, u.sa, u.sin);
        }
        heights = solveHeights(nodes, tidy(squares), tidy(intervals), groundWeight);
    }
    for (const w of ways) w.ys = Float64Array.from(w.nodes, i => heights[i]);

    return createSolvedRegion({
        frame,
        prior,
        ways: ways.map(w => ({
            key: w.key,
            category: w.category,
            kind: w.kind,
            regime: w.regime,
            layer: w.layer,
            halfW: w.halfW,
            // What the way runs into at its ends: a deck, a bore, the open air, or nothing special.
            ends: [w.nodes[0], w.nodes[w.nodes.length - 1]].map((i) => {
                if (w.regime === 'tunnel') return nodes[i].grade || nodes[i].bridge ? 'mouth' : null;
                return nodes[i].bridge ? 'bridge' : (nodes[i].tunnel ? 'tunnel' : null);
            }),
            pts: w.pts,
            dists: w.dists,
            ys: w.ys,
        })),
        portals: portals.map(i => ({
            x: nodes[i].x, z: nodes[i].z, y: heights[i], category: nodes[i].edges.find(e => e.way.regime === 'tunnel').way.category,
        })),
        openedTunnels,
        stats: { nodes: nodes.length, intervals: intervals.length },
    });
}

function heightAlong(way, fraction) {
    const d = way.dists;
    const s = fraction * d[d.length - 1];
    let lo = 0;
    let hi = d.length - 1;
    while (lo + 1 < hi) {
        const mid = (lo + hi) >> 1;
        if (d[mid] <= s) lo = mid;
        else hi = mid;
    }
    const t = clamp((s - d[lo]) / Math.max(1e-6, d[hi] - d[lo]), 0, 1);
    return way.ys[lo] + (way.ys[hi] - way.ys[lo]) * t;
}

// ─── Reading the solution ─────────────────────────────────────────────────────

function createSolvedRegion({ frame, prior, ways, portals, openedTunnels, stats }) {
    const byKey = new Map(ways.map(w => [w.key, w]));
    let grids = null;
    const structureGrids = () => {
        if (!grids) {
            grids = {
                bridge: buildSegmentGrid(ways.filter(w => w.regime === 'bridge'), 14),
                tunnel: buildSegmentGrid(ways.filter(w => w.regime === 'tunnel'), 14),
            };
        }
        return grids;
    };
    const heightAt = (hit) => (hit ? hit.seg.way.ys[hit.seg.i] + (hit.seg.way.ys[hit.seg.i + 1] - hit.seg.way.ys[hit.seg.i]) * hit.t : null);

    // Tile-local view: at-grade corridors plus height queries for decks and bores.
    function projectSolvedForTile(tileFrame, geoToTileLocalFn, marginM = 60.0) {
        const toTile = (p) => {
            const [lon, lat] = frame.toGeo(p[0], p[1]);
            const q = geoToTileLocalFn(lon, lat, tileFrame);
            return [q.x, q.z];
        };
        const inTile = (p) => p[0] >= -marginM && p[0] <= tileFrame.spanX + marginM
            && p[1] >= -marginM && p[1] <= tileFrame.spanZ + marginM;
        const corridors = [];
        const bores = [];
        for (const w of ways) {
            if (w.regime === 'bridge') continue;
            const local = w.pts.map(toTile);
            let pts = [];
            let ys = [];
            let from = 0;
            const flush = (end) => {
                if (pts.length >= 2) {
                    (w.regime === 'tunnel' ? bores : corridors).push({
                        key: w.key, kind: w.kind, category: w.category, halfW: w.halfW, pts, ys: Float64Array.from(ys),
                        startsAt: from === 0 ? w.ends[0] : null,
                        endsAt: end === local.length ? w.ends[1] : null,
                    });
                }
                pts = [];
                ys = [];
            };
            for (let i = 0; i < local.length; i += 1) {
                const keep = inTile(local[i]) || (i > 0 && inTile(local[i - 1])) || (i + 1 < local.length && inTile(local[i + 1]));
                if (keep) { if (!pts.length) from = i; pts.push(local[i]); ys.push(w.ys[i]); } else flush(i);
            }
            flush(local.length);
        }
        const query = (regime, x, z, maxDistM, filter) => {
            const lon = tileFrame.bounds.west + (x / tileFrame.spanX) * (tileFrame.bounds.east - tileFrame.bounds.west);
            const lat = tileFrame.bounds.north - (z / tileFrame.spanZ) * (tileFrame.bounds.north - tileFrame.bounds.south);
            const [rx, rz] = frame.toLocal(lon, lat);
            return heightAt(structureGrids()[regime].nearest(rx, rz, maxDistM, filter));
        };
        return {
            corridors,
            bores,
            portals: portals.map((p) => {
                const [x, z] = toTile([p.x, p.z]);
                return { x, z, y: p.y, category: p.category };
            }),
            queryBridgeY: (x, z, layer, category = null) => query('bridge', x, z, 12, w => w.layer === layer && (!category || w.category === category)),
            queryTunnelY: (x, z, category) => query('tunnel', x, z, 13.5, w => (category === 'rail' ? w.category !== 'road' : w.category === category)),
        };
    }

    // The solved ways as plain data, for a consumer that draws a city of its own on these heights (a
    // map's streets, bridges and embankments): where each way runs, how high it is and how high the
    // ground model is beneath it. `box` ([west, south, east, north]) keeps the stretches inside it,
    // with one point beyond each end so that neighbouring boxes join; `minDepartureM` leaves out
    // ways that stay on the ground everywhere. Heights are metres in the ground model's datum, and `ys`
    // are formation tops: a road's wearing surface lies ROAD_SURFACE_BELOW_FORMATION_M below them.
    // `from` and `of` say which of the way's points a stretch is, so that stretches can be put together.
    function exportWays({ box = null, minDepartureM = 0 } = {}) {
        const out = [];
        const inside = ([lon, lat]) => !box || (lon >= box[0] && lon <= box[2] && lat >= box[1] && lat <= box[3]);
        for (const w of ways) {
            const ground = w.pts.map(p => prior.sample(p[0], p[1]).y);
            if (w.regime === 'at-grade' && !w.ys.some((y, i) => Math.abs(y - ground[i]) >= minDepartureM)) continue;
            const coords = w.pts.map(p => frame.toGeo(p[0], p[1]));
            const [id, part] = w.key.split('#');
            let from = -1;
            const flush = (end) => {
                if (from < 0) return;
                const a = Math.max(0, from - 1);
                const b = Math.min(coords.length, end + 1);
                if (b - a >= 2) {
                    out.push({
                        id, part: Number(part), from: a, of: coords.length,
                        category: w.category, kind: w.kind, regime: w.regime, layer: w.layer, halfW: w.halfW,
                        coords: coords.slice(a, b), ys: Array.from(w.ys.slice(a, b)), ground: ground.slice(a, b),
                    });
                }
                from = -1;
            };
            for (let i = 0; i < coords.length; i += 1) {
                if (inside(coords[i])) { if (from < 0) from = i; } else flush(i);
            }
            flush(coords.length);
        }
        return out;
    }

    // Heights averaged with neighbouring blocks. `weightOf(block, lon, lat)` fades each
    // block out towards its own padded edge, so tiles agree whatever was solved first.
    function blendWith(others, weightOf) {
        if (!others.length) return api;
        const blended = ways.map((w) => {
            const mates = others.map(o => ({ o, w: o.byKey.get(w.key) })).filter(m => m.w);
            if (!mates.length) return w;
            const total = w.dists[w.dists.length - 1];
            const ys = Float64Array.from(w.ys, (own, i) => {
                const [lon, lat] = frame.toGeo(w.pts[i][0], w.pts[i][1]);
                let weight = Math.max(1e-6, weightOf(api, lon, lat));
                let sum = weight * own;
                for (const m of mates) {
                    const k = weightOf(m.o, lon, lat);
                    if (!(k > 0)) continue;
                    // The other block may have split the way a little differently.
                    sum += k * heightAlong(m.w, w.dists[i] / total);
                    weight += k;
                }
                return sum / weight;
            });
            return { ...w, ys };
        });
        // Reconcile openedTunnels deterministically across overlapping blocks so tiles on
        // opposite sides of a z=14 border never disagree on whether a short tunnel is open.
        const mergedOpened = new Set(openedTunnels);
        for (const o of others) {
            for (const id of o.openedTunnels || []) mergedOpened.add(id);
        }
        const view = createSolvedRegion({ frame, prior, ways: blended, portals: [], openedTunnels: mergedOpened, stats });
        const lookup = buildSegmentGrid(blended.filter(w => w.regime === 'tunnel'), 2);
        view.setPortals(portals.map(p => ({ ...p, y: heightAt(lookup.nearest(p.x, p.z, 1, w => w.category === p.category)) ?? p.y })));
        return view;
    }

    const api = {
        frame,
        ways,
        byKey,
        stats,
        // Ids of ways tagged as tunnels that are open lanes or passages through a building.
        openedTunnels,
        hasSea: prior.hasSea,
        voidY: prior.fallback,
        projectSolvedForTile,
        exportWays,
        blendWith,
        fadeBox: null,
        setPortals(list) { portals = list; },
    };
    return api;
}
