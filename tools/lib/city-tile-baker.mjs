// Shared single-tile and landmark-model baker for Station3D baked cities (S3T1 / LMD1).
// Used both by the offline CLI baker and the on-demand tile server. 100% city-agnostic.

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { brotliCompressSync, constants as zlibConstants } from 'node:zlib';
import { createHash } from 'node:crypto';
import {
    decodeBakedCityTile,
    lonLatToTile,
    tileBoundsGeo,
} from '../../website/station-3d/core/baked-city-tile.js';
import {
    decodeBakedLandmarkModel,
    MODEL_LEVELS,
} from '../../website/station-3d/core/baked-landmark-model.js';
import {
    collectCivilElevationPins,
    conformCivilLandmarkModelBytes,
    filterStation3DCatalogModels,
    isAutoStandinCivilModel,
    isBespokeCivilModel,
    normalizeCivilContract,
} from '../../website/station-3d/core/baked-civil-structures.js';
import { compileBakedCityTile } from '../../website/station-3d/core/baked-city-builder.js';
import { ROAD_SURFACE_BELOW_FORMATION_M, solveRegionalElevations } from '../../website/station-3d/core/baked-elevation-solver.js';
import { classifyWayRegime } from '../../website/station-3d/core/baked-way-regime.js';
import { terrainGridApiUrl } from '../../website/station-3d/core/terrain-api-grid.js';

const BAKER_THIS_DIR = dirname(fileURLToPath(import.meta.url));
export const BAKER_VERSION = (() => {
    const hash = createHash('sha256');
    for (const rel of [
        './city-tile-baker.mjs',
        '../../website/station-3d/core/baked-city-builder.js',
        '../../website/station-3d/core/baked-city-tile.js',
        '../../website/station-3d/core/baked-tile-provenance.js',
        '../../website/station-3d/core/baked-traffic-network.js',
        '../../website/station-3d/core/baked-building-fabric.js',
        '../../website/station-3d/core/baked-ground-partition.js',
        '../../website/station-3d/core/baked-tunnel-engineering.js',
        '../../website/station-3d/core/baked-civil-formations.js',
        '../../website/station-3d/core/baked-grade-separations.js',
        '../../website/station-3d/core/baked-elevation-solver.js',
        '../../website/station-3d/core/baked-civil-structures.js',
        '../../website/station-3d/core/baked-way-regime.js',
        '../../website/station-3d/core/lane-topology-surface.js',
        '../../website/station-3d/core/sparse-ldl.js',
    ]) {
        const p = resolve(BAKER_THIS_DIR, rel);
        if (existsSync(p)) hash.update(readFileSync(p));
    }
    return hash.digest('hex').slice(0, 10);
})();

// A way is in a block's solved ways if it leaves the ground model somewhere by this much.
const SOLVED_WAYS_DEPARTURE_M = 0.15;

export function sha256(bytes) {
    return createHash('sha256').update(bytes).digest('hex');
}

export async function fetchJson(url, { optional = false, timeoutMs = 15000, retries = 3 } = {}) {
    for (let attempt = 0; attempt <= retries; attempt += 1) {
        try {
            const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
            if (res.status === 404 && optional) return null;
            if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
            return await res.json();
        } catch (error) {
            if (attempt < retries) {
                await new Promise(r => setTimeout(r, 400 * (attempt + 1)));
                continue;
            }
            if (optional) return null;
            throw error;
        }
    }
    return null;
}

export async function fetchBytes(url, { optional = false, timeoutMs = 15000, retries = 3 } = {}) {
    for (let attempt = 0; attempt <= retries; attempt += 1) {
        try {
            const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
            if (res.status === 404 && optional) return null;
            if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
            return new Uint8Array(await res.arrayBuffer());
        } catch (error) {
            if (attempt < retries) {
                await new Promise(r => setTimeout(r, 350 * (attempt + 1)));
                continue;
            }
            if (optional) return null;
            throw error;
        }
    }
    return null;
}

export function decodeTerrainResponse(payload) {
    if (!payload?.dataBase64 || !payload?.grid) return null;
    const raw = Buffer.from(payload.dataBase64, 'base64');
    const enc = payload.encoding || {};
    const type = String(enc.type || 'float32-le').toLowerCase();
    const count = payload.grid.width * payload.grid.height;
    const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
    const heights = new Float32Array(count);
    if (type === 'uint16-le' || type === 'uint16') {
        const scale = Number.isFinite(Number(enc.scaleM)) ? Number(enc.scaleM) : 0.1;
        const offset = Number.isFinite(Number(enc.offsetM)) ? Number(enc.offsetM) : 0;
        const nodata = Number.isFinite(Number(enc.noDataValue)) ? Number(enc.noDataValue) : 65535;
        for (let i = 0; i < count; i += 1) {
            const v = view.getUint16(i * 2, true);
            heights[i] = v === nodata ? Number.NaN : offset + v * scale;
        }
    } else if (type === 'int16-le' || type === 'int16') {
        const scale = Number.isFinite(Number(enc.scaleM)) ? Number(enc.scaleM) : 0.1;
        const offset = Number.isFinite(Number(enc.offsetM)) ? Number(enc.offsetM) : 0;
        const nodata = Number.isFinite(Number(enc.noDataValue)) ? Number(enc.noDataValue) : -32768;
        for (let i = 0; i < count; i += 1) {
            const v = view.getInt16(i * 2, true);
            heights[i] = v === nodata ? Number.NaN : offset + v * scale;
        }
    } else {
        for (let i = 0; i < count; i += 1) {
            heights[i] = view.getFloat32(i * 4, true);
        }
    }
    return {
        width: payload.grid.width,
        height: payload.grid.height,
        bounds: payload.grid.bounds,
        heights,
        sourceResolutionM: mainSourceResolutionM(payload.statistics?.sourceCellCounts),
    };
}

// Resolution of the survey most cells came from, read from its key ("...-20m").
function mainSourceResolutionM(counts) {
    const main = (counts || []).reduce((a, b) => (Number(b?.count) > Number(a?.count ?? 0) ? b : a), null);
    const m = /-(\d+(?:\.\d+)?)m$/.exec(String(main?.key || ''));
    return m ? Number(m[1]) : null;
}

export function parseTreeTile(body) {
    if (!body) return [];
    const trees = [];
    const heightMap = (cls) => {
        const m = String(cls || '').match(/(\d+)/);
        return m ? Math.max(4, Number(m[1]) + 2) : 8.5;
    };
    const crownMap = (cls) => {
        const m = String(cls || '').match(/(\d+)/);
        return m ? Math.max(1.5, Number(m[1]) * 0.5 + 1) : 3.0;
    };
    const species = Array.isArray(body.species) ? body.species : [];
    const hCls = Array.isArray(body.heightClasses) ? body.heightClasses : [];
    const cCls = Array.isArray(body.crownClasses) ? body.crownClasses : [];
    const isConifer = (s) => /pinus|picea|abies|cedrus|thuja|cupressus|taxus|larix|smreka|bor|jela|čemp/i.test(String(s || ''));
    for (const row of body.register || []) {
        if (!Array.isArray(row) || row.length < 2) continue;
        trees.push({
            lon: row[0],
            lat: row[1],
            conifer: isConifer(species[row[2]]),
            heightM: heightMap(hCls[row[3]]),
            crownRadiusM: crownMap(cCls[row[4]]),
        });
    }
    for (const row of body.osm || []) {
        if (!Array.isArray(row) || row.length < 2) continue;
        const h = Number(row[2]) || 8;
        trees.push({ lon: row[0], lat: row[1], conifer: false, heightM: h, crownRadiusM: h * 0.34 });
    }
    for (const row of body.forest || []) {
        if (!Array.isArray(row) || row.length < 2) continue;
        const h = Number(row[2]) || 12;
        trees.push({ lon: row[0], lat: row[1], conifer: row[3] === 1, heightM: h, crownRadiusM: h * 0.32 });
    }
    return trees;
}

