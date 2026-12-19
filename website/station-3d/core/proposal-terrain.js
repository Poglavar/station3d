// Proposal outlines can extend kilometres beyond the moving terrain. Keep
// those features out of the active queue until the terrain there changes.
// Check at most one small batch per frame, even on a full publication.
export function createProposalTerrainBacklog() {
    const waiting = new Map();
    const changed = new Set();
    let sequence = 0;
    return {
        hold(tile, feature, bounds) {
            waiting.set(feature, { tile, bounds });
        },
        publish({ bounds } = {}) {
            for (const [feature, item] of waiting) {
                const b = item.bounds;
                if (!bounds?.length || !b || bounds.some(a => b.minX <= a.maxX && b.maxX >= a.minX
                    && b.minZ <= a.maxZ && b.maxZ >= a.minZ)) changed.add(feature);
            }
        },
        nextBatch(evidence) {
            if (!changed.size) return null;
            const ready = [];
            let key;
            let checked = 0;
            for (const feature of changed) {
                const { tile } = waiting.get(feature);
                if (checked >= 8 || (checked && tile !== key)) break;
                key = tile;
                checked++;
                changed.delete(feature);
                const state = evidence(feature);
                if (state === 'pending') continue;
                waiting.delete(feature);
                if (state === 'ready') ready.push(feature);
            }
            // Never replace a sibling batch that already owns geometry.
            return ready.length ? new Map([[`${key}|terrain|${++sequence}`, ready]]) : null;
        },
        clear() {
            waiting.clear();
            changed.clear();
            sequence = 0;
        },
    };
}
