// A comparison must serve one complete local build. Fingerprint it before
// navigation and check the bytes of each request, including lazy chunks.
import { readFileSync } from 'node:fs';
import { fingerprintDirectory, replayContentType, resolvePublicFile, sha256 } from './perf-replay-server.mjs';

const vendorPath = /\/vendor\/station-?3d(?:-[a-z0-9_-]+)?\/(.*)$/i;
const required = ['loader.js', 'index.js'];

export async function createProbeEngine(root) {
    const { hash, entries } = await fingerprintDirectory(root);
    const files = new Map(entries.map(entry => [entry.file, entry.hash]));
    for (const file of required) {
        if (!files.has(file)) throw new Error(`--engine-dist lacks ${file}`);
    }
    const served = new Set(), rejected = new Set();
    return {
        matches: url => vendorPath.test(url.pathname),
        async serve(route) {
            const pathname = new URL(route.request().url()).pathname;
            const [, relative] = vendorPath.exec(pathname);
            try {
                const file = decodeURIComponent(relative);
                if (!files.has(file)) throw new Error('missing from build');
                const body = readFileSync(resolvePublicFile(root, relative));
                if (sha256(body) !== files.get(file)) throw new Error('changed during run');
                await route.fulfill({ status: 200, contentType: replayContentType(file), body });
                served.add(file);
            } catch (error) {
                rejected.add(relative);
                await route.abort('failed');
                throw new Error(`--engine-dist rejected ${relative}: ${error.message}`);
            }
        },
        verify() {
            if (rejected.size) throw new Error(`--engine-dist rejected requests: ${[...rejected].join(', ')}`);
            const missing = required.filter(file => !served.has(file));
            if (missing.length) throw new Error(`--engine-dist never served ${missing.join(', ')}`);
        },
        receipt() {
            return { sha256: hash, served: [...served].sort(), rejected: [...rejected].sort() };
        },
    };
}
