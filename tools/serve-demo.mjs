// Serves the standalone demo, a deterministic provider fixture, and (optionally)
// pre-baked or on-demand compiled S3T1 city tiles without browser caching.
import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { demoApiPayload } from './lib/demo-provider.mjs';
import { createCityTileBaker } from './lib/city-tile-baker.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SERVED_ROOTS = [resolve(repoRoot, 'demo'), resolve(repoRoot, 'website/station-3d/dist')];
const args = process.argv.slice(2);
const arg = (name, fallback = null) => {
    const idx = args.indexOf(name);
    return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : fallback;
};

if (args.includes('--help') || args.includes('-h')) {
    console.log(`Usage: node tools/serve-demo.mjs [options]
  --port N               Port on 127.0.0.1 (default 4173)
  --baked-dir DIR        Serve baked city directory at /baked/
  --bake-api URL         Enable on-demand S3T1/LMD1 tile baking from this geodata API into --baked-dir
  --massing-api URL      Optional separate base URL for MST1 massing tiles (defaults to --bake-api)
  --massing-release ID   Optional MST1 massing release ID
  --terrain-source KEY   Optional terrain source key (default best-available)
  --buildings SOURCE     auto | overture | lod1 | massing (default auto)
  --routes-url URL       Optional GTFS routes endpoint for transit stop platforms
  --bake-concurrency N   Max concurrent on-demand tile bakes (default 3)`);
    process.exit(0);
}

const port = Number(arg('--port', 4173));
const bakedDirRaw = arg('--baked-dir', null);
const bakedDir = bakedDirRaw ? resolve(bakedDirRaw) : null;
const bakeApi = arg('--bake-api', null);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid --port');
if (bakeApi && !bakedDir) throw new Error('--bake-api requires --baked-dir as its disk cache');

const baker = bakeApi
    ? createCityTileBaker({
        apiBase: bakeApi,
        massingApiBase: arg('--massing-api', bakeApi),
        massingRelease: arg('--massing-release', null),
        buildingsMode: arg('--buildings', 'auto'),
        terrainSource: arg('--terrain-source', 'best-available'),
        outDir: bakedDir,
        routesUrl: arg('--routes-url', null),
        maxConcurrency: Number(arg('--bake-concurrency', 3)),
    })
    : null;

if (baker) {
    // Warm up massing release, facade colours, and landmark model catalog in background.
    baker.ensureInitialized().catch((err) => {
        console.error('[demo] on-demand baker init warning:', err?.message || err);
    });
}

const types = {
    '.css': 'text/css; charset=utf-8',
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.lmd1': 'application/octet-stream',
    '.mp3': 'audio/mpeg',
    '.s3t1': 'application/octet-stream',
    '.wasm': 'application/wasm',
    '.wav': 'audio/wav',
};

function sendJson(response, value, status = 200) {
    response.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0',
    });
    response.end(JSON.stringify(value));
}

function streamBakedFile(request, response, filePath, extraHeaders = {}) {
    const acceptsBr = /\bbr\b/i.test(String(request.headers['accept-encoding'] || ''));
    const brPath = `${filePath}.br`;
    if (acceptsBr && existsSync(brPath) && statSync(brPath).isFile()) {
        response.writeHead(200, {
            'Content-Type': types[extname(filePath)] || 'application/octet-stream',
            'Content-Encoding': 'br',
            'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0',
            ...extraHeaders,
        });
        createReadStream(brPath).pipe(response);
        return true;
    }
    if (existsSync(filePath) && statSync(filePath).isFile()) {
        response.writeHead(200, {
            'Content-Type': types[extname(filePath)] || 'application/octet-stream',
            'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0',
            ...extraHeaders,
        });
        createReadStream(filePath).pipe(response);
        return true;
    }
    return false;
}

function buildDynamicManifest() {
    const manifestPath = join(bakedDir, 'manifest.json');
    let base;
    if (existsSync(manifestPath)) {
        base = JSON.parse(readFileSync(manifestPath, 'utf8'));
    } else {
        base = {
            contract: 'station3d-baked-city-manifest-v1',
            version: 1,
            zoom: 16,
            tileUrlTemplate: 'tiles/{z}/{x}/{y}.s3t1',
            modelUrlTemplate: 'models/{id}/{level}.lmd1',
            models: [],
        };
    }
    const existingModels = Array.isArray(base.models) ? base.models : [];
    const seenIds = new Set(existingModels.map(m => m.id));
    const extraModels = baker ? baker.getManifestModels().filter(m => !seenIds.has(m.id)) : [];
    const mergedModels = existingModels.concat(extraModels);
    return {
        ...base,
        onDemandTiles: true,
        modelUrlTemplate: mergedModels.length > 0 ? (base.modelUrlTemplate || 'models/{id}/{level}.lmd1') : base.modelUrlTemplate,
        modelCount: mergedModels.length,
        models: mergedModels,
    };
}

