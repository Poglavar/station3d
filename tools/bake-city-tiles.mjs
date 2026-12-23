#!/usr/bin/env node
// Universal offline tile baker for Station3D baked-city tiles (S3T1).
// Reads terrain, roads, greenery/water, trees, and buildings from any compatible
// HTTP provider, compiles quantized binary tiles in parallel, and checkpoints per tile.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { brotliCompressSync, constants as zlibConstants } from 'node:zlib';
import { createHash } from 'node:crypto';
import {
    decodeBakedCityTile,
    lonLatToTile,
    tileBoundsGeo,
} from '../website/station-3d/core/baked-city-tile.js';
import {
    decodeBakedLandmarkModel,
    MODEL_LEVELS,
} from '../website/station-3d/core/baked-landmark-model.js';
import { compileBakedCityTile } from '../website/station-3d/core/baked-city-builder.js';
import { buildBakedTrafficNetwork } from '../website/station-3d/core/baked-traffic-network.js';
import { terrainGridApiUrl } from '../website/station-3d/core/terrain-api-grid.js';

const args = process.argv.slice(2);
const arg = (name, fallback = null) => {
    const i = args.indexOf(name);
    return i >= 0 && i + 1 < args.length ? args[i + 1] : fallback;
};

if (args.includes('--help') || args.includes('-h') || !args.includes('--run')) {
    console.error(`Usage: node tools/bake-city-tiles.mjs --run --api URL --bbox W,S,E,N --out DIR [options]
  --zoom N               Slippy tile zoom (default 16, ~425 m tiles at mid-latitudes)
  --concurrency N        Parallel tile builds (default 4)
  --terrain-source KEY   Optional terrain source key (e.g. best-available or dgu-dtm-20m)
  --massing-api URL      Optional separate base URL for MST1 massing tiles (defaults to --api)
  --massing-release ID   Optional MST1 release ID for surveyed roofs (falls back to Overture/LOD1)
  --buildings SOURCE     overture | lod1 | massing (default: auto)
  --routes-url URL       Optional GTFS-style routes endpoint (e.g. API/transit/routes) for stop platforms/shelters
  --tram-models FILE     Optional articulated tram models JSON (sections + palette) packed into trams.json.br
  --switch-rules FILE    Optional tram switch-rules JSON ({ switches: { "lat,lon": { "in": ["out"] } } })
  --force-tiles          Rebuild existing S3T1 tiles while reusing cached 3D models
  --force-network        Rebuild traffic network.json while reusing cached tiles and models
  --force                Rebuild both tiles and 3D models instead of resuming`);
    process.exit(args.includes('--help') || args.includes('-h') ? 0 : 1);
}

const apiBase = String(arg('--api', 'http://127.0.0.1:3001/api')).replace(/\/+$/, '');
const bboxParts = String(arg('--bbox', '')).split(',').map(Number);
if (bboxParts.length !== 4 || bboxParts.some(n => !Number.isFinite(n))) {
    throw new Error('--bbox W,S,E,N is required');
}
const [west, south, east, north] = bboxParts;
const outDir = resolve(arg('--out', 'tmp/baked-city'));
const zoom = Math.max(14, Math.min(17, Number(arg('--zoom', 16))));
const concurrency = Math.max(1, Math.min(16, Number(arg('--concurrency', 4))));
const terrainSource = arg('--terrain-source', 'best-available');
const massingApiBase = String(arg('--massing-api', apiBase)).replace(/\/+$/, '');
let massingRelease = arg('--massing-release', null);
const buildingsMode = arg('--buildings', 'auto');
const routesUrl = arg('--routes-url', null);
const tramModelsFile = arg('--tram-models', null);
const switchRulesFile = arg('--switch-rules', null);
const force = args.includes('--force');
const forceTiles = force || args.includes('--force-tiles');
const forceNetwork = force || forceTiles || args.includes('--force-network');

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

