import { getApiBase } from './api.js';
import { meshBatches, meshGeometry } from './indexed-building-mesh.js';

// A busy worker, cancelled response body or temporary outage says nothing
// about whether the provider understands this format. A single slow packet
// must not turn every subsequent tile into a large inline JSON download.
function transientReadFailure(error) {
    const status = error?.status;
    return error?.name === 'TimeoutError' || error?.name === 'AbortError'
        || error?.name === 'TypeError' // fetch rejects with TypeError on a network failure
        || status === 408 || status === 429 || status >= 500;
}

function createDecoder(anchorLat, anchorLon) {
    let worker, sequence = 0;
    const jobs = new Map();
    function stop(error) {
        worker?.terminate();
        worker = null;
        for (const job of jobs.values()) job.reject(error);
        jobs.clear();
    }
    function decode(buffer, refs, signal) {
        if (!worker) {
            worker = new Worker(globalThis.__station3DAssetConfig?.buildingMeshWorkerUrl
                || new URL('../workers/building-mesh-worker.js', import.meta.url), { type: 'module' });
            worker.onmessage = ({ data: { job, error, parts } }) => {
                const pending = jobs.get(job);
                if (error) pending?.reject(new Error(error));
                else pending?.resolve(parts);
            };
            worker.onerror = worker.onmessageerror = () => stop(new Error('Building worker failed'));
        }
        const job = ++sequence;
        const onAbort = () => jobs.get(job)?.reject(signal.reason);
        return new Promise((resolve, reject) => {
            jobs.set(job, { resolve, reject });
            signal.addEventListener('abort', onAbort, { once: true });
            worker.postMessage({ job, buffer, refs, anchorLat, anchorLon }, buffer ? [buffer] : []);
        }).finally(() => {
            jobs.delete(job);
            signal.removeEventListener('abort', onAbort);
        });
    }
    return { decode, stop, lookup: (refs, signal) => decode(null, refs, signal) };
}

// Content-Length may be compressed. Enforce the manifest's expanded byte
// budget while reading, before transferring ownership to the decoder.
async function readPacketBytes(response, expected) {
    const bytes = new Uint8Array(expected);
    const reader = response.body.getReader();
    let offset = 0;
    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (offset + value.length > expected) {
                await reader.cancel();
                throw new Error('Oversized building batch');
            }
            bytes.set(value, offset);
            offset += value.length;
        }
    } finally {
        reader.releaseLock();
    }
    if (offset !== expected) throw new Error('Incomplete building batch');
    return bytes.buffer;
}

