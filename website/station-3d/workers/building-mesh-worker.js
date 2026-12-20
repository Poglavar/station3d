import { decodeMeshBatch } from '../core/indexed-building-mesh.js';
import { createBuildingPartStore } from '../core/building-part-store.js';

const store = createBuildingPartStore();

self.onmessage = async ({ data: { job, buffer, refs, anchorLat, anchorLon } }) => {
    try {
        const parts = buffer
            ? await decodeMeshBatch(buffer, refs, anchorLat, anchorLon)
            : await store.lookup(refs, anchorLat, anchorLon);
        if (buffer) store.save(refs, parts);
        self.postMessage({ job, parts }, parts.flatMap(part => part ? [part.vertices.buffer, part.local.buffer] : []));
    } catch (error) {
        self.postMessage({ job, error: error.message });
    }
};