function createSemaphore(maxConcurrent) {
    let active = 0;
    const queue = [];
    return {
        async run(fn) {
            if (active >= maxConcurrent) {
                await new Promise(res => queue.push(res));
            }
            active += 1;
            try {
                return await fn();
            } finally {
                active -= 1;
                const next = queue.shift();
                if (next) next();
            }
        },
    };
}

function atomicWrite(filePath, data) {
    mkdirSync(dirname(filePath), { recursive: true });
    const tmp = `${filePath}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
    writeFileSync(tmp, data);
    renameSync(tmp, filePath);
}

export function createCityTileBaker({
    apiBase,
    massingApiBase = null,
    massingRelease: initialMassingRelease = null,
    buildingsMode = 'auto',
    terrainSource = 'best-available',
    laneTopologyEndpoint = null,
    outDir,
    routesUrl = null,
    skipModels = false,
    maxConcurrency = 3,
    // The uncompressed copy is only for tools that read tiles from disk; it is several times the size.
    keepRaw = true,
    logger = console.error,
}) {
    const cleanApiBase = String(apiBase).replace(/\/+$/, '');
    const cleanMassingBase = String(massingApiBase || cleanApiBase).replace(/\/+$/, '');
    const cleanLaneTopologyEndpoint = typeof laneTopologyEndpoint === 'string' && laneTopologyEndpoint.trim()
        ? (/^https?:\/\//i.test(laneTopologyEndpoint.trim())
            ? laneTopologyEndpoint.trim().replace(/\/+$/, '')
            : laneTopologyEndpoint.trim().replace(/^\/+|\/+$/g, ''))
        : null;
    const laneTopologyUrlFor = (bboxStr) => {
        if (!cleanLaneTopologyEndpoint) return null;
        const base = /^https?:\/\//i.test(cleanLaneTopologyEndpoint)
            ? cleanLaneTopologyEndpoint
            : `${cleanApiBase}/${cleanLaneTopologyEndpoint}`;
        const sep = base.includes('?') ? '&' : '?';
        return `${base}${sep}bbox=${bboxStr}`;
    };
    const cacheDir = resolve(outDir);
    const sem = createSemaphore(Math.max(1, Math.min(8, Number(maxConcurrency) || 3)));

    let massingRelease = initialMassingRelease || null;
    let facadeColorsMap = null;
    let allStops = [];
    let allKiosks = [];
    let catalogModels = [];
    // Crossings whose structure the grade solver builds: their models are never drawn, but the release's blocks in
    // their place must still go.
    let standinCrossings = [];
    const kioskExcludedFeatureIds = new Set();
    const neverDrawnFeatureIds = new Set();
    let neverDrawnLoaded = false;
    const hiddenFeatureIds = new Set();
    const shellOwnersByFeatureId = new Map();
    let tileHashesMap = {};
    const oversizedMst1Cache = new Map();
    const tunnelHopCache = new Map();
    const tileInFlight = new Map();
    const modelInFlight = new Map();
    let initPromise = null;

    const SHELL_MAX_MODEL_TRIANGLES = 20_000;
    const SHELL_MAX_MODEL_RADIUS_M = 50;
    const SHELL_MIN_MODEL_HEIGHT_M = 5.5;
    const SHELL_MAX_MODEL_HEIGHT_M = 30;

    function isShellEligibleModel(m) {
        if (!m || isBespokeCivilModel(m)) return false;
        if ((Number(m.triangles) || 0) >= SHELL_MAX_MODEL_TRIANGLES) return false;
        if ((Number(m.radius_m) || 0) >= SHELL_MAX_MODEL_RADIUS_M) return false;
        const h = Number(m.height_m);
        if (Number.isFinite(h) && (h > SHELL_MAX_MODEL_HEIGHT_M || h < SHELL_MIN_MODEL_HEIGHT_M)) return false;
        return true;
    }

    function rebuildExclusionIndexes() {
        hiddenFeatureIds.clear();
        shellOwnersByFeatureId.clear();
        for (const id of kioskExcludedFeatureIds) hiddenFeatureIds.add(id);
        for (const id of neverDrawnFeatureIds) hiddenFeatureIds.add(id);

        // Fail closed: if a massing release is active but the never_drawn structure list
        // could not be fetched, emit zero stand-in shells rather than risking leaking a
        // solid bridge/structure box into the tile.
        const shellsAllowed = !massingRelease || neverDrawnLoaded;

        // Any feature claimed by a bespoke-civil structure, a never_drawn bridge box, or
        // an iconic/tall/low non-apartment landmark must never be emitted as a generic
        // procedural stand-in shell, even if another smaller model shares the feature ID.
        const shellBlockedFeatureIds = new Set(neverDrawnFeatureIds);
        // The stored never_drawn list lags behind a release whose blocks were renumbered in place; the crossings' own
        // hides are read from the release itself.
        for (const m of standinCrossings) {
            for (const rawId of m.hides || []) shellBlockedFeatureIds.add(String(rawId));
        }
        for (const m of catalogModels) {
            if (!isShellEligibleModel(m)) {
                for (const rawId of m.hides || []) shellBlockedFeatureIds.add(String(rawId));
            }
        }

        const tileTuples = new Map();
        for (const m of [...catalogModels, ...standinCrossings]) {
            const isCivil = isBespokeCivilModel(m);
            const hides = Array.isArray(m.hides) ? m.hides : [];
            if (hides.length === 0) continue;
            // When the catalog separates real surveyed/cadastre replacements (`shell_hides`)
            // from synthetic `source_kind='landmark'` part boxes, ONLY real surveyed houses
            // are allowed to become stand-in shells; synthetic landmark boxes stay discarded.
            const explicitShellHides = Array.isArray(m.shell_hides)
                ? new Set(m.shell_hides.map(String))
                : null;
            for (const rawId of hides) {
                const fid = String(rawId);
                hiddenFeatureIds.add(fid);
                const allowedFeature = shellsAllowed
                    && !shellBlockedFeatureIds.has(fid)
                    && (!explicitShellHides || explicitShellHides.has(fid));
                if (allowedFeature) {
                    let owners = shellOwnersByFeatureId.get(fid);
                    if (!owners) {
                        owners = [];
                        shellOwnersByFeatureId.set(fid, owners);
                    }
                    if (!owners.includes(m.id)) owners.push(m.id);
                }
            }
            if (Number.isFinite(m.lon) && Number.isFinite(m.lat)) {
                const reachDeg = Math.max(0.0005, ((Number(m.radius_m) || 25) + 40) / 75000);
                const nw = lonLatToTile(m.lon - reachDeg, m.lat + reachDeg, 16);
                const se = lonLatToTile(m.lon + reachDeg, m.lat - reachDeg, 16);
                const minX = Math.min(nw.x, se.x);
                const maxX = Math.max(nw.x, se.x);
                const minY = Math.min(nw.y, se.y);
                const maxY = Math.max(nw.y, se.y);
                for (let ty = minY; ty <= maxY; ty += 1) {
                    for (let tx = minX; tx <= maxX; tx += 1) {
                        const tKey = `16/${tx}/${ty}`;
                        let set = tileTuples.get(tKey);
                        if (!set) {
                            set = new Set();
                            tileTuples.set(tKey, set);
                        }
                        for (const rawId of hides) {
                            const fid = String(rawId);
                            const allowedFeature = shellsAllowed
                                && !shellBlockedFeatureIds.has(fid)
                                && (!explicitShellHides || explicitShellHides.has(fid));
                            const tag = isCivil
                                ? 'civil'
                                : (allowedFeature ? m.id : 'noshell');
                            set.add(`${fid}:${tag}`);
                        }
                    }
                }
            }
        }
        for (const owners of shellOwnersByFeatureId.values()) owners.sort();
        const nextHashes = {};
        for (const [tKey, set] of tileTuples.entries()) {
            const sorted = [...set].sort().join('\n');
            nextHashes[tKey] = createHash('sha256').update(sorted).digest('hex').slice(0, 8);
        }
        tileHashesMap = nextHashes;
    }

    function getTileHidesHash(z, x, y) {
        return tileHashesMap[`${z}/${x}/${y}`] || '';
    }

    function getTileHashes() {
        return { ...tileHashesMap };
    }

    // Traces multi-segment underground tunnels across tile boundaries and samples true
    // open-air approach elevations at distant portals (cached in RAM), so every tile along
    // a multi-kilometre tunnel solves the exact same straight portal-to-portal grade.
    async function fetchConnectedTunnels(roads, queryBbox) {
        const isUndergroundTransport = (f) => {
            const p = f?.properties || {};
            if (classifyWayRegime(p).regime !== 'tunnel') return false;
            const rt = String(p.railway_type || p.railway || '').toLowerCase();
            const hw = String(p.highway_type || p.highway || '').toLowerCase();
            return rt === 'rail' || rt === 'tram' || rt === 'light_rail'
                || ['motorway', 'trunk', 'primary', 'secondary', 'tertiary', 'unclassified', 'residential', 'service'].includes(hw);
        };
        const getLines = (f) => {
            const g = f?.properties?.centerline_geometry || f?.geometry;
            if (!g) return [];
            if (g.type === 'LineString' && Array.isArray(g.coordinates) && g.coordinates.length >= 2) return [g.coordinates];
            if (g.type === 'MultiLineString' && Array.isArray(g.coordinates)) return g.coordinates.filter(c => c.length >= 2);
            return [];
        };
        const allMap = new Map();
        const extraFeatures = [];
        for (const f of roads || []) {
            if (!isUndergroundTransport(f)) continue;
            const id = f?.properties?.osm_id ?? `${Math.random()}`;
            allMap.set(String(id), f);
        }
        if (allMap.size === 0) return [];

        const [qW, qS, qE, qN] = queryBbox;
        const outsideBbox = (pt) => pt[0] < qW || pt[0] > qE || pt[1] < qS || pt[1] > qN;
        const coordKey = (pt) => `${pt[0].toFixed(4)},${pt[1].toFixed(4)}`;

        // Follow connected underground tunnel ways up to 6 hops to reach distant true portals
        // (guarantees consistent cross-tile grades and exact portal-to-portal distance markers).
        const probedHops = new Set();
        for (let hop = 0; hop < 6; hop += 1) {
            const endpoints = [];
            for (const f of allMap.values()) {
                for (const line of getLines(f)) {
                    endpoints.push(line[0], line[line.length - 1]);
                }
            }
            const toProbe = [];
            for (const ep of endpoints) {
                if (!outsideBbox(ep)) continue;
                const k = coordKey(ep);
                if (probedHops.has(k)) continue;
                probedHops.add(k);
                toProbe.push({ ep, k });
            }
            if (!toProbe.length) break;
            let addedAny = false;
            await Promise.all(toProbe.slice(0, 10).map(async ({ ep, k }) => {
                let feats = tunnelHopCache.get(k);
                if (!feats) {
                    const d = 0.0012;
                    const bb = `${(ep[0] - d).toFixed(6)},${(ep[1] - d).toFixed(6)},${(ep[0] + d).toFixed(6)},${(ep[1] + d).toFixed(6)}`;
                    const res = await fetchJson(`${cleanApiBase}/roads/cab?bbox=${bb}`, { optional: true, timeoutMs: 12000, retries: 1 });
                    feats = (res?.features || []).filter(isUndergroundTransport);
                    tunnelHopCache.set(k, feats);
                }
                for (const nf of feats) {
                    const id = String(nf?.properties?.osm_id ?? '');
                    if (id && !allMap.has(id)) {
                        allMap.set(id, nf);
                        extraFeatures.push(nf);
                        addedAny = true;
                    }
                }
            }));
            if (!addedAny) break;
        }

        return extraFeatures;
    }

    function fetchOversizedMst1(z14x, z14y) {
        if (!massingRelease) return Promise.resolve(null);
        const key = `${z14x}/${z14y}`;
        if (!oversizedMst1Cache.has(key)) {
            const url = `${cleanMassingBase}/massing/releases/${encodeURIComponent(massingRelease)}/tiles/current/near/14/${z14x}/${z14y}`;
            oversizedMst1Cache.set(key, fetchBytes(url, { optional: true, timeoutMs: 15000 }));
        }
        return oversizedMst1Cache.get(key);
    }

    // Unified z=14 macro-block elevation solver cache (~1.7 km x 1.7 km + 240 m overlap,
    // covering 16 z=16 tiles in one seamless solve so internal tile seams match to 0.00 m).
    const macroElevationCache = new Map();

    const MACRO_PAD = 0.14;

    function fetchMacroElevationSolve(mx, my) {
        const key = `${mx}/${my}`;
        if (macroElevationCache.has(key)) return macroElevationCache.get(key);

        const promise = (async () => {
            const macroBounds = tileBoundsGeo(14, mx, my);
            const padLon = (macroBounds.east - macroBounds.west) * MACRO_PAD;
            const padLat = (macroBounds.north - macroBounds.south) * MACRO_PAD;
            const qBox = [
                macroBounds.west - padLon,
                macroBounds.south - padLat,
                macroBounds.east + padLon,
                macroBounds.north + padLat,
            ];
            const qStr = qBox.map(v => v.toFixed(6)).join(',');
            const [mRoadsRes, mWaterRes] = await Promise.all([
                fetchJson(`${cleanApiBase}/roads/cab?bbox=${qStr}`, { optional: false, timeoutMs: 25000 }),
                fetchJson(`${cleanApiBase}/water?bbox=${qStr}`, { optional: true, timeoutMs: 15000 }),
            ]);
            let mRoads = mRoadsRes?.features || [];
            // Dense city centers can hit the /roads/cab 5,000-row cap on a z=14 macro-block;
            // subdivide into 2x2 quadrants and deduplicate so no ways are silently dropped.
            if (mRoads.length >= 4800) {
                const midLon = (qBox[0] + qBox[2]) * 0.5;
                const midLat = (qBox[1] + qBox[3]) * 0.5;
                const quads = [
                    [qBox[0], qBox[1], midLon, midLat],
                    [midLon, qBox[1], qBox[2], midLat],
                    [qBox[0], midLat, midLon, qBox[3]],
                    [midLon, midLat, qBox[2], qBox[3]],
                ];
                const quadRes = await Promise.all(quads.map(qb => fetchJson(
                    `${cleanApiBase}/roads/cab?bbox=${qb.map(v => v.toFixed(6)).join(',')}`,
                    { optional: false, timeoutMs: 25000 },
                )));
                const seenIds = new Set();
                const merged = [];
                for (const qr of quadRes) {
                    for (const f of qr?.features || []) {
                        const id = f?.properties?.osm_id;
                        const k = id != null ? `${id}:${f?.properties?.highway_type || ''}:${f?.properties?.railway_type || ''}` : null;
                        if (k && seenIds.has(k)) continue;
                        if (k) seenIds.add(k);
                        merged.push(f);
                    }
                }
                if (merged.length > mRoads.length) mRoads = merged;
            }
            const extraFeatures = await fetchConnectedTunnels(mRoads, qBox);
            const allMacroRoads = extraFeatures.length ? [...mRoads, ...extraFeatures] : mRoads;

            // Expand DEM bbox to cover any multi-hop tunnel extensions (capped to +-0.012 deg ~1.3 km)
            // so long spiral tunnels straddling a z=14 seam get full DEM coverage in both blocks!
            const demBox = qBox.slice();
            for (const ef of extraFeatures) {
                const g = ef?.properties?.centerline_geometry || ef?.geometry;
                const lines = g?.type === 'LineString' ? [g.coordinates] : (g?.type === 'MultiLineString' ? g.coordinates : []);
                for (const ln of lines || []) {
                    for (const pt of ln || []) {
                        if (!Array.isArray(pt) || pt.length < 2) continue;
                        if (pt[0] < demBox[0]) demBox[0] = Math.max(qBox[0] - 0.012, pt[0] - 0.0005);
                        if (pt[1] < demBox[1]) demBox[1] = Math.max(qBox[1] - 0.012, pt[1] - 0.0005);
                        if (pt[0] > demBox[2]) demBox[2] = Math.min(qBox[2] + 0.012, pt[0] + 0.0005);
                        if (pt[1] > demBox[3]) demBox[3] = Math.min(qBox[3] + 0.012, pt[1] + 0.0005);
                    }
                }
            }
            const solvedBounds = {
                west: demBox[0],
                south: demBox[1],
                east: demBox[2],
                north: demBox[3],
            };
            const macroResDeg = (solvedBounds.north - solvedBounds.south) / 480;
            const macroTerrainUrl = terrainGridApiUrl(cleanApiBase, {
                bbox: demBox,
                resolutionDeg: macroResDeg,
                source: terrainSource,
            });
            const mTerrainRes = await fetchJson(macroTerrainUrl, { optional: false, timeoutMs: 25000 });
            const mGrid = decodeTerrainResponse(mTerrainRes);

            const t0 = Date.now();
            const macroCivilPins = collectCivilElevationPins(catalogModels, solvedBounds);
            const regionalSolve = solveRegionalElevations({
                bounds: solvedBounds,
                elevationGrid: mGrid,
                roads: allMacroRoads,
                water: mWaterRes?.features || [],
                elevationPins: macroCivilPins,
            });
            logger(`[macro-solve] 14/${key} solved ${regionalSolve.ways.length} ways, ${regionalSolve.stats.nodes} heights in ${Date.now() - t0}ms; open tunnels: ${[...regionalSolve.openedTunnels].join(' ')}`);
            regionalSolve.fadeBox = qBox;
            return { regionalSolve, extraFeatures };
        })().catch((err) => {
            macroElevationCache.delete(key);
            throw err;
        });

        macroElevationCache.set(key, promise);
        return promise;
    }

    // Share of a block in the blended height: full in its middle, zero at its padded
    // edge, one half where two blocks meet.
    function blockWeight(region, lon, lat) {
        const [w, s, e, n] = region.fadeBox;
        const fade = 2 * MACRO_PAD / (1 + 2 * MACRO_PAD);
        const ramp = (v) => {
            const t = Math.max(0, Math.min(1, v / fade));
            return t * t * (3 - 2 * t);
        };
        const u = (lon - w) / (e - w);
        const v = (lat - s) / (n - s);
        return ramp(Math.min(u, 1 - u)) * ramp(Math.min(v, 1 - v));
    }

    // Heights for one tile: every block that reaches it, blended by position, so
    // neighbouring tiles agree whatever was solved first.
    const blendedCache = new Map();
    async function fetchTileElevationSolve(z, x, y) {
        const shift = Math.max(0, z - 14);
        const span = 1 << shift;
        const mx = x >> shift;
        const my = y >> shift;
        const reach = MACRO_PAD + 0.04;
        const u = (x - mx * span) / span;
        const v = (y - my * span) / span;
        const cols = [mx, ...(u < reach ? [mx - 1] : []), ...(u + 1 / span > 1 - reach ? [mx + 1] : [])];
        const rows = [my, ...(v < reach ? [my - 1] : []), ...(v + 1 / span > 1 - reach ? [my + 1] : [])];
        const blocks = cols.flatMap(c => rows.map(r => [c, r]));
        const key = blocks.map(b => b.join('/')).join(' ');
        if (!blendedCache.has(key)) {
            const promise = Promise.all(blocks.map(b => fetchMacroElevationSolve(b[0], b[1]))).then(([own, ...others]) => ({
                regionalSolve: own.regionalSolve.blendWith(others.map(o => o.regionalSolve), blockWeight),
                extraFeatures: own.extraFeatures,
            }));
            promise.catch(() => blendedCache.delete(key));
            blendedCache.set(key, promise);
        }
        return blendedCache.get(key);
    }

    async function initialize() {
        mkdirSync(cacheDir, { recursive: true });

        if (!massingRelease && (buildingsMode === 'auto' || buildingsMode === 'massing')) {
            const manifest = await fetchJson(`${cleanMassingBase}/massing/manifest?gup=2025`, {
                optional: true,
                timeoutMs: 8000,
                retries: 2,
            });
            if (manifest?.release_id) {
                massingRelease = manifest.release_id;
                logger(`[baker] massing release: ${massingRelease}`);
            }
        }

        const [fcRes, kiosksRes, catalogLoaded] = await Promise.all([
            fetchJson(`${cleanApiBase}/buildings/facade-colors`, { optional: true, timeoutMs: 10000, retries: 1 }),
            massingRelease
                ? fetchJson(
                    `${cleanMassingBase}/buildings/kiosks?release=${encodeURIComponent(massingRelease)}`,
                    { optional: true, timeoutMs: 15000, retries: 1 },
                ).then(res => res || (cleanMassingBase !== cleanApiBase
                    ? fetchJson(`${cleanApiBase}/buildings/kiosks?release=${encodeURIComponent(massingRelease)}`, { optional: true, timeoutMs: 15000, retries: 1 })
                    : null))
                : Promise.resolve(null),
            loadLandmarkCatalog(),
        ]);

        if (Array.isArray(kiosksRes?.excluded_features) && kiosksRes.excluded_features.length > 0) {
            kioskExcludedFeatureIds.clear();
            for (const id of kiosksRes.excluded_features) kioskExcludedFeatureIds.add(String(id));
            logger(`[baker] loaded ${kiosksRes.excluded_features.length} excluded GDI canopies/shelters/kiosks`);
        }
        if (Array.isArray(kiosksRes?.kiosks) && kiosksRes.kiosks.length > 0) {
            allKiosks = kiosksRes.kiosks;
            logger(`[baker] loaded ${allKiosks.length} standalone street kiosks`);
        }

        if (fcRes?.colors && typeof fcRes.colors === 'object' && Object.keys(fcRes.colors).length > 0) {
            facadeColorsMap = fcRes.colors;
            logger(`[baker] loaded ${Object.keys(facadeColorsMap).length} measured facade colours`);
        }

        if (!catalogLoaded) {
            const existingManifestPath = join(cacheDir, 'manifest.json');
            if (existsSync(existingManifestPath)) {
                try {
                    const prev = JSON.parse(readFileSync(existingManifestPath, 'utf8'));
                    if (Array.isArray(prev?.models)) {
                        catalogModels = prev.models.map(m => ({
                            id: m.id,
                            version: m.version || '',
                            lon: m.lon,
                            lat: m.lat,
                            radius_m: m.radiusM,
                            ground_z_m: m.groundM,
                            triangles: m.triangles,
                            hides: [],
                        }));
                    }
                } catch {}
            }
        }
        rebuildExclusionIndexes();

        if (routesUrl) {
            const routesRes = await fetchJson(routesUrl, { optional: true, timeoutMs: 10000, retries: 1 });
            const routes = Array.isArray(routesRes) ? routesRes : (routesRes?.routes || []);
            const tramRoutes = routes.filter(r => r.route_type === 0 || String(r.type || '').toLowerCase() === 'tram');
            const targetRoutes = tramRoutes.length > 0 ? tramRoutes : routes.slice(0, 30);
            const base = routesUrl.replace(/\/+$/, '');
            const stopLists = await Promise.all(
                targetRoutes.map(r => fetchJson(`${base}/${encodeURIComponent(r.route_id || r.id)}/stops`, { optional: true, timeoutMs: 10000, retries: 1 })),
            );
            const deduped = [];
            for (let i = 0; i < targetRoutes.length; i += 1) {
                const list = Array.isArray(stopLists[i]) ? stopLists[i] : (stopLists[i]?.stops || []);
                const mode = (targetRoutes[i].route_type === 0 || String(targetRoutes[i].type || '').toLowerCase() === 'tram') ? 'tram' : 'bus';
                for (const s of list) {
                    const lon = Number(s.stop_lon ?? s.lon ?? s.lng);
                    const lat = Number(s.stop_lat ?? s.lat);
                    if (!Number.isFinite(lon) || !Number.isFinite(lat)) continue;
                    let dup = false;
                    for (const prev of deduped) {
                        const dLat = (prev.lat - lat) * 111320;
                        const dLon = (prev.lon - lon) * 111320 * Math.cos(lat * Math.PI / 180);
                        if (Math.hypot(dLon, dLat) < 14) { dup = true; break; }
                    }
                    if (!dup) deduped.push({ lon, lat, name: s.stop_name || s.name || '', mode });
                }
            }
            allStops = deduped;
            if (allStops.length > 0) logger(`[baker] loaded ${allStops.length} transit stops`);
        }
    }

    function ensureInitialized() {
        if (!initPromise) {
            initPromise = initialize().catch((error) => {
                initPromise = null;
                throw error;
            });
        }
        return initPromise;
    }

    async function bakeTile({ z, x, y, force = false }) {
        await ensureInitialized();
        const key = `${z}/${x}/${y}`;
        const relPath = `tiles/${z}/${x}/${y}.s3t1`;
        const filePath = join(cacheDir, relPath);
        const brPath = `${filePath}.br`;
        const metaPath = `${filePath}.json`;
        const expectedHidesHash = getTileHidesHash(z, x, y);

        // A stored tile counts only when this very code and current per-tile landmark exclusions made it:
        // neighbours baked by different versions do not meet at their common border.
        const stored = () => {
            if (force || !existsSync(brPath) || (keepRaw && !existsSync(filePath)) || !existsSync(metaPath)) return null;
            try {
                const meta = JSON.parse(readFileSync(metaPath, 'utf8'));
                if (meta.bakerVersion !== BAKER_VERSION) return null;
                if ((meta.hidesHash || '') !== expectedHidesHash) return null;
                return { filePath, brPath, meta, cached: true, elapsedMs: 0 };
            } catch { return null; }
        };
        const ready = stored();
        if (ready) return ready;

        if (tileInFlight.has(key)) return tileInFlight.get(key);

        const job = sem.run(async () => {
            const done = stored();
            if (done) return done;
            const startedAt = Date.now();
            await ensureInitialized();

            const tile = { z, x, y };
            const bounds = tileBoundsGeo(z, x, y);
            const padLon = (bounds.east - bounds.west) * 0.08;
            const padLat = (bounds.north - bounds.south) * 0.08;
            const queryBbox = [
                bounds.west - padLon,
                bounds.south - padLat,
                bounds.east + padLon,
                bounds.north + padLat,
            ];
            const bboxStr = queryBbox.map(v => v.toFixed(6)).join(',');

            const terrainResDeg = (bounds.north - bounds.south) / 192;
            const terrainUrl = terrainGridApiUrl(cleanApiBase, {
                bbox: queryBbox,
                resolutionDeg: terrainResDeg,
                source: terrainSource,
            });

            const mst1Promises = [];
            if (massingRelease && buildingsMode !== 'overture' && buildingsMode !== 'lod1') {
                const scale = 2 ** Math.max(0, 17 - z);
                for (let dy = 0; dy < scale; dy += 1) {
                    for (let dx = 0; dx < scale; dx += 1) {
                        const mx = x * scale + dx;
                        const my = y * scale + dy;
                        const url = `${cleanMassingBase}/massing/releases/${encodeURIComponent(massingRelease)}/tiles/current/near/17/${mx}/${my}`;
                        mst1Promises.push(fetchBytes(url, { optional: true }));
                    }
                }
                const shift14 = Math.max(0, z - 14);
                mst1Promises.push(
                    fetchOversizedMst1(x >> shift14, y >> shift14)
                        .then(bytes => (bytes ? { bytes, oversized: true } : null)),
                );
            }

            const [
                terrainRes, roadsRes, laneTopologyRes, decorRes, waterRes, treesRes,
                footpathsRes, hedgesRes, crossingsRes, benchesRes, trafficLightsRes, fountainsRes,
                lod1ColorRes,
                ...mst1Parts
            ] = await Promise.all([
                fetchJson(terrainUrl, { optional: false, timeoutMs: 20000 }),
                fetchJson(`${cleanApiBase}/roads/cab?bbox=${bboxStr}`, { optional: false, timeoutMs: 20000 }),
                cleanLaneTopologyEndpoint
                    ? fetchJson(laneTopologyUrlFor(bboxStr), { optional: true, timeoutMs: 20000 })
                    : Promise.resolve(null),
                fetchJson(`${cleanApiBase}/decor?kind=greenery&bbox=${bboxStr}`, { optional: true }),
                fetchJson(`${cleanApiBase}/water?bbox=${bboxStr}`, { optional: true }),
                z === 16 ? fetchJson(`${cleanApiBase}/trees/tiles/16/${x}/${y}`, { optional: true }) : Promise.resolve(null),
                fetchJson(`${cleanApiBase}/decor?kind=footpaths&bbox=${bboxStr}`, { optional: true }),
                fetchJson(`${cleanApiBase}/decor?kind=hedges&bbox=${bboxStr}`, { optional: true }),
                fetchJson(`${cleanApiBase}/decor?kind=crossings&bbox=${bboxStr}`, { optional: true }),
                fetchJson(`${cleanApiBase}/decor?kind=benches&bbox=${bboxStr}`, { optional: true }),
                fetchJson(`${cleanApiBase}/decor?kind=traffic_lights&bbox=${bboxStr}`, { optional: true }),
                fetchJson(`${cleanApiBase}/decor?kind=fountains&bbox=${bboxStr}`, { optional: true }),
                facadeColorsMap ? fetchJson(`${cleanApiBase}/buildings-lod1?bbox=${bboxStr}`, { optional: true }) : Promise.resolve(null),
                ...mst1Promises,
            ]);

            const facadeColorPolygons = [];
            if (facadeColorsMap && Array.isArray(lod1ColorRes?.features)) {
                for (const f of lod1ColorRes.features) {
                    const oid = f?.properties?.object_id ?? f?.properties?.id;
                    const hit = oid != null ? facadeColorsMap[String(oid)] : null;
                    if (hit && typeof hit[0] === 'string') {
                        facadeColorPolygons.push({ hex: hit[0], geometry: f.geometry });
                    }
                }
            }

            const mst1Buildings = mst1Parts.filter(Boolean);
            let geojsonBuildings = [];
            if (mst1Buildings.length === 0) {
                if (buildingsMode === 'lod1') {
                    const bRes = lod1ColorRes
                        || await fetchJson(`${cleanApiBase}/buildings-lod1?bbox=${bboxStr}`, { optional: true });
                    geojsonBuildings = bRes?.features || [];
                } else if (buildingsMode === 'overture') {
                    const bRes = await fetchJson(`${cleanApiBase}/buildings-overture?bbox=${bboxStr}`, { optional: true });
                    geojsonBuildings = bRes?.features || [];
                } else {
                    // Prefer unified 3D LiDAR/survey roof meshes + Overture gap fill (/buildings-mesh?fill=overture)
                    // before falling back to flat Overture footprints.
                    let bRes = await fetchJson(
                        `${cleanApiBase}/buildings-mesh?bbox=${bboxStr}&fill=overture`,
                        { optional: true, timeoutMs: 25000, retries: 1 },
                    );
                    if ((!bRes?.features?.length) && cleanMassingBase !== cleanApiBase) {
                        bRes = await fetchJson(
                            `${cleanMassingBase}/buildings-mesh?bbox=${bboxStr}&fill=overture`,
                            { optional: true, timeoutMs: 25000, retries: 1 },
                        );
                    }
                    if (!bRes?.features?.length) {
                        bRes = await fetchJson(`${cleanApiBase}/buildings-overture?bbox=${bboxStr}`, { optional: true });
                    }
                    geojsonBuildings = bRes?.features || [];
                }
            }

            const tileStops = allStops.filter(s => (
                s.lon >= queryBbox[0] && s.lon <= queryBbox[2]
                && s.lat >= queryBbox[1] && s.lat <= queryBbox[3]
            ));
            const tileKiosks = allKiosks.filter(k => (
                k.lon >= bounds.west && k.lon <= bounds.east
                && k.lat >= bounds.south && k.lat <= bounds.north
            ));
            const tileCustomModels = catalogModels.filter((m) => {
                const reachDeg = Math.max(0.0015, ((Number(m.radius_m) || 25) + 80) / 75000);
                return m.lon >= queryBbox[0] - reachDeg && m.lon <= queryBbox[2] + reachDeg
                    && m.lat >= queryBbox[1] - reachDeg && m.lat <= queryBbox[3] + reachDeg;
            }).map(m => ({
                id: m.id,
                lon: m.lon,
                lat: m.lat,
                radiusM: Number(m.radius_m) || 25,
                groundM: Number(m.ground_z_m),
                ...(m.civil ? { civil: m.civil } : {}),
            }));

            const elevationGrid = decodeTerrainResponse(terrainRes);
            const rawRoads = roadsRes?.features || [];
            const [macroCtx, localTunnels] = await Promise.all([
                fetchTileElevationSolve(z, x, y),
                fetchConnectedTunnels(rawRoads, queryBbox),
            ]);
            const seenExtraIds = new Set(rawRoads.map(f => String(f?.properties?.osm_id ?? '')));
            const mergedRoads = [...rawRoads];
            for (const ef of [...localTunnels, ...macroCtx.extraFeatures]) {
                const id = String(ef?.properties?.osm_id ?? '');
                if (id && seenExtraIds.has(id)) continue;
                if (id) seenExtraIds.add(id);
                mergedRoads.push(ef);
            }
            const compiled = compileBakedCityTile({
                tile,
                elevationGrid,
                roads: mergedRoads,
                decor: decorRes?.features || [],
                water: waterRes?.features || [],
                footpaths: Array.isArray(footpathsRes) ? footpathsRes : [],
                hedges: Array.isArray(hedgesRes) ? hedgesRes : [],
                crossings: Array.isArray(crossingsRes) ? crossingsRes : [],
                benches: Array.isArray(benchesRes) ? benchesRes : [],
                trafficLights: Array.isArray(trafficLightsRes) ? trafficLightsRes : [],
                fountains: Array.isArray(fountainsRes) ? fountainsRes : [],
                kiosks: tileKiosks,
                stops: tileStops,
                customModels: tileCustomModels,
                facadeColorPolygons,
                mst1Buildings,
                geojsonBuildings,
                hiddenFeatureIds,
                shellOwnersByFeatureId,
                regionalElevationSolve: macroCtx.regionalSolve,
                laneTopology: laneTopologyRes,
                trees: parseTreeTile(treesRes),
            });

            // Verify round-trip decode before caching on disk.
            decodeBakedCityTile(compiled.bytes);

            const brBytes = brotliCompressSync(compiled.bytes, {
                params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 6 },
            });
            const meta = {
                key,
                z,
                x,
                y,
                path: relPath,
                bakerVersion: BAKER_VERSION,
                hidesHash: getTileHidesHash(z, x, y),
                sha256: sha256(compiled.bytes),
                rawBytes: compiled.bytes.byteLength,
                brBytes: brBytes.byteLength,
                triangles: compiled.stats.triangles,
                buildingTriangles: compiled.stats.buildingTriangles,
                shellTriangles: compiled.stats.shellTriangles || 0,
                shellCount: compiled.stats.shellCount || 0,
                trees: compiled.stats.trees,
                lamps: compiled.stats.lamps,
                props: compiled.stats.props,
                coloredBuildings: compiled.stats.coloredBuildings,
                passages: compiled.stats.passages,
                bridges: compiled.stats.bridges,
                walls: compiled.stats.walls,
            };

            if (keepRaw) atomicWrite(filePath, compiled.bytes);
            else rmSync(filePath, { force: true });
            atomicWrite(brPath, brBytes);
            atomicWrite(metaPath, `${JSON.stringify(meta, null, 2)}\n`);

            const elapsedMs = Date.now() - startedAt;
            logger(`[on-demand] baked ${key} in ${(elapsedMs / 1000).toFixed(2)}s · ${(meta.brBytes / 1024).toFixed(0)} KB br · ${meta.triangles} tris · ${meta.trees} trees`);
            return { filePath, brPath, meta, cached: false, elapsedMs };
        }).finally(() => {
            tileInFlight.delete(key);
        });

        tileInFlight.set(key, job);
        return job;
    }

    // The solved heights of the ways of one z=14 block, for a consumer that draws a city of its own on
    // them (a map's decks, ramps and embankments): the very solve the tiles are baked from, blended with
    // the neighbouring blocks'. Only ways that leave the ground model somewhere by SOLVED_WAYS_DEPARTURE_M:
    // decks, bores, and stretches on fill or in a cut. Stored like a tile, as JSON (exportWays in
    // baked-elevation-solver.js says what a way carries).
    const solvedWaysInFlight = new Map();
    async function bakeSolvedWays({ x, y, force = false }) {
        await ensureInitialized();
        const key = `14/${x}/${y}`;
        const relPath = `solved-ways/${key}.json`;
        const filePath = join(cacheDir, relPath);
        const brPath = `${filePath}.br`;
        const metaPath = `${filePath}.json`;
        const stored = () => {
            if (force || !existsSync(brPath) || (keepRaw && !existsSync(filePath)) || !existsSync(metaPath)) return null;
            try {
                const meta = JSON.parse(readFileSync(metaPath, 'utf8'));
                return meta.bakerVersion === BAKER_VERSION ? { filePath, brPath, meta, cached: true, elapsedMs: 0 } : null;
            } catch { return null; }
        };
        const ready = stored();
        if (ready) return ready;
        if (solvedWaysInFlight.has(key)) return solvedWaysInFlight.get(key);

        const job = sem.run(async () => {
            const done = stored();
            if (done) return done;
            const startedAt = Date.now();
            const bounds = tileBoundsGeo(14, x, y);
            const { regionalSolve } = await fetchTileElevationSolve(14, x, y);
            const ways = regionalSolve.exportWays({
                box: [bounds.west, bounds.south, bounds.east, bounds.north],
                minDepartureM: SOLVED_WAYS_DEPARTURE_M,
            }).map(way => ({
                ...way,
                coords: way.coords.map(([lon, lat]) => [Number(lon.toFixed(7)), Number(lat.toFixed(7))]),
                ys: way.ys.map(height => Number(height.toFixed(2))),
                ground: way.ground.map(height => Number(height.toFixed(2))),
            }));
            const bytes = Buffer.from(JSON.stringify({
                block: [14, x, y],
                bounds: [bounds.west, bounds.south, bounds.east, bounds.north],
                bakerVersion: BAKER_VERSION,
                roadSurfaceBelowFormationM: ROAD_SURFACE_BELOW_FORMATION_M,
                ways,
            }));
            const brBytes = brotliCompressSync(bytes, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 6 } });
            const meta = {
                key, path: relPath, bakerVersion: BAKER_VERSION, sha256: sha256(bytes),
                rawBytes: bytes.byteLength, brBytes: brBytes.byteLength, ways: ways.length,
            };
            if (keepRaw) atomicWrite(filePath, bytes);
            else rmSync(filePath, { force: true });
            atomicWrite(brPath, brBytes);
            atomicWrite(metaPath, `${JSON.stringify(meta, null, 2)}\n`);
            const elapsedMs = Date.now() - startedAt;
            logger(`[on-demand] solved ways ${key} in ${(elapsedMs / 1000).toFixed(2)}s · ${ways.length} ways · ${(meta.brBytes / 1024).toFixed(0)} KB br`);
            return { filePath, brPath, meta, cached: false, elapsedMs };
        }).finally(() => {
            solvedWaysInFlight.delete(key);
        });
        solvedWaysInFlight.set(key, job);
        return job;
    }

    async function bakeModelLevel(id, level) {
        if (!MODEL_LEVELS.includes(level)) return null;
        if (!/^[a-zA-Z0-9._-]+$/.test(id)) return null;
        await ensureInitialized();
        const catalogEntry = catalogModels.find(m => m.id === id) || null;
        const civilContract = catalogEntry ? normalizeCivilContract(catalogEntry) : null;
        if (civilContract?.role === 'auto-standin') return null;
        const expectedModelVersion = `${BAKER_VERSION}:${catalogEntry?.version || ''}:${civilContract ? 'civil' : 'std'}`;

        const relPath = `models/${id}/${level}.lmd1`;
        const filePath = join(cacheDir, relPath);
        const brPath = `${filePath}.br`;
        const metaPath = `${filePath}.json`;
        const storedValid = () => {
            if (!(existsSync(filePath) || !keepRaw) || !existsSync(brPath) || !existsSync(metaPath)) return false;
            try {
                const m = JSON.parse(readFileSync(metaPath, 'utf8'));
                return m?.cacheStamp === expectedModelVersion;
            } catch {
                return false;
            }
        };
        if (storedValid()) {
            return { filePath, brPath, cached: true };
        }
        const key = `${id}/${level}`;
        if (modelInFlight.has(key)) return modelInFlight.get(key);

        const job = sem.run(async () => {
            if (storedValid()) {
                return { filePath, brPath, cached: true };
            }
            let bytes = await fetchBytes(
                `${cleanApiBase}/buildings/landmark-models/${encodeURIComponent(id)}/${level}`,
                { optional: true, timeoutMs: 25000, retries: 1 },
            );
            if (!bytes && cleanMassingBase !== cleanApiBase) {
                bytes = await fetchBytes(
                    `${cleanMassingBase}/buildings/landmark-models/${encodeURIComponent(id)}/${level}`,
                    { optional: true, timeoutMs: 25000, retries: 1 },
                );
            }
            if (!bytes) return null;
            let conformStats = null;
            if (civilContract?.role === 'bespoke-civil' && Number.isFinite(catalogEntry?.lon) && Number.isFinite(catalogEntry?.lat)) {
                const centerTile = lonLatToTile(catalogEntry.lon, catalogEntry.lat, 16);
                const macroCtx = await fetchTileElevationSolve(16, centerTile.x, centerTile.y);
                const conformed = conformCivilLandmarkModelBytes(bytes, {
                    civil: civilContract,
                    regionalSolve: macroCtx.regionalSolve,
                });
                bytes = conformed.bytes;
                conformStats = conformed.stats;
                if (conformStats.changed) {
                    logger(`[civil-conform] ${key}: pins=${conformStats.matchedPins}/${conformStats.pinCount} preDelta=${(conformStats.maxPreDeltaM * 100).toFixed(1)}cm -> postDelta=${(conformStats.maxPostDeltaM * 100).toFixed(2)}cm strippedPaint=${conformStats.strippedTriangles}tris recessedAsphalt=${conformStats.recessedVertices}verts`);
                }
            }
            const decoded = decodeBakedLandmarkModel(bytes);
            const brBytes = brotliCompressSync(bytes, {
                params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 6 },
            });
            const meta = {
                id,
                level,
                cacheStamp: expectedModelVersion,
                sha256: sha256(bytes),
                rawBytes: bytes.byteLength,
                brBytes: brBytes.byteLength,
                triangles: decoded.triangleCount,
                ...(conformStats ? { civilConform: conformStats } : {}),
            };
            if (keepRaw) atomicWrite(filePath, bytes);
            else rmSync(filePath, { force: true });
            atomicWrite(brPath, brBytes);
            atomicWrite(metaPath, `${JSON.stringify(meta, null, 2)}\n`);
            logger(`[on-demand] cached model ${key} (${(brBytes.byteLength / 1024).toFixed(0)} KB br, ${decoded.triangleCount} tris)`);
            return { filePath, brPath, cached: false };
        }).finally(() => {
            modelInFlight.delete(key);
        });

        modelInFlight.set(key, job);
        return job;
    }

    async function loadLandmarkCatalog() {
        const [allModelsCatalog, releaseModelsCatalog, towersRes, landmarkTilesRes] = await Promise.all([
            !skipModels
                ? fetchJson(
                    `${cleanApiBase}/buildings/landmark-models?${massingRelease ? `release=${encodeURIComponent(massingRelease)}&` : ''}scope=all`,
                    { optional: true, timeoutMs: 25000, retries: 1 },
                ).then(res => (res?.models?.length
                    ? res
                    : fetchJson(`${cleanApiBase}/buildings/landmark-models?scope=all`, { optional: true, timeoutMs: 25000, retries: 1 })))
                : Promise.resolve(null),
            (!skipModels && massingRelease && cleanMassingBase !== cleanApiBase)
                ? fetchJson(
                    `${cleanMassingBase}/buildings/landmark-models?release=${encodeURIComponent(massingRelease)}`,
                    { optional: true, timeoutMs: 25000, retries: 1 },
                )
                : Promise.resolve(null),
            !skipModels
                ? fetchJson(`${cleanApiBase}/buildings/towers`, { optional: true, timeoutMs: 15000, retries: 1 })
                : Promise.resolve(null),
            (!skipModels && massingRelease)
                ? fetchJson(
                    `${cleanMassingBase}/buildings/landmark-tiles?release=${encodeURIComponent(massingRelease)}`,
                    { optional: true, timeoutMs: 15000, retries: 1 },
                ).then(res => res || (cleanMassingBase !== cleanApiBase
                    ? fetchJson(`${cleanApiBase}/buildings/landmark-tiles?release=${encodeURIComponent(massingRelease)}`, { optional: true, timeoutMs: 15000, retries: 1 })
                    : null))
                : Promise.resolve(null),
        ]);
        if (Array.isArray(landmarkTilesRes?.never_drawn)) {
            neverDrawnFeatureIds.clear();
            for (const id of landmarkTilesRes.never_drawn) neverDrawnFeatureIds.add(String(id));
            neverDrawnLoaded = true;
        } else if (skipModels || !massingRelease) {
            neverDrawnLoaded = true;
        } else {
            neverDrawnLoaded = false;
            logger('[baker] warning: /buildings/landmark-tiles unavailable; disabling stand-in shells (fail-closed)');
        }
        const towersMap = (towersRes?.towers && typeof towersRes.towers === 'object') ? towersRes.towers : null;
        const mergedById = new Map();
        for (const list of [releaseModelsCatalog?.models, allModelsCatalog?.models]) {
            if (!Array.isArray(list)) continue;
            for (const m of list) {
                if (!Number.isFinite(m?.lon) || !Number.isFinite(m?.lat)) continue;
                const towerCivil = towersMap?.[m.id]?._meta?.civil || null;
                const civil = m.civil || towerCivil || null;
                const prev = mergedById.get(m.id);
                if (!prev) {
                    mergedById.set(m.id, {
                        ...m,
                        ...(civil ? { civil } : {}),
                        hides: Array.isArray(m.hides) ? [...m.hides] : [],
                        ...(Array.isArray(m.shell_hides) ? { shell_hides: [...m.shell_hides] } : {}),
                    });
                } else {
                    const hides = new Set([...(prev.hides || []), ...(m.hides || [])]);
                    const hasShellHides = Array.isArray(prev.shell_hides) || Array.isArray(m.shell_hides);
                    const shellHides = hasShellHides
                        ? [...new Set([...(prev.shell_hides || []), ...(m.shell_hides || [])])]
                        : undefined;
                    mergedById.set(m.id, {
                        ...prev,
                        ...m,
                        ...((civil || prev.civil) ? { civil: civil || prev.civil } : {}),
                        ...(prev.height_m != null && m.height_m == null ? { height_m: prev.height_m } : {}),
                        hides: [...hides],
                        ...(shellHides !== undefined ? { shell_hides: shellHides } : {}),
                    });
                }
            }
        }
        if (mergedById.size > 0) {
            const allMerged = [...mergedById.values()];
            catalogModels = filterStation3DCatalogModels(allMerged);
            standinCrossings = allMerged.filter(isAutoStandinCivilModel);
            const bespokeCount = catalogModels.filter(isBespokeCivilModel).length;
            rebuildExclusionIndexes();
            logger(`[baker] loaded ${catalogModels.length} landmark models (${bespokeCount} bespoke civil, skipped ${standinCrossings.length} auto-standin crossings; hiding ${hiddenFeatureIds.size} survey feature IDs, ${shellOwnersByFeatureId.size} stand-in shells, ${neverDrawnFeatureIds.size} never_drawn, ${Object.keys(tileHashesMap).length} hashed tiles)`);
            return true;
        }
        return false;
    }

    // What a viewer needs of a structure's civil contract: its role, and the ground it opens.
    function manifestCivil(model) {
        const { groundOpenings = [] } = normalizeCivilContract(model) || {};
        return { role: model.civil.role, ...(groundOpenings.length ? { groundOpenings } : {}) };
    }

    function getManifestModels() {
        return catalogModels.map(m => ({
            id: m.id,
            version: m.version || '',
            lon: m.lon,
            lat: m.lat,
            radiusM: Number(m.radius_m) || 25,
            groundM: Number.isFinite(Number(m.ground_z_m)) ? Number(m.ground_z_m) : null,
            triangles: Number(m.triangles) || 1000,
            levelTriangles: m.level_triangles || m.levelTriangles || {},
            levelBytes: m.level_bytes || m.levelBytes || {},
            ...(m.civil?.role ? { civil: manifestCivil(m) } : {}),
        }));
    }

    return {
        bakerVersion: BAKER_VERSION,
        ensureInitialized,
        refreshCatalog: loadLandmarkCatalog,
        bakeTile,
        bakeSolvedWays,
        bakeModelLevel,
        getManifestModels,
        getTileHashes,
        getTileHidesHash,
    };
}
