// Private worker storage. The origin shares one budget across sessions,
// tabs and providers. Only a fresh manifest can name a packet for reuse.
import { decodeMeshBatch } from './indexed-building-mesh.js';

const VERSION = 1;
const MAX_BYTES = 128 * 1024 * 1024;
const MAX_RECORDS = 4096;
const MAX_PENDING = 40 * 1024 * 1024;
const sha = async bytes => new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));

// Keep the verified triangle packet separate from the optional projection.
// Bind the latter to the source ID, coordinate origin and bounds. Another
// origin can reuse the packet but must project into its own local frame.
export async function packBuildingPart(part, ref) {
    const packet = part.vertices.buffer.slice(0);
    const projection = new Float64Array(10 + part.local.length);
    const source = new Uint8Array(projection.buffer, 0, 32);
    for (let i = 0; i < 32; i++) source[i] = parseInt(ref.id.slice(2 * i, 2 * i + 2), 16);
    projection.set([part.anchorLat, part.anchorLon, ...part.bounds[0], ...part.bounds[1]], 4);
    projection.set(part.local, 10);
    const checksum = await sha(projection);
    return { version: VERSION, packet, projection, checksum };
}

export async function restoreBuildingPart(record, ref, lat, lon) {
    if (record?.version !== VERSION || !(record.packet instanceof ArrayBuffer)
        || record.packet.byteLength !== ref.bytes) return null;
    const { packet, projection, checksum } = record;
    let cached = null;
    if (projection instanceof Float64Array && projection[4] === lat && projection[5] === lon
        && projection.byteLength <= ref.bytes + 80 && projection.byteOffset === 0
        && projection.buffer.byteLength === projection.byteLength && projection.length >= 10
        && checksum instanceof Uint8Array && checksum.length === 32
        && new Uint8Array(projection.buffer, 0, 32).every((b, i) => b === parseInt(ref.id.slice(2 * i, 2 * i + 2), 16))
        && (await sha(projection)).every((b, i) => b === checksum[i])) {
        cached = projection;
    }
    // Always check the canonical packet against the *current* provider ID.
    // A corrupt record is a local miss, never a reason to downgrade a source.
    try {
        return (await decodeMeshBatch(packet, [ref], lat, lon, cached))[0];
    } catch {
        return null;
    }
}

export function pruneBuildingParts(previous, additions, limit = MAX_BYTES, count = MAX_RECORDS) {
    const byId = new Map(previous.map(row => [row.id, row]));
    for (const row of additions) byId.set(row.id, row);
    const oldest = [...byId.values()].sort((a, b) => a.used - b.used);
    let bytes = oldest.reduce((n, row) => n + row.bytes, 0);
    let i = 0;
    while (i < oldest.length && (bytes > limit || oldest.length - i > count)) {
        bytes -= oldest[i++].bytes;
    }
    return oldest.slice(0, i).map(row => row.id);
}

function openDatabase() {
    return new Promise((resolve, reject) => {
        const request = indexedDB.open('station3d-building-parts', 1);
        // A blocked or stalled open must release pending snapshots even if
        // the browser never delivers another database event.
        let abandoned = false;
        const abandon = () => {
            abandoned = true;
            clearTimeout(timer);
            resolve(null);
        };
        const timer = setTimeout(abandon, 1000);
        request.onblocked = abandon;
        request.onupgradeneeded = () => {
            request.result.createObjectStore('parts');
            request.result.createObjectStore('sizes', { keyPath: 'id' });
        };
        request.onerror = () => {
            clearTimeout(timer);
            reject(request.error);
        };
        request.onsuccess = () => {
            clearTimeout(timer);
            const db = request.result;
            if (abandoned) return db.close();
            db.onversionchange = () => db.close();
            resolve(db);
        };
    });
}

// Never await a database write on the network/decode path. The sizes and
// large values change in one transaction so concurrent tabs cannot each
// spend the entire budget. No scan of the binary values during eviction.
function write(db, rows) {
    return new Promise((resolve, reject) => {
        const tx = db.transaction(['parts','sizes'], 'readwrite');
        tx.oncomplete = resolve;
        tx.onabort = () => reject(tx.error);
        const sizes = tx.objectStore('sizes'), parts = tx.objectStore('parts');
        const prior = sizes.getAll();
        prior.onsuccess = () => {
            const now = Date.now();
            const updates = rows.map(({id,record}) => ({ id, used: now,
                bytes: record.packet.byteLength + record.projection.byteLength + record.checksum.byteLength }));
            for (const { id, record } of rows) parts.put(record, id);
            for (const entry of updates) sizes.put(entry);
            for (const id of pruneBuildingParts(prior.result, updates)) {
                parts.delete(id);
                sizes.delete(id);
            }
        };
    });
}

function read(db, refs) {
    return new Promise((resolve, reject) => {
        const tx = db.transaction(['parts','sizes'], 'readwrite');
        const sizes = tx.objectStore('sizes'), parts = tx.objectStore('parts');
        const records = [];
        tx.oncomplete = () => resolve(records);
        tx.onabort = () => reject(tx.error);
        const now = Date.now();
        refs.forEach(({id}, i) => {
            const meta = sizes.get(id);
            meta.onsuccess = () => {
                if (!meta.result) return;
                const request = parts.get(id);
                request.onsuccess = () => { records[i] = request.result; };
                sizes.put({ ...meta.result, used: now });
            };
        });
    });
}

export function createBuildingPartStore() {
    let pending = 0, unavailable = false;
    const database = openDatabase().catch(() => null).then(db => {
        if (!db) unavailable = true;
        return db;
    });
    return {
        async lookup(refs, lat, lon) {
            if (unavailable) return [];
            try {
                const db = await database;
                if (!db) return [];
                const rows = await read(db, refs);
                return await Promise.all(refs.map((ref, i) => restoreBuildingPart(rows[i], ref, lat, lon)));
            } catch {
                unavailable = true;
                return [];
            }
        },
        save(refs, parts) {
            if (unavailable) return;
            const size = parts.reduce((n, p) => n + p.vertices.buffer.byteLength + p.local.byteLength + 112, 0);
            if (pending + size > MAX_PENDING) return;
            pending += size;
            // Snapshot before postMessage detaches both of the live buffers.
            Promise.all(parts.map(async (part, i) => ({
                id: refs[i].id, record: await packBuildingPart(part, refs[i]),
            }))).then(async rows => {
                const db = await database;
                if (db) await write(db, rows);
            }).catch(() => { unavailable = true; }).finally(() => { pending -= size; });
        },
    };
}
