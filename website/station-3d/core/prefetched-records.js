// Pure proposal-startup policies: reuse caller-provided records before I/O,
// and keep Zagreb's GDI-specific building carve out of other city adapters.

export async function loadRecordsById(ids, prefetchedRecords, fetchById) {
    const prefetched = new Map();
    for (const entry of prefetchedRecords || []) {
        if (entry?.id == null || entry?.record == null) continue;
        prefetched.set(String(entry.id), entry.record);
    }
    return Promise.all((ids || []).map((id) => {
        const key = String(id);
        return prefetched.has(key) ? prefetched.get(key) : fetchById(id);
    }));
}

// `legacyBuildingCarves` is the world profile's setting: true loads the carves,
// false or null does not, and undefined (not configured) keeps the city-id rule.
export function shouldLoadLegacyGdiCarves(cityId, legacyBuildingCarves) {
    if (legacyBuildingCarves === true) return true;
    if (legacyBuildingCarves === false || legacyBuildingCarves === null) return false;
    if (legacyBuildingCarves !== undefined) {
        throw new TypeError(`worldProfile.legacyBuildingCarves must be true, false or null; got ${typeof legacyBuildingCarves} ${String(legacyBuildingCarves)}`);
    }
    return String(cityId || '').trim().toLowerCase() === 'zagreb';
}