// One instance per detailed source, shared by every subscriber. Manifest and
// part reads occupy the same granted request slot in sequence. Never wait for
// another grant while holding one (even a one-slot scheduler must progress).
export function createBuildingMeshLoader({
    key, anchorLat, anchorLon, sourceSignal, requestTimeoutMs = 12000,
    fetchParts, decoder, maxBytes = 96 * 1024 * 1024,
}) {
    if (!key.endsWith('&format=indexed-v1')) return null;
    fetchParts ??= globalThis.fetch;
    decoder ??= createDecoder(anchorLat, anchorLon);
    const endpoint = getApiBase() + '/buildings-mesh/parts?ids=';
    const cache = new Map(), pending = new Map();
    let bytes = 0, closed = false, lookup = decoder.lookup;

    function remember(id, part) {
        cache.set(id, part);
        bytes += part.vertices.buffer.byteLength + part.local.buffer.byteLength;
        while (bytes > maxBytes || cache.size > 4096) {
            const oldest = cache.keys().next().value;
            const evicted = cache.get(oldest);
            bytes -= evicted.vertices.buffer.byteLength + evicted.local.buffer.byteLength;
            cache.delete(oldest);
        }
    }

    async function read(batch) {
        const { refs, controller } = batch;
        const signals = [controller.signal, AbortSignal.timeout(requestTimeoutMs)];
        if (sourceSignal) signals.push(sourceSignal);
        const signal = AbortSignal.any(signals);
        signal.throwIfAborted();
        let parts = [];
        if (lookup) {
            // Storage is optional. Do not spend a normal transfer deadline
            // waiting on a blocked database, or retry a stalled store on
            // every batch. Keep partial hits in their original positions.
            const deadline = AbortSignal.timeout(180);
            const readSignal = AbortSignal.any([signal, deadline]);
            try {
                parts = await lookup(refs, readSignal);
            } catch {
                signal.throwIfAborted();
                lookup = null;
            }
        }
        signal.throwIfAborted();
        const missing = refs.filter((ref, i) => !parts[i]);
        if (missing.length) {
            const ids = missing.map(ref => ref.id).join(',');
            const response = await fetchParts(endpoint + ids, { signal });
            if (!response.ok) {
                throw Object.assign(new Error('Building parts HTTP ' + response.status), { status: response.status });
            }
            const buffer = await readPacketBytes(response, missing.reduce((n, ref) => n + ref.bytes, 0));
            signal.throwIfAborted();
            const decoded = await decoder.decode(buffer, missing, signal);
            let next = 0;
            for (let i = 0; i < refs.length; i++) parts[i] ??= decoded[next++];
        }
        signal.throwIfAborted();
        for (const [i, ref] of refs.entries()) remember(ref.id, parts[i]);
        return parts;
    }

    function forget(batch) {
        for (const ref of batch.refs) {
            if (pending.get(ref.id) === batch) pending.delete(ref.id);
        }
    }

    async function loadIndexed({ signal, loadLive }) {
        const data = await loadLive();
        signal.throwIfAborted();
        if (closed || data?.meshFormat !== 'indexed-v1' || !Array.isArray(data.features)
            || data.error || data.metadata?.truncated) throw new Error('Invalid indexed building manifest');
        const refs = new Map();
        for (const feature of data.features) {
            const ref = feature.geometry;
            if (ref?.type !== 'IndexedMesh') continue;
            if (!feature.properties?.material || (refs.has(ref.id) && refs.get(ref.id).bytes !== ref.bytes)) {
                throw new Error('Invalid indexed building feature');
            }
            refs.set(ref.id, ref);
        }
        if (!refs.size) return data;
        const resolved = new Map(), missing = [], batches = new Set();
        for (const ref of refs.values()) {
            const part = cache.get(ref.id);
            if (part) {
                if (part.vertices.buffer.byteLength !== ref.bytes) throw new Error('Inconsistent building part size');
                cache.delete(ref.id);
                cache.set(ref.id, part);
                resolved.set(ref.id, part);
            } else if (pending.has(ref.id)) batches.add(pending.get(ref.id));
            else missing.push(ref);
        }

        // Reserve all misses before yielding. Wait on overlapping reads only
        // after starting our own chain, so opposing tile orders cannot deadlock.
        const groups = [...meshBatches(missing)];
        let previous = Promise.resolve();
        for (const group of groups) {
            const batch = { refs: group, controller: new AbortController(), users: 0 };
            for (const ref of group) pending.set(ref.id, batch);
            batch.promise = previous.then(() => read(batch)).finally(() => forget(batch));
            // A later batch may still have a second consumer if the first
            // batch was abandoned. Propagate errors to its own waiters only.
            previous = batch.promise.catch(() => {});
            batches.add(batch);
        }
        for (const batch of batches) batch.users++;
        let cancel;
        const aborted = new Promise((_, reject) => { cancel = () => reject(signal.reason); });
        signal.addEventListener('abort', cancel, { once: true });
        try {
            await Promise.race([aborted, Promise.all([...batches].map(async batch => {
                const parts = await batch.promise;
                batch.refs.forEach((ref, i) => resolved.set(ref.id, parts[i]));
            }))]);
            signal.throwIfAborted();
            return { ...data, features: data.features.map(feature => {
                const ref = feature.geometry;
                if (ref?.type !== 'IndexedMesh') return feature;
                const part = resolved.get(ref.id);
                if (part.vertices.buffer.byteLength !== ref.bytes) throw new Error('Inconsistent building part size');
                return { ...feature, geometry: meshGeometry(part) };
            }) };
        } finally {
            signal.removeEventListener('abort', cancel);
            for (const batch of batches) {
                if (--batch.users === 0) {
                    forget(batch);
                    batch.controller.abort();
                }
            }
        }
    }

    // A provider rollout, missing packet or blocked module worker must not
    // leave a street on coarse massing. Discard the failed representation
    // and request the canonical tile in the same slot. Never mix responses.
    let inlineOnly = false;
    async function load(request) {
        const { signal, loadLive, sourceUrl } = request;
        const suffix = '&format=indexed-v1';
        const url = sourceUrl?.();
        if (!url?.endsWith(suffix)) return loadIndexed(request);
        if (!inlineOnly) {
            try {
                return await loadIndexed(request);
            } catch (error) {
                if (closed || signal.aborted || sourceSignal?.aborted) throw error;
                // Only latch the fallback on a format/packet incompatibility
                // or an unavailable worker. Concurrent successes or transient
                // failures cannot undo a previously confirmed downgrade.
                if (!transientReadFailure(error)) inlineOnly = true;
            }
        }
        signal.throwIfAborted();
        sourceSignal?.throwIfAborted();
        if (closed) throw new DOMException('Building source closed', 'AbortError');
        const plain = await loadLive(url.slice(0, -suffix.length));
        signal.throwIfAborted();
        if (closed || plain?.type !== 'FeatureCollection' || plain.error || plain.metadata?.truncated
            || plain.meshFormat != null || !Array.isArray(plain.features)
            || plain.features.some(feature => feature?.geometry?.type === 'IndexedMesh')) {
            throw new Error('Invalid inline building tile');
        }
        return plain;
    }

    load.dispose = () => {
        closed = true;
        for (const batch of pending.values()) batch.controller.abort();
        decoder.stop(new DOMException('Building source closed', 'AbortError'));
        pending.clear();
        cache.clear();
        bytes = 0;
    };
    return load;
}
