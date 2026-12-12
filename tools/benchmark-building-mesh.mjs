// Feed a frozen ordered list of { path, sha256 } (raw or .gz, hashes over
// expanded JSON). Repeated entries are intentional on the return journey.
// Optional output directory contains immutable parts and manifests by digest.
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { gzipSync, gunzipSync } from 'node:zlib';
import { dirname, resolve } from 'node:path';
import { indexBuildingTile } from './lib/indexed-building-provider.mjs';
import { decodeMeshBatch, meshBatches, meshPolygon } from '../website/station-3d/core/indexed-building-mesh.js';

const [list, out] = process.argv.slice(2);
const digest = data => createHash('sha256').update(data).digest('hex');
const route = JSON.parse(await readFile(list, 'utf8'));
if (!route.length) throw new Error('Empty route');
if (out) await mkdir(out, { recursive: true });
const seen = new Set();
const totals = () => ({ bytes: 0, gzip: 0, requests: 0 });
const result = {
    sequenceSha256: digest(JSON.stringify(route.map(row => row.sha256))),
    tiles: route.length, distinctBodies: new Set(route.map(row => row.sha256)).size,
    features: 0, references: 0, uniqueParts: 0, verifiedTriangles: 0,
    json: totals(), indexed: totals(), shared: totals(),
};
function charge(counter, data) {
    counter.requests++;
    counter.bytes += data.length;
    counter.gzip += gzipSync(data, { level: 3 }).length;
}

for (const { path, sha256 } of route) {
    const file = await readFile(resolve(dirname(list), path));
    const raw = path.endsWith('.gz') ? gunzipSync(file) : file;
    if (digest(raw) !== sha256) throw new Error('Source hash mismatch');
    charge(result.json, raw);
    const tile = JSON.parse(raw);
    const parts = new Map();
    const manifest = await indexBuildingTile(tile, (id, data) => parts.set(id, data));
    const body = Buffer.from(JSON.stringify(manifest));
    if (out) await writeFile(resolve(out, sha256 + '.json'), body);
    charge(result.indexed, body);
    charge(result.shared, body);
    const refs = new Map();
    result.features += tile.features.length;
    for (const [i, feature] of manifest.features.entries()) {
        const ref = feature.geometry;
        if (ref?.type !== 'IndexedMesh') continue;
        result.references++;
        refs.set(ref.id, ref);
        const packet = parts.get(ref.id);
        const [part] = await decodeMeshBatch(Uint8Array.from(packet).buffer, [ref], 0, 0);
        const polygons = tile.features[i].geometry.coordinates;
        if (part.indices.length !== polygons.length * 3) throw new Error('Triangle count changed');
        for (let j = 0; j < polygons.length; j++) {
            const ring = meshPolygon(part, j)[0];
            for (let k = 0; k < 4; k++) {
                const expected = polygons[j][0][k];
                if (ring[k].some((v, axis) => v !== expected[axis])) throw new Error('Coordinate changed');
            }
        }
        result.verifiedTriangles += polygons.length;
    }
    const fresh = [...refs.values()].filter(ref => !seen.has(ref.id));
    for (const [counter, needed] of [[result.indexed, refs.values()], [result.shared, fresh]]) {
        for (const batch of meshBatches(needed)) {
            charge(counter, Buffer.concat(batch.map(ref => parts.get(ref.id))));
        }
    }
    for (const { id } of fresh) {
        if (out) await writeFile(resolve(out, id + '.bin'), parts.get(id));
        seen.add(id);
    }
}
result.uniqueParts = seen.size;
console.log(JSON.stringify(result, null, 2));
