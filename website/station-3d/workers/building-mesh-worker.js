import { decodeMeshBatch } from '../core/indexed-building-mesh.js';

self.onmessage = async ({ data: { job, buffer, refs, anchorLat, anchorLon } }) => {
    try {
        const parts = await decodeMeshBatch(buffer, refs, anchorLat, anchorLon);
        self.postMessage({ job, parts }, parts.flatMap(part => [part.vertices.buffer, part.local.buffer]));
    } catch (error) {
        self.postMessage({ job, error: error.message });
    }
};