const TILE_REL_RE = /^tiles\/(\d{1,2})\/(\d+)\/(\d+)\.s3t1$/;
const MODEL_REL_RE = /^models\/([a-zA-Z0-9._-]+)\/(far|coarse|fine)\.lmd1$/;

const server = createServer(async (request, response) => {
    try {
        const url = new URL(request.url, `http://${request.headers.host || 'localhost'}`);
        if (url.pathname.startsWith('/demo-api/')) {
            const payload = demoApiPayload(url);
            if (payload === null) sendJson(response, { error: 'Invalid terrain bounds' }, 400);
            else sendJson(response, payload);
            return;
        }
        if (bakedDir && url.pathname.startsWith('/baked/')) {
            const rel = url.pathname.slice('/baked/'.length);
            if (baker && rel === 'manifest.json') {
                sendJson(response, buildDynamicManifest(), 200);
                return;
            }
            const filePath = resolve(bakedDir, rel);
            if (!filePath.startsWith(`${bakedDir}/`)) {
                response.writeHead(403, { 'Cache-Control': 'no-store' });
                response.end('Forbidden');
                return;
            }
            if (streamBakedFile(request, response, filePath, baker ? { 'X-Baked-Tile': 'cache' } : {})) {
                return;
            }
            if (baker) {
                const tileMatch = TILE_REL_RE.exec(rel);
                if (tileMatch) {
                    const z = Number(tileMatch[1]);
                    const x = Number(tileMatch[2]);
                    const y = Number(tileMatch[3]);
                    const maxIdx = (1 << z) - 1;
                    if (z >= 14 && z <= 17 && x >= 0 && x <= maxIdx && y >= 0 && y <= maxIdx) {
                        try {
                            const result = await baker.bakeTile({ z, x, y });
                            if (streamBakedFile(request, response, result.filePath, {
                                'X-Baked-Tile': result.cached ? 'cache' : 'baked',
                            })) {
                                return;
                            }
                        } catch (err) {
                            console.error(`[on-demand] failed tile ${z}/${x}/${y}:`, err?.message || err);
                            sendJson(response, { error: 'Tile bake failed', detail: err?.message || String(err) }, 503);
                            return;
                        }
                    }
                }
                const modelMatch = MODEL_REL_RE.exec(rel);
                if (modelMatch) {
                    try {
                        const result = await baker.bakeModelLevel(modelMatch[1], modelMatch[2]);
                        if (result && streamBakedFile(request, response, result.filePath, {
                            'X-Baked-Model': result.cached ? 'cache' : 'baked',
                        })) {
                            return;
                        }
                    } catch (err) {
                        console.error(`[on-demand] failed model ${modelMatch[1]}/${modelMatch[2]}:`, err?.message || err);
                        sendJson(response, { error: 'Model bake failed', detail: err?.message || String(err) }, 503);
                        return;
                    }
                }
            }
            response.writeHead(404, { 'Cache-Control': 'no-store' });
            response.end('Not found');
            return;
        }
        const requested = url.pathname === '/'
            ? '/demo/index.html'
            : (url.pathname.endsWith('/') ? `${url.pathname}index.html` : url.pathname);
        const path = resolve(repoRoot, `.${requested}`);
        // Only the demo pages and the built engine are served, never the rest of the
        // checkout (its .git directory, sources or local files).
        const served = SERVED_ROOTS.some(root => path.startsWith(`${root}/`));
        if (!served || !existsSync(path) || !statSync(path).isFile()) {
            response.writeHead(404, { 'Cache-Control': 'no-store' });
            response.end('Not found');
            return;
        }
        response.writeHead(200, {
            'Content-Type': types[extname(path)] || 'application/octet-stream',
            'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0',
        });
        createReadStream(path).pipe(response);
    } catch (err) {
        if (!response.headersSent) {
            sendJson(response, { error: err?.message || 'Internal server error' }, 500);
        }
    }
});
server.listen(port, '127.0.0.1', () => {
    const mode = baker ? ` (on-demand bake → ${bakeApi})` : '';
    console.error(`[demo] http://localhost:${port}/demo/${mode}`);
});
