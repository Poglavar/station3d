// Web Worker decoder for S3T1 baked-city tiles: unpacks quantized binary buffers
// into GPU-ready typed arrays off the main thread and transfers ownership back.

import { decodeBakedCityTile } from '../core/baked-city-tile.js';

function collectTransferables(decoded) {
    const buffers = new Set();
    if (decoded.heightGrid) buffers.add(decoded.heightGrid.buffer);
    for (const s of decoded.surfaces || []) {
        buffers.add(s.positions.buffer);
        buffers.add(s.normals.buffer);
        buffers.add(s.indices.buffer);
    }
    if (decoded.buildings) {
        buffers.add(decoded.buildings.positions.buffer);
        buffers.add(decoded.buildings.normals.buffer);
        buffers.add(decoded.buildings.indices.buffer);
        buffers.add(decoded.buildings.wall.buffer);
        buffers.add(decoded.buildings.style.buffer);
    }
    if (decoded.trees?.byteLength) buffers.add(decoded.trees.buffer);
    if (decoded.walls?.byteLength) buffers.add(decoded.walls.buffer);
    return [...buffers];
}

self.onmessage = ({ data: { job, buffer } }) => {
    try {
        const decoded = decodeBakedCityTile(buffer);
        const transfer = collectTransferables(decoded);
        self.postMessage({ job, decoded }, transfer);
    } catch (error) {
        self.postMessage({ job, error: error?.message || String(error) });
    }
};
