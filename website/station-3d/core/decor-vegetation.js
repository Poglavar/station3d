// The spatial index is immutable for one response. In the same window a
// source ordinal (before any terrain or corridor rejection) names exactly
// one tree or hedge module, even with duplicate IDs or coincident points.
// Only keep evidence for published instances. Rejected positions are always
// reconsidered so newly available support can bring them back.
const placements = new WeakMap();

export function vegetationStats(group) {
    return placements.get(group)?.stats ?? null;
}

export function createVegetationRefresh(group, asset, anchorLat, anchorLon, centerLat, centerLon, terrain, sampleY) {
    const last = placements.get(group);
    const previous = last && last.asset === asset && last.anchorLat === anchorLat && last.anchorLon === anchorLon
        && last.centerLat === centerLat && last.centerLon === centerLon ? last : null;
    const rows = new Map(), lanes = new Map();
    const stats = { sampled: 0, cached: 0, reused: 0, placed: 0, retained: false };
    const next = { asset, anchorLat, anchorLon, centerLat, centerLon, rows, stats };
    return {
        // Bare terrain only. A road height, mask or rail clearance is never
        // implied by receiver identity. Recheck those separately on every pass.
        probe(ordinal, x, z) {
            const old = previous?.rows.get(ordinal);
            const receiver = terrain?.receiverIdentityAtLocal?.(x, z);
            if (receiver && receiver === old?.receiver) {
                stats.cached++;
                return old;
            }
            stats.sampled++;
            const groundY = sampleY(x, z);
            return groundY === null ? null : { receiver, groundY };
        },
        accept(ordinal, probe, lane = 0) {
            const slot = lanes.get(lane) || 0;
            lanes.set(lane, slot + 1);
            const old = previous?.rows.get(ordinal);
            const reuse = old && old.lane === lane && old.groundY === probe.groundY;
            rows.set(ordinal, old === probe && old.slot === slot ? old
                : { receiver: probe.receiver, groundY: probe.groundY, lane, slot });
            stats.placed++;
            if (reuse) stats.reused++;
            return reuse ? old.slot : -1;
        },
        // Never return the active group as a detached candidate. A cancelled
        // load would dispose it. Advance its evidence only after the final
        // generation check, without a swap, prewarm or registry rebuild.
        retained() {
            if (!previous || stats.reused !== stats.placed || rows.size !== previous.rows.size) return null;
            stats.retained = true;
            Object.freeze(stats);
            return { retainVegetation() { placements.set(group, next); } };
        },
        attach(candidate) {
            Object.freeze(stats);
            placements.set(candidate, next);
            return candidate;
        },
    };
}

// Preserve compact instance order and the matching pick indices when a
// neighbour disappears. Copy the exact pair of Float32 transforms without
// decomposing them or altering buffers currently in use by the renderer.
export function copyVegetationMatrix(from, source, to, destination) {
    const src = from.instanceMatrix.array, dst = to.instanceMatrix.array;
    for (let i = 0; i < 16; i++) dst[destination * 16 + i] = src[source * 16 + i];
}