async function fetchJson(url, { optional = false, timeoutMs = 15000, retries = 4 } = {}) {
    for (let attempt = 0; attempt <= retries; attempt += 1) {
        try {
            const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
            if (res.status === 404 && optional) return null;
            if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
            return await res.json();
        } catch (error) {
            if (attempt < retries) {
                await new Promise(r => setTimeout(r, 500 * (attempt + 1)));
                continue;
            }
            if (optional) return null;
            throw error;
        }
    }
    return null;
}

async function fetchBytes(url, { optional = false, timeoutMs = 15000, retries = 4 } = {}) {
    for (let attempt = 0; attempt <= retries; attempt += 1) {
        try {
            const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
            if (res.status === 404 && optional) return null;
            if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
            return new Uint8Array(await res.arrayBuffer());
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

function decodeTerrainResponse(payload) {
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

function parseTreeTile(body) {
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

if (!massingRelease && (buildingsMode === 'auto' || buildingsMode === 'massing')) {
    const manifest = await fetchJson(`${massingApiBase}/massing/manifest?gup=2025`, { optional: true, timeoutMs: 8000 });
    if (manifest?.release_id) {
        massingRelease = manifest.release_id;
        console.error(`[bake] discovered MST1 massing release: ${massingRelease}`);
    }
}

// Cache coarse z14 oversized-building MST1 tiles once per z14 square (same as /zgrade/3d)
const oversizedMst1Cache = new Map();
function fetchOversizedMst1(z14x, z14y) {
    const key = `${z14x}/${z14y}`;
    if (!oversizedMst1Cache.has(key)) {
        const url = `${massingApiBase}/massing/releases/${encodeURIComponent(massingRelease)}/tiles/current/near/14/${z14x}/${z14y}`;
        oversizedMst1Cache.set(key, fetchBytes(url, { optional: true, timeoutMs: 15000 }));
    }
    return oversizedMst1Cache.get(key);
}

const skipModels = args.includes('--no-models');
const hiddenFeatureIds = new Set();
let modelsToBake = [];
if (!skipModels && massingRelease) {
    const existingManifestPath = join(outDir, 'manifest.json');
    let reusedCatalog = false;
    if (!forceTiles && existsSync(existingManifestPath)) {
        try {
            const prev = JSON.parse(readFileSync(existingManifestPath, 'utf8'));
            if (Array.isArray(prev?.models) && prev.models.length > 0) {
                modelsToBake = prev.models.map(m => ({
                    id: m.id,
                    version: m.version,
                    lon: m.lon,
                    lat: m.lat,
                    radius_m: m.radiusM,
                    ground_z_m: m.groundM,
                    triangles: m.triangles,
                    hides: [],
                }));
                reusedCatalog = true;
                console.error(`[bake] reused ${modelsToBake.length} cached 3D models from manifest.json`);
            }
        } catch {}
    }
    if (!reusedCatalog) {
        const modelCatalog = await fetchJson(
            `${massingApiBase}/buildings/landmark-models?release=${encodeURIComponent(massingRelease)}`,
            { optional: true, timeoutMs: 35000, retries: 3 },
        ) || (massingApiBase !== apiBase
            ? await fetchJson(
                `${apiBase}/buildings/landmark-models?release=${encodeURIComponent(massingRelease)}`,
                { optional: true, timeoutMs: 35000, retries: 2 },
            )
            : null);
        if (Array.isArray(modelCatalog?.models)) {
            const margin = 0.004;
            modelsToBake = modelCatalog.models.filter((m) => (
                Number.isFinite(m.lon) && Number.isFinite(m.lat)
                && m.lon >= west - margin && m.lon <= east + margin
                && m.lat >= south - margin && m.lat <= north + margin
            ));
            for (const m of modelsToBake) {
                for (const id of m.hides || []) hiddenFeatureIds.add(String(id));
            }
            console.error(`[bake] ${modelsToBake.length} custom 3D models in bbox (hiding ${hiddenFeatureIds.size} survey feature IDs)`);
        } else if (existsSync(existingManifestPath)) {
            // Preserve previously baked 3D models if the catalog endpoint timed out transiently
            try {
                const prev = JSON.parse(readFileSync(existingManifestPath, 'utf8'));
                if (Array.isArray(prev?.models) && prev.models.length > 0) {
                    modelsToBake = prev.models.map(m => ({
                        id: m.id,
                        version: m.version,
                        lon: m.lon,
                        lat: m.lat,
                        radius_m: m.radiusM,
                        ground_z_m: m.groundM,
                        triangles: m.triangles,
                        hides: [],
                    }));
                    console.error(`[bake] WARN: landmark-models catalog unavailable; preserved ${modelsToBake.length} cached 3D models`);
                }
            } catch {}
        } else {
            console.error('[bake] WARN: landmark-models catalog returned null (continuing without custom 3D models)');
        }
    }
}

// Discover transit stops in bbox (either via --routes-url GTFS routes/stops or optional /transit/stops).
const allStops = [];
{
    const stopCandidates = [];
    if (routesUrl) {
        const routesRes = await fetchJson(routesUrl, { optional: true, timeoutMs: 10000 });
        const routes = Array.isArray(routesRes) ? routesRes : (routesRes?.routes || []);
        const tramRoutes = routes.filter(r => r.route_type === 0 || String(r.type || '').toLowerCase() === 'tram');
        const targetRoutes = tramRoutes.length > 0 ? tramRoutes : routes.slice(0, 30);
        const base = routesUrl.replace(/\/+$/, '');
        const stopLists = await Promise.all(
            targetRoutes.map(r => fetchJson(`${base}/${encodeURIComponent(r.route_id || r.id)}/stops`, { optional: true, timeoutMs: 10000 })),
        );
        for (let i = 0; i < targetRoutes.length; i += 1) {
            const list = Array.isArray(stopLists[i]) ? stopLists[i] : (stopLists[i]?.stops || []);
            const mode = (targetRoutes[i].route_type === 0 || String(targetRoutes[i].type || '').toLowerCase() === 'tram') ? 'tram' : 'bus';
            for (const s of list) {
                const lon = Number(s.stop_lon ?? s.lon ?? s.lng);
                const lat = Number(s.stop_lat ?? s.lat);
                if (!Number.isFinite(lon) || !Number.isFinite(lat)) continue;
                stopCandidates.push({ lon, lat, name: s.stop_name || s.name || '', mode });
            }
        }
    }
    const margin = 0.002;
    for (const s of stopCandidates) {
        if (s.lon < west - margin || s.lon > east + margin || s.lat < south - margin || s.lat > north + margin) continue;
        // Deduplicate stops within ~14 m (separate routes share the same stop platform).
        let dup = false;
        for (const prev of allStops) {
            const dLat = (prev.lat - s.lat) * 111320;
            const dLon = (prev.lon - s.lon) * 111320 * Math.cos(s.lat * Math.PI / 180);
            if (Math.hypot(dLon, dLat) < 14) { dup = true; break; }
        }
        if (!dup) allStops.push(s);
    }
    if (allStops.length > 0) {
        console.error(`[bake] discovered ${allStops.length} unique transit stops in bbox`);
    }
}

// Fetch measured facade wall colours once (optional — cities without measurements keep procedural walls).
let facadeColorsMap = null;
{
    const fcRes = await fetchJson(`${apiBase}/buildings/facade-colors`, { optional: true, timeoutMs: 10000 });
    if (fcRes?.colors && typeof fcRes.colors === 'object' && Object.keys(fcRes.colors).length > 0) {
        facadeColorsMap = fcRes.colors;
        console.error(`[bake] loaded ${Object.keys(facadeColorsMap).length} measured facade colours`);
    }
}

// Fetch street-name labels once for the overall bake bbox.
const streetLabels = [];
{
    const overallBbox = [west, south, east, north].map(v => v.toFixed(6)).join(',');
    const labelsRes = await fetchJson(`${apiBase}/roads/labels?bbox=${overallBbox}`, { optional: true, timeoutMs: 10000 });
    const raw = Array.isArray(labelsRes?.labels) ? labelsRes.labels : (Array.isArray(labelsRes) ? labelsRes : []);
    for (const l of raw) {
        const lon = Number(l.lng ?? l.lon);
        const lat = Number(l.lat);
        const name = typeof l.name === 'string' ? l.name.trim() : '';
        if (!name || !Number.isFinite(lon) || !Number.isFinite(lat)) continue;
        streetLabels.push({
            name,
            lon: Math.round(lon * 1e6) / 1e6,
            lat: Math.round(lat * 1e6) / 1e6,
        });
    }
    if (streetLabels.length > 0) {
        console.error(`[bake] discovered ${streetLabels.length} street-name label anchors`);
    }
}

const nw = lonLatToTile(west, north, zoom);
const se = lonLatToTile(east, south, zoom);
const tileList = [];
for (let y = nw.y; y <= se.y; y += 1) {
    for (let x = nw.x; x <= se.x; x += 1) {
        tileList.push({ z: zoom, x, y });
    }
}

console.error(`[bake] ${tileList.length} tiles at z${zoom} (x ${nw.x}..${se.x}, y ${nw.y}..${se.y}) → ${outDir}`);
mkdirSync(outDir, { recursive: true });

let completed = 0;
let skipped = 0;
let totalRawBytes = 0;
let totalBrBytes = 0;
let totalTris = 0;
const manifestTiles = [];
const collectedRoadFeatures = [];
const startedAt = Date.now();

async function bakeOneTile(tile) {
    const relPath = `tiles/${tile.z}/${tile.x}/${tile.y}.s3t1`;
    const filePath = join(outDir, relPath);
    const brPath = `${filePath}.br`;
    const metaPath = `${filePath}.json`;

    if (!forceTiles && existsSync(filePath) && existsSync(brPath) && existsSync(metaPath)) {
        const meta = JSON.parse(readFileSync(metaPath, 'utf8'));
        const existing = readFileSync(filePath);
        if (sha256(existing) === meta.sha256) {
            decodeBakedCityTile(existing);
            skipped += 1;
            completed += 1;
            totalRawBytes += meta.rawBytes;
            totalBrBytes += meta.brBytes;
            totalTris += meta.triangles;
            manifestTiles.push(meta);
            return;
        }
    }

    const bounds = tileBoundsGeo(tile.z, tile.x, tile.y);
    const padLon = (bounds.east - bounds.west) * 0.08;
    const padLat = (bounds.north - bounds.south) * 0.08;
    const queryBbox = [
        bounds.west - padLon,
        bounds.south - padLat,
        bounds.east + padLon,
        bounds.north + padLat,
    ];
    const bboxStr = queryBbox.map(v => v.toFixed(6)).join(',');

    // Request high-resolution LiDAR/DTM terrain grid (~2.2 m pixel resolution at z16)
    const terrainResDeg = (bounds.north - bounds.south) / 192;
    const terrainUrl = terrainGridApiUrl(apiBase, {
        bbox: queryBbox,
        resolutionDeg: terrainResDeg,
        source: terrainSource,
    });

    const mst1Promises = [];
    if (massingRelease && buildingsMode !== 'overture' && buildingsMode !== 'lod1') {
        // z16 covers 4 z17 MST1 tiles (if zoom === 16); if zoom === 17, 1:1.
        const scale = 2 ** Math.max(0, 17 - tile.z);
        for (let dy = 0; dy < scale; dy += 1) {
            for (let dx = 0; dx < scale; dx += 1) {
                const mx = tile.x * scale + dx;
                const my = tile.y * scale + dy;
                const url = `${massingApiBase}/massing/releases/${encodeURIComponent(massingRelease)}/tiles/current/near/17/${mx}/${my}`;
                mst1Promises.push(fetchBytes(url, { optional: true }));
            }
        }
        // Include oversized buildings stored on the z14 grid (matches /zgrade/3d view-tiles.js)
        const shift14 = Math.max(0, tile.z - 14);
        mst1Promises.push(
            fetchOversizedMst1(tile.x >> shift14, tile.y >> shift14)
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
        fetchJson(`${apiBase}/roads/cab?bbox=${bboxStr}`, { optional: false, timeoutMs: 20000 }),
        fetchJson(`${apiBase}/decor?kind=greenery&bbox=${bboxStr}`, { optional: true }),
        fetchJson(`${apiBase}/water?bbox=${bboxStr}`, { optional: true }),
        tile.z === 16 ? fetchJson(`${apiBase}/trees/tiles/16/${tile.x}/${tile.y}`, { optional: true }) : Promise.resolve(null),
        fetchJson(`${apiBase}/decor?kind=footpaths&bbox=${bboxStr}`, { optional: true }),
        fetchJson(`${apiBase}/decor?kind=hedges&bbox=${bboxStr}`, { optional: true }),
        fetchJson(`${apiBase}/decor?kind=crossings&bbox=${bboxStr}`, { optional: true }),
        fetchJson(`${apiBase}/decor?kind=benches&bbox=${bboxStr}`, { optional: true }),
        fetchJson(`${apiBase}/decor?kind=traffic_lights&bbox=${bboxStr}`, { optional: true }),
        fetchJson(`${apiBase}/decor?kind=fountains&bbox=${bboxStr}`, { optional: true }),
        facadeColorsMap ? fetchJson(`${apiBase}/buildings-lod1?bbox=${bboxStr}`, { optional: true }) : Promise.resolve(null),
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
        const endpoint = buildingsMode === 'lod1' ? 'buildings-lod1' : 'buildings-overture';
        const bRes = endpoint === 'buildings-lod1' && lod1ColorRes
            ? lod1ColorRes
            : await fetchJson(`${apiBase}/${endpoint}?bbox=${bboxStr}`, { optional: true });
        geojsonBuildings = bRes?.features || [];
    }

    const tileStops = allStops.filter(s => (
        s.lon >= queryBbox[0] && s.lon <= queryBbox[2]
        && s.lat >= queryBbox[1] && s.lat <= queryBbox[3]
    ));

    const tileCustomModels = modelsToBake.filter(m => (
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
    const tileRoads = roadsRes?.features || [];
    if (tileRoads.length > 0) collectedRoadFeatures.push(...tileRoads);
    const compiled = compileBakedCityTile({
        tile,
        elevationGrid,
        roads: tileRoads,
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
        trees: parseTreeTile(treesRes),
    });

    // Verify round-trip decode before writing to disk.
    decodeBakedCityTile(compiled.bytes);

    const brBytes = brotliCompressSync(compiled.bytes, {
        params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 6 },
    });
    const meta = {
        key: `${tile.z}/${tile.x}/${tile.y}`,
        z: tile.z,
        x: tile.x,
        y: tile.y,
        path: relPath,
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

    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(`${filePath}.tmp`, compiled.bytes);
    renameSync(`${filePath}.tmp`, filePath);
    writeFileSync(`${brPath}.tmp`, brBytes);
    renameSync(`${brPath}.tmp`, brPath);
    writeFileSync(`${metaPath}.tmp`, `${JSON.stringify(meta, null, 2)}\n`);
    renameSync(`${metaPath}.tmp`, metaPath);

    completed += 1;
    totalRawBytes += meta.rawBytes;
    totalBrBytes += meta.brBytes;
    totalTris += meta.triangles;
    manifestTiles.push(meta);

    const elapsedS = (Date.now() - startedAt) / 1000;
    const rate = completed / Math.max(0.01, elapsedS);
    const etaS = Math.round((tileList.length - completed) / Math.max(0.01, rate));
    const pct = Math.round((completed / tileList.length) * 100);
    console.error(`[bake] ${completed}/${tileList.length} (${pct}%) · ${meta.key} · ${(meta.rawBytes / 1024).toFixed(0)} KB (${(meta.brBytes / 1024).toFixed(0)} KB br) · ${meta.triangles} tris · ${meta.trees} trees · ETA ${etaS}s`);
}

let cursor = 0;
async function worker() {
    while (cursor < tileList.length) {
        const tile = tileList[cursor++];
        await bakeOneTile(tile);
    }
}

await Promise.all(Array.from({ length: concurrency }, () => worker()));

// Pack custom 3D building models (far, coarse, fine LMD1 files + Brotli)
const manifestModels = [];
let modelRawBytes = 0;
let modelBrBytes = 0;
let modelFilesBuilt = 0;
let modelFilesSkipped = 0;

if (modelsToBake.length > 0) {
    console.error(`[bake] packing ${modelsToBake.length} custom 3D models (${MODEL_LEVELS.join('/')})...`);
    let mCursor = 0;
    async function modelWorker() {
        while (mCursor < modelsToBake.length) {
            const m = modelsToBake[mCursor++];
            const levelTriangles = {};
            const levelBytes = {};
            let ok = true;
            for (const level of MODEL_LEVELS) {
                const relPath = `models/${m.id}/${level}.lmd1`;
                const filePath = join(outDir, relPath);
                const brPath = `${filePath}.br`;
                const metaPath = `${filePath}.json`;
                if (!force && existsSync(filePath) && existsSync(brPath) && existsSync(metaPath)) {
                    const meta = JSON.parse(readFileSync(metaPath, 'utf8'));
                    const existing = readFileSync(filePath);
                    if (meta.version === m.version && sha256(existing) === meta.sha256) {
                        levelTriangles[level] = meta.triangles;
                        levelBytes[level] = meta.brBytes;
                        modelRawBytes += meta.rawBytes;
                        modelBrBytes += meta.brBytes;
                        modelFilesSkipped += 1;
                        continue;
                    }
                }
                const url = `${apiBase}/buildings/landmark-models/${encodeURIComponent(m.id)}/${level}`;
                const bytes = await fetchBytes(url, { optional: true, timeoutMs: 30000 });
                if (!bytes) {
                    console.error(`[bake] WARN: failed to fetch model ${m.id}/${level}`);
                    ok = false;
                    break;
                }
                const decoded = decodeBakedLandmarkModel(bytes);
                const br = brotliCompressSync(bytes, {
                    params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 6 },
                });
                const meta = {
                    id: m.id,
                    version: m.version,
                    level,
                    sha256: sha256(bytes),
                    rawBytes: bytes.byteLength,
                    brBytes: br.byteLength,
                    triangles: decoded.triangleCount,
                };
                mkdirSync(dirname(filePath), { recursive: true });
                writeFileSync(`${filePath}.tmp`, bytes);
                renameSync(`${filePath}.tmp`, filePath);
                writeFileSync(`${brPath}.tmp`, br);
                renameSync(`${brPath}.tmp`, brPath);
                writeFileSync(`${metaPath}.tmp`, `${JSON.stringify(meta, null, 2)}\n`);
                renameSync(`${metaPath}.tmp`, metaPath);
                levelTriangles[level] = decoded.triangleCount;
                levelBytes[level] = br.byteLength;
                modelRawBytes += bytes.byteLength;
                modelBrBytes += br.byteLength;
                modelFilesBuilt += 1;
            }
            if (ok) {
                manifestModels.push({
                    id: m.id,
                    version: m.version,
                    lon: m.lon,
                    lat: m.lat,
                    radiusM: m.radius_m,
                    groundM: Number.isFinite(m.ground_z_m) ? m.ground_z_m : null,
                    triangles: m.triangles,
                    levelTriangles,
                    levelBytes,
                });
            }
        }
    }
    await Promise.all(Array.from({ length: concurrency }, () => modelWorker()));
    manifestModels.sort((a, b) => a.id.localeCompare(b.id));
    console.error(`[bake] packed ${manifestModels.length}/${modelsToBake.length} models (${modelFilesBuilt} built, ${modelFilesSkipped} skipped) · ${(modelRawBytes / 1048576).toFixed(2)} MB raw · ${(modelBrBytes / 1048576).toFixed(2)} MB Brotli`);
}

// Build stitched traffic & pedestrian movement network (network.json + .br)
const networkPath = join(outDir, 'network.json');
const networkBrPath = `${networkPath}.br`;
let networkUrl = null;
let networkBrBytes = 0;
let tramGaugeM = 1.0;
if (forceNetwork || !existsSync(networkPath) || !existsSync(networkBrPath)) {
    let switchRules = null;
    if (switchRulesFile && existsSync(resolve(switchRulesFile))) {
        switchRules = JSON.parse(readFileSync(resolve(switchRulesFile), 'utf8'));
        const swCount = Object.keys(switchRules?.switches || {}).length;
        console.error(`[bake] loaded tram switch rules (${swCount} junctions)`);
    }
    if (collectedRoadFeatures.length === 0) {
        // Tiles were all cached — fetch road network per tile quickly so full bbox isn't truncated.
        let rCursor = 0;
        const roadWorker = async () => {
            while (rCursor < tileList.length) {
                const tile = tileList[rCursor++];
                const bounds = tileBoundsGeo(tile.z, tile.x, tile.y);
                const bboxStr = [bounds.west, bounds.south, bounds.east, bounds.north].map(v => v.toFixed(6)).join(',');
                const res = await fetchJson(`${apiBase}/roads/cab?bbox=${bboxStr}`, { optional: true });
                if (Array.isArray(res?.features)) collectedRoadFeatures.push(...res.features);
            }
        };
        await Promise.all(Array.from({ length: concurrency }, () => roadWorker()));
    }
    if (collectedRoadFeatures.length > 0) {
        const network = buildBakedTrafficNetwork(collectedRoadFeatures, {
            switchRules,
            transitStops: allStops,
        });
        tramGaugeM = Number(network.tramGaugeM) || 1.0;
        const rawBuf = Buffer.from(JSON.stringify(network));
        const brBuf = brotliCompressSync(rawBuf, {
            params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 6 },
        });
        writeFileSync(`${networkPath}.tmp`, rawBuf);
        renameSync(`${networkPath}.tmp`, networkPath);
        writeFileSync(`${networkBrPath}.tmp`, brBuf);
        renameSync(`${networkBrPath}.tmp`, networkBrPath);
        networkUrl = 'network.json';
        networkBrBytes = brBuf.byteLength;
        const tgEdges = network.tramGraph?.edges?.length || 0;
        const rgEdges = network.roadGraph?.edges?.length || 0;
        console.error(`[bake] built traffic network: ${tgEdges} directed tram edges (gauge ${tramGaugeM}m), ${rgEdges} directed road edges, ${network.walks.length} walkways · ${(rawBuf.byteLength / 1024).toFixed(0)} KB raw (${(brBuf.byteLength / 1024).toFixed(0)} KB br)`);
    }
} else {
    networkUrl = 'network.json';
    networkBrBytes = readFileSync(networkBrPath).byteLength;
    try {
        const existingNet = JSON.parse(readFileSync(networkPath, 'utf8'));
        if (Number(existingNet?.tramGaugeM) > 0) tramGaugeM = Number(existingNet.tramGaugeM);
    } catch {}
}

// Pack optional articulated tram fleet models JSON (trams.json + .br)
let tramModelsUrl = null;
let tramModelsBrBytes = 0;
const tramOutPath = join(outDir, 'trams.json');
const tramOutBrPath = `${tramOutPath}.br`;
if (tramModelsFile && existsSync(resolve(tramModelsFile))) {
    const rawTramBuf = readFileSync(resolve(tramModelsFile));
    const brTramBuf = brotliCompressSync(rawTramBuf, {
        params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 6 },
    });
    writeFileSync(`${tramOutPath}.tmp`, rawTramBuf);
    renameSync(`${tramOutPath}.tmp`, tramOutPath);
    writeFileSync(`${tramOutBrPath}.tmp`, brTramBuf);
    renameSync(`${tramOutBrPath}.tmp`, tramOutBrPath);
    tramModelsUrl = 'trams.json';
    tramModelsBrBytes = brTramBuf.byteLength;
    console.error(`[bake] packed articulated tram models: ${(rawTramBuf.byteLength / 1024).toFixed(0)} KB raw (${(brTramBuf.byteLength / 1024).toFixed(0)} KB br)`);
} else if (existsSync(tramOutPath) && existsSync(tramOutBrPath)) {
    tramModelsUrl = 'trams.json';
    tramModelsBrBytes = readFileSync(tramOutBrPath).byteLength;
}

// Bake a coarse wide distant terrain horizon grid (~16 km x 16 km, 1 draw call)
// so surrounding hills/mountains and outer valley terrain frame the baked city skyline.
let horizonUrl = null;
let horizonBrBytes = 0;
const horizonPath = join(outDir, 'horizon.json');
const horizonBrPath = `${horizonPath}.br`;
if (force || forceNetwork || !existsSync(horizonPath) || !existsSync(horizonBrPath)) {
    const hPadLon = 0.085;
    const hPadLat = 0.060;
    const hBbox = [west - hPadLon, south - hPadLat, east + hPadLon, north + hPadLat];
    const hResDeg = (hBbox[3] - hBbox[1]) / 64;
    const hUrl = terrainGridApiUrl(apiBase, { bbox: hBbox, resolutionDeg: hResDeg, source: terrainSource });
    const hRes = await fetchJson(hUrl, { optional: true, timeoutMs: 20000 });
    const hGrid = decodeTerrainResponse(hRes);
    if (hGrid && hGrid.width >= 4 && hGrid.height >= 4) {
        const dm = new Int16Array(hGrid.heights.length);
        for (let i = 0; i < hGrid.heights.length; i += 1) {
            const v = hGrid.heights[i];
            dm[i] = Number.isFinite(v) ? Math.max(-30000, Math.min(30000, Math.round(v * 10))) : 0;
        }
        const horizonPayload = {
            contract: 'station3d-baked-horizon-v1',
            width: hGrid.width,
            height: hGrid.height,
            bounds: hGrid.bounds,
            innerBounds: { west, south, east, north },
            heightsDmBase64: Buffer.from(dm.buffer).toString('base64'),
        };
        const rawHBuf = Buffer.from(JSON.stringify(horizonPayload));
        const brHBuf = brotliCompressSync(rawHBuf, {
            params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 6 },
        });
        writeFileSync(`${horizonPath}.tmp`, rawHBuf);
        renameSync(`${horizonPath}.tmp`, horizonPath);
        writeFileSync(`${horizonBrPath}.tmp`, brHBuf);
        renameSync(`${horizonBrPath}.tmp`, horizonBrPath);
        horizonUrl = 'horizon.json';
        horizonBrBytes = brHBuf.byteLength;
        console.error(`[bake] baked distant terrain horizon (${hGrid.width}x${hGrid.height}): ${(rawHBuf.byteLength / 1024).toFixed(0)} KB raw (${(brHBuf.byteLength / 1024).toFixed(0)} KB br)`);
    }
} else {
    horizonUrl = 'horizon.json';
    horizonBrBytes = readFileSync(horizonBrPath).byteLength;
}

manifestTiles.sort((a, b) => a.key.localeCompare(b.key));
const manifest = {
    contract: 'station3d-baked-city-manifest-v1',
    version: 1,
    builtAt: new Date().toISOString(),
    zoom,
    bounds: { west, south, east, north },
    tileUrlTemplate: 'tiles/{z}/{x}/{y}.s3t1',
    modelUrlTemplate: manifestModels.length > 0 ? 'models/{id}/{level}.lmd1' : null,
    networkUrl,
    tramModelsUrl,
    horizonUrl,
    tramGaugeM,
    tileCount: manifestTiles.length,
    modelCount: manifestModels.length,
    totals: {
        rawBytes: totalRawBytes + modelRawBytes,
        brBytes: totalBrBytes + modelBrBytes + networkBrBytes + tramModelsBrBytes + horizonBrBytes,
        tileRawBytes: totalRawBytes,
        tileBrBytes: totalBrBytes,
        modelRawBytes,
        modelBrBytes,
        networkBrBytes,
        tramModelsBrBytes,
        horizonBrBytes,
        triangles: totalTris,
    },
    tiles: manifestTiles.map(t => t.key),
    models: manifestModels,
    streetLabels,
};
writeFileSync(join(outDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
const totalS = ((Date.now() - startedAt) / 1000).toFixed(2);
console.error(`[bake] DONE in ${totalS}s (${skipped} tiles skipped) · ${manifestTiles.length} tiles + ${manifestModels.length} models · ${((totalRawBytes + modelRawBytes) / 1048576).toFixed(2)} MB raw · ${((totalBrBytes + modelBrBytes) / 1048576).toFixed(2)} MB Brotli · ${(totalTris / 1e6).toFixed(2)}M tile tris`);
