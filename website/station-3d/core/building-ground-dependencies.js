// Exact scalar inputs used by surveyed-building foundations. A terrain tile
// publication need not reconstruct its buildings when those inputs are equal.
// Typed chunks have a session-wide ceiling; an incomplete capture never proves
// reuse. No terrain snapshots, meshes or source payloads are retained here.
const STRIDE = 5; // query kind, foundation top, x, z, result
const FOOTPRINT_BASE = 2; // x and z hold the feature and polygon indices
// Match the skirt builder's Number()/finite guard, including null versus NaN.
const canonical = value => Number.isFinite(Number(value)) ? Number(value) : NaN;

export function createBuildingGroundDependencyCache({
    maxSamples = 262144, chunkSamples = 128, checksPerStep = 16,
} = {}) {
    for (const value of [maxSamples, chunkSamples, checksPerStep]) {
        if (!Number.isSafeInteger(value) || value < 1) throw new TypeError('Invalid ground dependency limit');
    }
    const entries = new Map();
    let allocatedSamples = 0, peakSamples = 0, retainedChecks = 0, changedChecks = 0;
    let refreshedFoundations = 0, refreshedTiles = 0, verifiedFoundations = 0;
    let retainedMixedTiles = 0, mixedSharedChanges = 0;

    // Independent chains let interleaved jobs append without assuming that
    // their samples are contiguous. Small chains share the same session cap.
    function chain(size) {
        return { chunks: [], count: 0, capacity: 0, valid: true, size, binding: undefined };
    }

    function recorder(entry, samples) {
        return {
            set binding(value) { samples.binding = value; },
            record(kind, top, x, z, value) {
                if (!entry.valid || !samples.valid || samples.sealed) return value;
                const { size } = samples;
                if (samples.count === samples.capacity) {
                    if (allocatedSamples + size > maxSamples) {
                        release(entry.sealed ? samples : entry);
                        return value;
                    }
                    samples.chunks.push(new Float64Array(size * STRIDE));
                    samples.capacity += size;
                    allocatedSamples += size;
                    peakSamples = Math.max(peakSamples, allocatedSamples);
                }
                const chunk = samples.chunks[Math.floor(samples.count / size)];
                const offset = (samples.count++ % size) * STRIDE;
                chunk[offset] = kind; chunk[offset + 1] = top;
                chunk[offset + 2] = x; chunk[offset + 3] = z;
                chunk[offset + 4] = canonical(value);
                return value;
            },
        };
    }

    function release(entry) {
        if (entry.foundations) {
            for (const owner of entry.foundations.values()) release(owner);
            entry.foundations.clear();
        }
        allocatedSamples -= entry.capacity;
        entry.capacity = 0;
        entry.chunks.length = 0;
        entry.count = 0;
        entry.valid = false;
    }
    function remove(key) {
        const entry = entries.get(key);
        if (!entry) return;
        release(entry);
        entries.delete(key);
    }

    function* matches(samples, options, current, progress) {
        for (let index = 0; index < samples.count; index++) {
            if (progress.checked && progress.checked % checksPerStep === 0) {
                yield { phase: 'building-ground-dependencies', checked: progress.checked };
                if (!current()) return null;
            }
            progress.checked++;
            const chunk = samples.chunks[Math.floor(index / samples.size)];
            const offset = (index % samples.size) * STRIDE;
            const x = chunk[offset + 2], z = chunk[offset + 3];
            if (chunk[offset] === FOOTPRINT_BASE) {
                // A missing datum must never compare equal to sea level.
                const height = options.sampleFootprint?.(x, z);
                if (!Object.is(height, chunk[offset + 4])) return false;
                // Each query walks a ring, unlike a point sample.
                yield { phase: 'building-footprint-base', checked: progress.checked };
                if (!current()) return null;
                continue;
            }
            const value = chunk[offset] === 0
                ? options.sampleGround(x, z, chunk[offset + 1]) : options.sampleRoof(x, z);
            if (!Object.is(canonical(value), chunk[offset + 4])) return false;
        }
        return true;
    }
    return {
        begin(key) {
            remove(key);
            const entry = { ...chain(chunkSamples), sealed: false, foundations: new Map() };
            entries.set(key, entry);
            const shared = recorder(entry, entry);
            return {
                record: shared.record,
                recordFootprint(index, polygon, height) {
                    if (entry.sealed || !entry.valid) return;
                    if (!Number.isSafeInteger(index) || !Number.isSafeInteger(polygon)
                        || !Number.isFinite(height)) return release(entry);
                    entry.hasFootprint = true;
                    shared.record(FOOTPRINT_BASE, 0, index, polygon, height);
                },
                foundation(index) {
                    if (!entry.valid || entry.sealed) return shared;
                    if (entry.foundations.has(index)) {
                        release(entry);
                        return shared;
                    }
                    const owner = chain(Math.min(32, chunkSamples));
                    entry.foundations.set(index, owner);
                    return recorder(entry, owner);
                },
                seal() {
                    if (!entry.valid) return;
                    for (const [index, owner] of entry.foundations) {
                        if (!owner.count) entry.foundations.delete(index);
                        owner.sealed = true;
                    }
                    entry.sealed = true;
                },
                discard() { if (entries.get(key) === entry) remove(key); },
            };
        },
        has: key => entries.get(key)?.valid === true && entries.get(key)?.sealed === true,
        *checkSteps(key, options) {
            const { isCurrent = () => true, prepareFoundation, commitFoundations } = options;
            const entry = entries.get(key);
            if (!entry?.valid || !entry.sealed) return false;
            const current = () => entries.get(key) === entry && entry.valid && isCurrent();
            if (!current()) return null;
            const progress = { checked: 0 };
            const same = yield* matches(entry, options, current, progress);
            if (!current()) return null;
            if (!same) {
                changedChecks++;
                if (entry.hasFootprint) mixedSharedChanges++;
                return false;
            }
            const changes = [], updates = [];
            try {
                for (const [index, owner] of entry.foundations) {
                    const equal = yield* matches(owner, options, current, progress);
                    if (!current()) return null;
                    if (equal) continue;
                    if (!changes.length) changedChecks++;
                    // Bound the final synchronous handoff. Unidentified parts
                    // and larger edits retain the normal tile replacement.
                    if (!prepareFoundation || !commitFoundations || owner.binding === undefined
                        || changes.length >= 64) return false;
                    const next = chain(owner.size);
                    changes.push({ index, owner, next });
                    const preparation = prepareFoundation(index, owner.binding, recorder(entry, next));
                    let step;
                    try {
                        while (!(step = preparation.next()).done) {
                            yield step.value;
                            if (!current()) return null;
                        }
                    } finally {
                        if (!step?.done) preparation.return?.();
                    }
                    const update = step.value;
                    if (!current()) return null;
                    if (update == null || !next.valid || !next.count || next.binding === undefined) return false;
                    next.sealed = true;
                    updates.push(update);
                }
                if (!current()) return null;
                if (changes.length) {
                    if (!commitFoundations(updates)) return false;
                    for (const { index, owner, next } of changes) {
                        entry.foundations.set(index, next);
                        release(owner);
                    }
                    refreshedTiles++;
                    refreshedFoundations += changes.length;
                    changes.length = 0;
                } else retainedChecks++;
                if (entry.hasFootprint) retainedMixedTiles++;
                verifiedFoundations += entry.foundations.size - updates.length;
                return true;
            } finally {
                for (const { next } of changes) release(next);
            }
        },
        delete: remove,
        clear() {
            for (const entry of entries.values()) release(entry);
            entries.clear();
            peakSamples = 0; retainedChecks = 0; changedChecks = 0;
            refreshedTiles = 0; refreshedFoundations = 0; verifiedFoundations = 0;
            retainedMixedTiles = 0; mixedSharedChanges = 0;
        },
        snapshot: () => ({ tiles: entries.size, bytes: allocatedSamples * STRIDE * 8,
            peakBytes: peakSamples * STRIDE * 8, maxBytes: maxSamples * STRIDE * 8,
            refreshedTiles, refreshedFoundations, verifiedFoundations, retainedMixedTiles, mixedSharedChanges,
            retainedChecks, changedChecks }),
    };
}
