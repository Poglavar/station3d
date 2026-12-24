// Web Worker decoder for S3T1 baked-city tiles and LMD1 custom 3D building models:
// unpacks quantized binary buffers into GPU-ready typed arrays off the main thread.

import { buildFarGroundLod, decodeBakedCityTile } from '../core/baked-city-tile.js';
import { decodeBakedLandmarkModel } from '../core/baked-landmark-model.js';

function collectTileTransferables(decoded) {
    const buffers = new Set();
    if (decoded.heightGrid) buffers.add(decoded.heightGrid.buffer);
    for (const s of decoded.surfaces || []) {
        buffers.add(s.positions.buffer);
        buffers.add(s.normals.buffer);
        buffers.add(s.indices.buffer);
    }
    if (decoded.farGround) {
        buffers.add(decoded.farGround.positions.buffer);
        buffers.add(decoded.farGround.normals.buffer);
        buffers.add(decoded.farGround.uvs.buffer);
        buffers.add(decoded.farGround.indices.buffer);
        buffers.add(decoded.farGround.colorMap.buffer);
    }
    if (decoded.buildings) {
        buffers.add(decoded.buildings.positions.buffer);
        buffers.add(decoded.buildings.normals.buffer);
        buffers.add(decoded.buildings.indices.buffer);
        buffers.add(decoded.buildings.wall.buffer);
        buffers.add(decoded.buildings.style.buffer);
        if (decoded.buildings.color?.byteLength) buffers.add(decoded.buildings.color.buffer);
    }
    if (decoded.trees?.byteLength) buffers.add(decoded.trees.buffer);
    if (decoded.lamps?.byteLength) buffers.add(decoded.lamps.buffer);
    if (decoded.props?.byteLength) buffers.add(decoded.props.buffer);
    if (decoded.walls?.byteLength) buffers.add(decoded.walls.buffer);
    return [...buffers];
}

function collectModelTransferables(decoded) {
    const buffers = [decoded.positions.buffer, decoded.colors.buffer, decoded.indices.buffer];
    if (decoded.glass) buffers.push(decoded.glass.buffer);
    return buffers;
}

self.onmessage = ({ data: { type = 'tile', job, buffer, anchorLat, anchorLon } }) => {
    try {
        if (type === 'model') {
            const decoded = decodeBakedLandmarkModel(buffer, { anchorLat, anchorLon });
            self.postMessage({ job, decoded }, collectModelTransferables(decoded));
            return;
        }
        const decoded = decodeBakedCityTile(buffer);
        decoded.farGround = buildFarGroundLod(decoded);
        self.postMessage({ job, decoded }, collectTileTransferables(decoded));
    } catch (error) {
        self.postMessage({ job, error: error?.message || String(error) });
    }
};
