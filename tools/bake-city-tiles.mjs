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
  --massing-release ID   Optional MST1 release ID for surveyed roofs (falls back to Overture/LOD1)
  --buildings SOURCE     overture | lod1 | massing (default: auto)
  --force-tiles          Rebuild existing S3T1 tiles while reusing cached 3D models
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
let massingRelease = arg('--massing-release', null);
const buildingsMode = arg('--buildings', 'auto');
const force = args.includes('--force');
const forceTiles = force || args.includes('--force-tiles');

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

async function fetchJson(url, { optional = false, timeoutMs = 15000 } = {}) {
    try {
        const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
        if (res.status === 404 && optional) return null;
        if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
        return await res.json();
    } catch (error) {
        if (optional) return null;
        throw error;
    }
}

async function fetchBytes(url, { optional = false, timeoutMs = 15000, retries = 2 } = {}) {
    for (let attempt = 0; attempt <= retries; attempt += 1) {
        try {
            const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
            if (res.status === 404 && optional) return null;
            if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
            return new Uint8Array(await res.arrayBuffer());
        } catch (error) {
            if (attempt < retries) {
                await new Promise(r => setTimeout(r, 250 * (attempt + 1)));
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
    const manifest = await fetchJson(`${apiBase}/massing/manifest?gup=2025`, { optional: true, timeoutMs: 4000 });
    if (manifest?.release_id) {
        massingRelease = manifest.release_id;
        console.error(`[bake] discovered MST1 massing release: ${massingRelease}`);
    }
}

const skipModels = args.includes('--no-models');
const hiddenFeatureIds = new Set();
let modelsToBake = [];
if (!skipModels && massingRelease) {
    const modelCatalog = await fetchJson(
        `${apiBase}/buildings/landmark-models?release=${encodeURIComponent(massingRelease)}`,
        { optional: true, timeoutMs: 10000 },
    );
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

    // Request terrain grid (~8 m resolution for z16)
    const terrainResDeg = (bounds.north - bounds.south) / 48;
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
                const url = `${apiBase}/massing/releases/${encodeURIComponent(massingRelease)}/tiles/current/near/17/${mx}/${my}`;
                mst1Promises.push(fetchBytes(url, { optional: true }));
            }
        }
    }

    const [terrainRes, roadsRes, decorRes, waterRes, treesRes, ...mst1Parts] = await Promise.all([
        fetchJson(terrainUrl, { optional: true }),
        fetchJson(`${apiBase}/roads/cab?bbox=${bboxStr}`, { optional: true }),
        fetchJson(`${apiBase}/decor?kind=greenery&bbox=${bboxStr}`, { optional: true }),
        fetchJson(`${apiBase}/water?bbox=${bboxStr}`, { optional: true }),
        tile.z === 16 ? fetchJson(`${apiBase}/trees/tiles/16/${tile.x}/${tile.y}`, { optional: true }) : Promise.resolve(null),
        ...mst1Promises,
    ]);

    const mst1Buildings = mst1Parts.filter(Boolean);
    let geojsonBuildings = [];
    if (mst1Buildings.length === 0) {
        const endpoint = buildingsMode === 'lod1' ? 'buildings-lod1' : 'buildings-overture';
        const bRes = await fetchJson(`${apiBase}/${endpoint}?bbox=${bboxStr}`, { optional: true });
        geojsonBuildings = bRes?.features || [];
    }

    const elevationGrid = decodeTerrainResponse(terrainRes);
    const compiled = compileBakedCityTile({
        tile,
        elevationGrid,
        roads: roadsRes?.features || [],
        decor: decorRes?.features || [],
        water: waterRes?.features || [],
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

manifestTiles.sort((a, b) => a.key.localeCompare(b.key));
const manifest = {
    contract: 'station3d-baked-city-manifest-v1',
    version: 1,
    builtAt: new Date().toISOString(),
    zoom,
    bounds: { west, south, east, north },
    tileUrlTemplate: 'tiles/{z}/{x}/{y}.s3t1',
    modelUrlTemplate: manifestModels.length > 0 ? 'models/{id}/{level}.lmd1' : null,
    tileCount: manifestTiles.length,
    modelCount: manifestModels.length,
    totals: {
        rawBytes: totalRawBytes + modelRawBytes,
        brBytes: totalBrBytes + modelBrBytes,
        tileRawBytes: totalRawBytes,
        tileBrBytes: totalBrBytes,
        modelRawBytes,
        modelBrBytes,
        triangles: totalTris,
    },
    tiles: manifestTiles.map(t => t.key),
    models: manifestModels,
};
writeFileSync(join(outDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
const totalS = ((Date.now() - startedAt) / 1000).toFixed(2);
console.error(`[bake] DONE in ${totalS}s (${skipped} tiles skipped) · ${manifestTiles.length} tiles + ${manifestModels.length} models · ${((totalRawBytes + modelRawBytes) / 1048576).toFixed(2)} MB raw · ${((totalBrBytes + modelBrBytes) / 1048576).toFixed(2)} MB Brotli · ${(totalTris / 1e6).toFixed(2)}M tile tris`);
