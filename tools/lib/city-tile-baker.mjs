// Shared single-tile and landmark-model baker for Station3D baked cities (S3T1 / LMD1).
// Used both by the offline CLI baker and the on-demand tile server. 100% city-agnostic.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { brotliCompressSync, constants as zlibConstants } from 'node:zlib';
import { createHash } from 'node:crypto';
import {
    decodeBakedCityTile,
    tileBoundsGeo,
} from '../../website/station-3d/core/baked-city-tile.js';
import {
    decodeBakedLandmarkModel,
    MODEL_LEVELS,
} from '../../website/station-3d/core/baked-landmark-model.js';
import { compileBakedCityTile, sampleElevationGrid } from '../../website/station-3d/core/baked-city-builder.js';
import { solveRegionalElevations } from '../../website/station-3d/core/baked-elevation-solver.js';
import { terrainGridApiUrl } from '../../website/station-3d/core/terrain-api-grid.js';

const BAKER_THIS_DIR = dirname(fileURLToPath(import.meta.url));
export const BAKER_VERSION = (() => {
    const hash = createHash('sha256');
    for (const rel of [
        '../../website/station-3d/core/baked-city-builder.js',
        '../../website/station-3d/core/baked-city-tile.js',
        '../../website/station-3d/core/baked-ground-partition.js',
        '../../website/station-3d/core/baked-tunnel-engineering.js',
        '../../website/station-3d/core/baked-civil-formations.js',
        '../../website/station-3d/core/baked-grade-separations.js',
        '../../website/station-3d/core/baked-elevation-solver.js',
    ]) {
        const p = resolve(BAKER_THIS_DIR, rel);
        if (existsSync(p)) hash.update(readFileSync(p));
    }
    return hash.digest('hex').slice(0, 10);
})();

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
    };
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
    outDir,
    routesUrl = null,
    skipModels = false,
    maxConcurrency = 3,
    logger = console.error,
}) {
    const cleanApiBase = String(apiBase).replace(/\/+$/, '');
    const cleanMassingBase = String(massingApiBase || cleanApiBase).replace(/\/+$/, '');
    const cacheDir = resolve(outDir);
    const sem = createSemaphore(Math.max(1, Math.min(8, Number(maxConcurrency) || 3)));

    let massingRelease = initialMassingRelease || null;
    let facadeColorsMap = null;
    let allStops = [];
    let catalogModels = [];
    const hiddenFeatureIds = new Set();
    const oversizedMst1Cache = new Map();
    const portalApproachElevCache = new Map();
    const tunnelHopCache = new Map();
    const tileInFlight = new Map();
    const modelInFlight = new Map();
    let initPromise = null;

    // Traces multi-segment underground tunnels across tile boundaries and samples true
    // open-air approach elevations at distant portals (cached in RAM), so every tile along
    // a multi-kilometre tunnel solves the exact same straight portal-to-portal grade.
    async function resolveExternalTunnelContext(roads, queryBbox) {
        const isUndergroundTransport = (f) => {
            const p = f?.properties || {};
            const t = p.tags || {};
            const br = String(p.bridge || t.bridge || '').toLowerCase();
            const lay = Number(p.layer ?? t.layer);
            if ((br && br !== 'no' && br !== 'false') || (Number.isFinite(lay) && lay >= 1)) return false;
            const tun = String(p.tunnel || t.tunnel || '').toLowerCase();
            const isU = (tun && tun !== 'no' && tun !== 'false' && tun !== 'building_passage' && tun !== 'covered')
                || (Number.isFinite(lay) && lay <= -1);
            if (!isU) return false;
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
        if (allMap.size === 0) return { extraFeatures: [], externalPortalElevations: [] };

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

        // Identify true open endpoints (not shared with another tunnel segment) and resolve
        // their canonical cutting-aware approach elevations through one shared cache so all
        // tiles sharing a tunnel match floorY to 0.00 m and never inflate portal heights on
        // coarse DTMs bridging narrow hillside cuttings.
        const degCounts = new Map();
        const endpointMeta = [];
        for (const f of allMap.values()) {
            const rt = String(f?.properties?.railway_type || f?.properties?.railway || '').toLowerCase();
            const isRail = rt === 'rail' || rt === 'tram' || rt === 'light_rail';
            for (const line of getLines(f)) {
                const a = line[0]; const aNext = line[1];
                const b = line[line.length - 1]; const bPrev = line[line.length - 2];
                for (const [pt, inward] of [[a, aNext], [b, bPrev]]) {
                    const k = coordKey(pt);
                    degCounts.set(k, (degCounts.get(k) || 0) + 1);
                    endpointMeta.push({ pt, inward, k, isRail });
                }
            }
        }
        const seenElev = new Set();
        const externalPortalElevations = [];
        const openPortals = endpointMeta.filter(m => (degCounts.get(m.k) || 0) === 1);
        await Promise.all(openPortals.slice(0, 12).map(async ({ pt, inward, k, isRail }) => {
            if (seenElev.has(k)) return;
            seenElev.add(k);
            let y = portalApproachElevCache.get(k);
            if (!Number.isFinite(y)) {
                const cosLat = Math.max(0.2, Math.cos((pt[1] * Math.PI) / 180));
                const mPerLon = 111320 * cosLat;
                const mPerLat = 111320;
                const dxM = (pt[0] - inward[0]) * mPerLon;
                const dyM = (pt[1] - inward[1]) * mPerLat;
                const len = Math.hypot(dxM, dyM) || 1;
                const ox = dxM / len; // points OUTWARD from tunnel into open-air cutting
                const oy = dyM / len;
                // Sample up to 52 m along the open-air approach so narrow cuttings bridged by
                // 20 m DTMs recover their true rail/road grade instead of hilltop elevation!
                const cLon = pt[0] + (ox * 26.0) / mPerLon;
                const cLat = pt[1] + (oy * 26.0) / mPerLat;
                const dLon = 36.0 / mPerLon;
                const dLat = 36.0 / mPerLat;
                const url = terrainGridApiUrl(cleanApiBase, {
                    bbox: [cLon - dLon, cLat - dLat, cLon + dLon, cLat + dLat],
                    resolutionDeg: dLat / 10,
                    source: terrainSource,
                });
                const tRes = await fetchJson(url, { optional: true, timeoutMs: 12000, retries: 1 });
                const grid = decodeTerrainResponse(tRes);
                if (grid) {
                    const maxApproachGrade = isRail ? 0.025 : 0.08;
                    const probeDists = [6.0, 12.0, 20.0, 32.0, 48.0];
                    const candidates = [];
                    for (const d of probeDists) {
                        const h = sampleElevationGrid(grid, pt[0] + (ox * d) / mPerLon, pt[1] + (oy * d) / mPerLat);
                        if (!Number.isFinite(h)) continue;
                        // Portal cannot sit steeper than maxApproachGrade above the open-air cutting at distance d
                        candidates.push(d <= 16.0 ? h : (h + maxApproachGrade * d));
                    }
                    if (candidates.length) {
                        y = Math.min(...candidates);
                        portalApproachElevCache.set(k, y);
                    }
                }
            }
            if (Number.isFinite(y)) {
                externalPortalElevations.push({ lon: pt[0], lat: pt[1], y, category: isRail ? 'rail' : 'road' });
            }
        }));

        return { extraFeatures, externalPortalElevations };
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
    const macroBoundaryAnchors = [];
    const seenMacroAnchorKeys = new Set();

    function fetchMacroElevationSolve(z, x, y) {
        const shift14 = Math.max(0, z - 14);
        const mx = x >> shift14;
        const my = y >> shift14;
        const key = `${mx}/${my}`;
        if (macroElevationCache.has(key)) return macroElevationCache.get(key);

        const promise = (async () => {
            const macroBounds = tileBoundsGeo(14, mx, my);
            const padLon = (macroBounds.east - macroBounds.west) * 0.14;
            const padLat = (macroBounds.north - macroBounds.south) * 0.14;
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
            const mRoads = mRoadsRes?.features || [];
            const { extraFeatures, externalPortalElevations } = await resolveExternalTunnelContext(mRoads, qBox);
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
            const macroResDeg = (solvedBounds.north - solvedBounds.south) / 192;
            const macroTerrainUrl = terrainGridApiUrl(cleanApiBase, {
                bbox: demBox,
                resolutionDeg: macroResDeg,
                source: terrainSource,
            });
            const mTerrainRes = await fetchJson(macroTerrainUrl, { optional: false, timeoutMs: 25000 });
            const mGrid = decodeTerrainResponse(mTerrainRes);

            const activeAnchors = macroBoundaryAnchors.filter(a => (
                a.lon >= demBox[0] && a.lon <= demBox[2] && a.lat >= demBox[1] && a.lat <= demBox[3]
            ));
            for (const ep of externalPortalElevations) {
                activeAnchors.push({
                    lon: ep.lon,
                    lat: ep.lat,
                    y: Number(ep.y),
                    category: ep.category || null,
                    matchPortal: true,
                    radiusM: 6.5,
                });
            }

            const t0 = Date.now();
            const regionalSolve = solveRegionalElevations({
                bounds: solvedBounds,
                elevationGrid: mGrid,
                roads: allMacroRoads,
                water: mWaterRes?.features || [],
                anchors: activeAnchors,
            });
            // Export exact z=14 perimeter node altitudes (keyed by category, regime & layer)
            for (const anc of regionalSolve.extractBoundaryAnchors(macroBounds, 10.0)) {
                const ak = `${anc.category || 'x'}:${anc.regime || 'x'}:${anc.layer}:${anc.lon.toFixed(4)}:${anc.lat.toFixed(4)}`;
                if (!seenMacroAnchorKeys.has(ak)) {
                    seenMacroAnchorKeys.add(ak);
                    macroBoundaryAnchors.push(anc);
                }
            }
            logger(`[macro-solve] 14/${key} solved ${regionalSolve.solvedRailChains.length} rail chains & ${regionalSolve.solvedRoads.length} road ways in ${Date.now() - t0}ms`);
            return { regionalSolve, extraFeatures, externalPortalElevations };
        })().catch((err) => {
            macroElevationCache.delete(key);
            throw err;
        });

        macroElevationCache.set(key, promise);
        return promise;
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

        const [fcRes, allModelsCatalog, releaseModelsCatalog] = await Promise.all([
            fetchJson(`${cleanApiBase}/buildings/facade-colors`, { optional: true, timeoutMs: 10000, retries: 1 }),
            !skipModels
                ? fetchJson(
                    `${cleanApiBase}/buildings/landmark-models?${massingRelease ? `release=${encodeURIComponent(massingRelease)}&` : ''}scope=all`,
                    { optional: true, timeoutMs: 25000, retries: 1 },
                )
                : Promise.resolve(null),
            (!skipModels && massingRelease && cleanMassingBase !== cleanApiBase)
                ? fetchJson(
                    `${cleanMassingBase}/buildings/landmark-models?release=${encodeURIComponent(massingRelease)}`,
                    { optional: true, timeoutMs: 25000, retries: 1 },
                )
                : Promise.resolve(null),
        ]);

        if (fcRes?.colors && typeof fcRes.colors === 'object' && Object.keys(fcRes.colors).length > 0) {
            facadeColorsMap = fcRes.colors;
            logger(`[baker] loaded ${Object.keys(facadeColorsMap).length} measured facade colours`);
        }

        const mergedById = new Map();
        for (const list of [releaseModelsCatalog?.models, allModelsCatalog?.models]) {
            if (!Array.isArray(list)) continue;
            for (const m of list) {
                if (!Number.isFinite(m?.lon) || !Number.isFinite(m?.lat)) continue;
                const prev = mergedById.get(m.id);
                if (!prev) {
                    mergedById.set(m.id, { ...m, hides: Array.isArray(m.hides) ? [...m.hides] : [] });
                } else {
                    const hides = new Set([...(prev.hides || []), ...(m.hides || [])]);
                    mergedById.set(m.id, { ...prev, ...m, hides: [...hides] });
                }
            }
        }
        if (mergedById.size > 0) {
            catalogModels = [...mergedById.values()];
            for (const m of catalogModels) {
                for (const id of m.hides || []) hiddenFeatureIds.add(String(id));
            }
            logger(`[baker] loaded ${catalogModels.length} landmark models (hiding ${hiddenFeatureIds.size} survey feature IDs)`);
        } else {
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
        const key = `${z}/${x}/${y}`;
        const relPath = `tiles/${z}/${x}/${y}.s3t1`;
        const filePath = join(cacheDir, relPath);
        const brPath = `${filePath}.br`;
        const metaPath = `${filePath}.json`;

        if (!force && existsSync(filePath) && existsSync(brPath)) {
            let meta = null;
            if (existsSync(metaPath)) {
                try { meta = JSON.parse(readFileSync(metaPath, 'utf8')); } catch {}
            }
            return { filePath, brPath, meta, cached: true, elapsedMs: 0 };
        }

        if (tileInFlight.has(key)) return tileInFlight.get(key);

        const job = sem.run(async () => {
            if (!force && existsSync(filePath) && existsSync(brPath)) {
                return { filePath, brPath, meta: null, cached: true, elapsedMs: 0 };
            }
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
                terrainRes, roadsRes, decorRes, waterRes, treesRes,
                footpathsRes, hedgesRes, crossingsRes, benchesRes, trafficLightsRes, fountainsRes,
                lod1ColorRes,
                ...mst1Parts
            ] = await Promise.all([
                fetchJson(terrainUrl, { optional: false, timeoutMs: 20000 }),
                fetchJson(`${cleanApiBase}/roads/cab?bbox=${bboxStr}`, { optional: false, timeoutMs: 20000 }),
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
            const tileCustomModels = catalogModels.filter(m => (
                m.lon >= queryBbox[0] - 0.001 && m.lon <= queryBbox[2] + 0.001
                && m.lat >= queryBbox[1] - 0.001 && m.lat <= queryBbox[3] + 0.001
            )).map(m => ({
                id: m.id,
                lon: m.lon,
                lat: m.lat,
                radiusM: Number(m.radius_m) || 25,
                groundM: Number(m.ground_z_m),
            }));

            const elevationGrid = decodeTerrainResponse(terrainRes);
            const rawRoads = roadsRes?.features || [];
            const [macroCtx, localTunnelCtx] = await Promise.all([
                fetchMacroElevationSolve(z, x, y),
                resolveExternalTunnelContext(rawRoads, queryBbox),
            ]);
            const seenExtraIds = new Set(rawRoads.map(f => String(f?.properties?.osm_id ?? '')));
            const mergedRoads = [...rawRoads];
            for (const ef of [...(localTunnelCtx.extraFeatures || []), ...(macroCtx.extraFeatures || [])]) {
                const id = String(ef?.properties?.osm_id ?? '');
                if (id && seenExtraIds.has(id)) continue;
                if (id) seenExtraIds.add(id);
                mergedRoads.push(ef);
            }
            const mergedPortals = [
                ...(localTunnelCtx.externalPortalElevations || []),
                ...(macroCtx.externalPortalElevations || []),
            ];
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
                stops: tileStops,
                customModels: tileCustomModels,
                facadeColorPolygons,
                mst1Buildings,
                geojsonBuildings,
                hiddenFeatureIds,
                externalPortalElevations: mergedPortals,
                regionalElevationSolve: macroCtx.regionalSolve,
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
                sha256: sha256(compiled.bytes),
                rawBytes: compiled.bytes.byteLength,
                brBytes: brBytes.byteLength,
                triangles: compiled.stats.triangles,
                buildingTriangles: compiled.stats.buildingTriangles,
                trees: compiled.stats.trees,
                lamps: compiled.stats.lamps,
                props: compiled.stats.props,
                coloredBuildings: compiled.stats.coloredBuildings,
                passages: compiled.stats.passages,
                bridges: compiled.stats.bridges,
                walls: compiled.stats.walls,
            };

            atomicWrite(filePath, compiled.bytes);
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

    async function bakeModelLevel(id, level) {
        if (!MODEL_LEVELS.includes(level)) return null;
        if (!/^[a-zA-Z0-9._-]+$/.test(id)) return null;
        const relPath = `models/${id}/${level}.lmd1`;
        const filePath = join(cacheDir, relPath);
        const brPath = `${filePath}.br`;
        const metaPath = `${filePath}.json`;
        if (existsSync(filePath) && existsSync(brPath)) {
            return { filePath, brPath, cached: true };
        }
        const key = `${id}/${level}`;
        if (modelInFlight.has(key)) return modelInFlight.get(key);

        const job = sem.run(async () => {
            if (existsSync(filePath) && existsSync(brPath)) {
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
            const decoded = decodeBakedLandmarkModel(bytes);
            const brBytes = brotliCompressSync(bytes, {
                params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 6 },
            });
            const meta = {
                id,
                level,
                sha256: sha256(bytes),
                rawBytes: bytes.byteLength,
                brBytes: brBytes.byteLength,
                triangles: decoded.triangleCount,
            };
            atomicWrite(filePath, bytes);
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

    function getManifestModels() {
        return catalogModels.map(m => ({
            id: m.id,
            version: m.version || '',
            lon: m.lon,
            lat: m.lat,
            radiusM: Number(m.radius_m) || 25,
            groundM: Number.isFinite(Number(m.ground_z_m)) ? Number(m.ground_z_m) : null,
            triangles: Number(m.triangles) || 1000,
            levelTriangles: m.levelTriangles || {},
            levelBytes: m.levelBytes || {},
        }));
    }

    return {
        bakerVersion: BAKER_VERSION,
        ensureInitialized,
        bakeTile,
        bakeModelLevel,
        getManifestModels,
    };
}
