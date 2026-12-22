// Serves the standalone demo and a tiny deterministic provider fixture without caching.
import { createReadStream, existsSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, extname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { demoApiPayload } from './lib/demo-provider.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const portIndex = process.argv.indexOf('--port');
const bakedIndex = process.argv.indexOf('--baked-dir');
if (process.argv.includes('--help') || process.argv.includes('-h')) {
    console.log('Usage: pnpm run demo:serve [--port 4173] [--baked-dir DIR]');
    process.exit(0);
}
const port = Number(portIndex >= 0 ? process.argv[portIndex + 1] : 4173);
const bakedDir = bakedIndex >= 0 ? resolve(process.argv[bakedIndex + 1]) : null;
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid --port');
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

const server = createServer((request, response) => {
    const url = new URL(request.url, `http://${request.headers.host || 'localhost'}`);
    if (url.pathname.startsWith('/demo-api/')) {
        const payload = demoApiPayload(url);
        if (payload === null) sendJson(response, { error: 'Invalid terrain bounds' }, 400);
        else sendJson(response, payload);
        return;
    }
    if (bakedDir && url.pathname.startsWith('/baked/')) {
        const rel = url.pathname.slice('/baked/'.length);
        const filePath = resolve(bakedDir, rel);
        if (!filePath.startsWith(`${bakedDir}/`)) {
            response.writeHead(403, { 'Cache-Control': 'no-store' });
            response.end('Forbidden');
            return;
        }
        const acceptsBr = /\bbr\b/i.test(String(request.headers['accept-encoding'] || ''));
        const brPath = `${filePath}.br`;
        if (acceptsBr && existsSync(brPath) && statSync(brPath).isFile()) {
            response.writeHead(200, {
                'Content-Type': types[extname(filePath)] || 'application/octet-stream',
                'Content-Encoding': 'br',
                'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0',
            });
            createReadStream(brPath).pipe(response);
            return;
        }
        if (existsSync(filePath) && statSync(filePath).isFile()) {
            response.writeHead(200, {
                'Content-Type': types[extname(filePath)] || 'application/octet-stream',
                'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0',
            });
            createReadStream(filePath).pipe(response);
            return;
        }
        response.writeHead(404, { 'Cache-Control': 'no-store' });
        response.end('Not found');
        return;
    }
    const requested = url.pathname === '/'
        ? '/demo/index.html'
        : (url.pathname.endsWith('/') ? `${url.pathname}index.html` : url.pathname);
    const path = resolve(repoRoot, `.${requested}`);
    if (!path.startsWith(`${repoRoot}/`) || !existsSync(path) || !statSync(path).isFile()) {
        response.writeHead(404, { 'Cache-Control': 'no-store' });
        response.end('Not found');
        return;
    }
    response.writeHead(200, {
        'Content-Type': types[extname(path)] || 'application/octet-stream',
        'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0',
    });
    createReadStream(path).pipe(response);
});
server.listen(port, '127.0.0.1', () => {
    console.error(`[demo] http://localhost:${port}/demo/`);
});
