// Web Worker decoder for S3T1 baked-city tiles and LMD1 custom 3D building models:
// unpacks quantized binary buffers, builds far-LOD meshes, CSR spatial collision
// grids, and minimap bitmaps completely off the main thread. Also loads and builds the
// traffic network of an area (core/local-traffic-network.js).

import {
    buildBakedTileSpatialIndex,
    buildFarGroundLod,
    buildTileMinimapPixels,
    computeBuildingFacadeAttributes,
    conformTramSurfacesToGround,
    decodeBakedCityTile,
} from '../core/baked-city-tile.js';
import { buildLocalTrafficNetwork, takeApart } from '../core/local-traffic-network.js';
import {
    buildLandmarkCollisionData,
    decodeBakedLandmarkModel,
} from '../core/baked-landmark-model.js';

function addSpatialIndexTransferables(buffers, spatialIndex) {
    if (!spatialIndex) return;
    for (const grid of [spatialIndex.wallGrid, spatialIndex.roofGrid, spatialIndex.groundGrid]) {
        if (!grid) continue;
        if (grid.offsets?.byteLength) buffers.add(grid.offsets.buffer);
        if (grid.entries?.byteLength) buffers.add(grid.entries.buffer);
    }
}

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
    if (decoded.minimap?.pixels?.byteLength) {
        buffers.add(decoded.minimap.pixels.buffer);
    }
    addSpatialIndexTransferables(buffers, decoded.spatialIndex);
    if (decoded.buildings) {
        buffers.add(decoded.buildings.positions.buffer);
        buffers.add(decoded.buildings.normals.buffer);
        buffers.add(decoded.buildings.indices.buffer);
        buffers.add(decoded.buildings.wall.buffer);
        buffers.add(decoded.buildings.style.buffer);
        if (decoded.buildings.color?.byteLength) buffers.add(decoded.buildings.color.buffer);
    }
    if (decoded.shells) {
        buffers.add(decoded.shells.positions.buffer);
        buffers.add(decoded.shells.normals.buffer);
        buffers.add(decoded.shells.indices.buffer);
        if (decoded.shells.wall?.byteLength) buffers.add(decoded.shells.wall.buffer);
        if (decoded.shells.style?.byteLength) buffers.add(decoded.shells.style.buffer);
        if (decoded.shells.color?.byteLength) buffers.add(decoded.shells.color.buffer);
    }
    if (decoded.trees?.byteLength) buffers.add(decoded.trees.buffer);
    if (decoded.lamps?.byteLength) buffers.add(decoded.lamps.buffer);
    if (decoded.props?.byteLength) buffers.add(decoded.props.buffer);
    if (decoded.walls?.byteLength) buffers.add(decoded.walls.buffer);
    if (decoded.provenance) {
        for (const rw of decoded.provenance.railWays || []) {
            if (rw.polyline?.byteLength) buffers.add(rw.polyline.buffer);
        }
        for (const tb of decoded.provenance.tunnelBores || []) {
            for (const m of tb.members || []) {
                if (m.polyline?.byteLength) buffers.add(m.polyline.buffer);
            }
            for (const r of tb.rings || []) {
                if (r.markerIndices?.byteLength) buffers.add(r.markerIndices.buffer);
            }
        }
        for (const cap of decoded.provenance.portalCaps || []) {
            if (cap.positions?.byteLength) buffers.add(cap.positions.buffer);
            if (cap.normals?.byteLength) buffers.add(cap.normals.buffer);
            if (cap.indices?.byteLength) buffers.add(cap.indices.buffer);
            if (cap.walls?.byteLength) buffers.add(cap.walls.buffer);
        }
    }
    return [...buffers];
}

function collectModelTransferables(decoded) {
    const buffers = new Set([decoded.positions.buffer, decoded.colors.buffer, decoded.indices.buffer]);
    if (decoded.glass) buffers.add(decoded.glass.buffer);
    if (decoded.collisionData) {
        if (decoded.collisionData.walls?.byteLength) buffers.add(decoded.collisionData.walls.buffer);
        addSpatialIndexTransferables(buffers, decoded.collisionData.spatialIndex);
    }
    return [...buffers];
}

async function buildTrafficNetwork({ job, roadsUrl, topologyUrl, anchorLat, anchorLon, centre }) {
    const json = async (url) => {
        const response = await fetch(url);
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        return response.json();
    };
    const [roads, topology] = await Promise.all([
        json(roadsUrl),
        topologyUrl ? json(topologyUrl).catch(() => null) : null,
    ]);
    const network = buildLocalTrafficNetwork({ roads, topology, anchorLon, anchorLat, centre });
    if (!network) {
        self.postMessage({ job, decoded: null });
        return;
    }
    const { frame, portions } = takeApart(network);
    for (const portion of portions) self.postMessage({ job, portion });
    self.postMessage({ job, decoded: frame });
}

self.onmessage = (event) => {
    if (event.data.type === 'traffic-network') {
        buildTrafficNetwork(event.data)
            .catch(error => self.postMessage({ job: event.data.job, error: error?.message || String(error) }));
        return;
    }
    decodeBuffer(event);
};

const decodeBuffer = ({ data: { type = 'tile', job, buffer, anchorLat, anchorLon, needCollision = false, stonePaved = false } }) => {
    try {
        if (type === 'model') {
            const decoded = decodeBakedLandmarkModel(buffer, { anchorLat, anchorLon });
            if (decoded.detail === 'coarse' || decoded.detail === 'far' || needCollision) {
                decoded.collisionData = buildLandmarkCollisionData(decoded);
            }
            self.postMessage({ job, decoded }, collectModelTransferables(decoded));
            return;
        }
        const decoded = decodeBakedCityTile(buffer, { anchorLat, anchorLon });
        if (decoded.shells?.positions?.length && decoded.shells?.indices?.length && decoded.shells?.ranges?.length) {
            const { wall, style } = computeBuildingFacadeAttributes({
                positions: decoded.shells.positions,
                indices: decoded.shells.indices,
                features: decoded.shells.ranges,
            });
            decoded.shells.wall = wall;
            decoded.shells.style = style;
        }
        decoded.farGround = buildFarGroundLod(decoded, { stonePaved });
        decoded.spatialIndex = buildBakedTileSpatialIndex(decoded);
        conformTramSurfacesToGround({
            surfaces: decoded.surfaces,
            spanX: decoded.spanX,
            spanZ: decoded.spanZ,
        });
        decoded.minimap = buildTileMinimapPixels(decoded);
        self.postMessage({ job, decoded }, collectTileTransferables(decoded));
    } catch (error) {
        self.postMessage({ job, error: error?.message || String(error) });
    }
};
