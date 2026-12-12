// A whole footprint can occur in several coarse tiles. Every published copy
// must follow detailed ownership, including while two generations overlap.
export function createFarBuildingLodIndex({ isDetailed, isDetailedTile }) {
    const byObject = new Map(), byTile = new Map();
    const previews = new Map();
    const visible = ref => !(ref.preview && byObject.has(ref.objectId))
        && !(ref.objectId != null && isDetailed(ref.objectId))
        && !(ref.nearKey != null && isDetailedTile(ref.nearKey));
    const sync = ref => ref.batch.setVisibleAt(ref.instanceId, visible(ref));
    const syncPreviews = id => previews.get(id)?.forEach(sync);
    function add(index, key, ref) {
        if (key == null) return;
        let refs = index.get(key);
        if (!refs) { refs = new Set(); index.set(key, refs); }
        refs.add(ref);
    }
    function remove(index, key, ref) {
        const refs = index.get(key);
        refs?.delete(ref);
        if (refs?.size === 0) index.delete(key);
    }
    return {
        visible,
        hasObject: id => byObject.has(id),
        register(ref) {
            // Ownership may have changed during detached compilation/prewarm.
            sync(ref);
            add(ref.preview ? previews : byObject, ref.objectId, ref);
            add(byTile, ref.nearKey, ref);
            if (!ref.preview) syncPreviews(ref.objectId);
        },
        unregister(ref) {
            // Retiring a predecessor must not remove its successor or neighbor.
            remove(ref.preview ? previews : byObject, ref.objectId, ref);
            remove(byTile, ref.nearKey, ref);
            if (!ref.preview) syncPreviews(ref.objectId);
        },
        syncObject(objectId) {
            for (const ref of byObject.get(objectId) || []) sync(ref);
            syncPreviews(objectId);
        },
        syncTile(tileKey) { for (const ref of byTile.get(tileKey) || []) sync(ref); },
        clear() { byObject.clear(); byTile.clear(); previews.clear(); },
    };
}
