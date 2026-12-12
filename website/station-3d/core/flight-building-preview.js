import { buildingPipelineForFeature, PIPELINE_MESH } from './building-pipeline.js';
import { isProposalBuildingFeature } from './proposal-building-features.js';

// Bound both the scan in the near queue and the extra Worker/upload work.
// The horizon compiler extrudes outer rings only. Never fill a courtyard
// or make one part of a collection stand for the whole building.
export function flightBuildingPreview(features, { unavailable, owns, foundationY, absoluteY }) {
    const rows = [], seen = new Set();
    for (let i = 0; i < Math.min(features.length, 128); i++) {
        const feature = features[i], p = feature?.properties, id = p?.object_id;
        if (id == null || id === '' || seen.has(id) || p.geometry_kind !== 'mesh'
            || buildingPipelineForFeature(p) !== PIPELINE_MESH
            || p.__proposalTrackDemolished || isProposalBuildingFeature(feature)
            || !Number.isFinite(p.z_min) || !Number.isFinite(p.eave_height_m)
            || p.eave_height_m < 5 || p.eave_low_confidence || unavailable(id, feature)) continue;
        const geometry = p.footprint;
        const rings = geometry?.type === 'Polygon' ? geometry.coordinates
            : geometry?.type === 'MultiPolygon' && geometry.coordinates?.length === 1
                ? geometry.coordinates[0] : null;
        const ring = rings?.[0];
        if (rings?.length !== 1 || !Array.isArray(ring) || ring.length < 4 || ring.length > 48
            || !ring.every(point => Array.isArray(point) && Number.isFinite(point[0]) && Number.isFinite(point[1]))
            || ring[0][0] !== ring.at(-1)[0] || ring[0][1] !== ring.at(-1)[1]
            || !owns(geometry)) continue;
        seen.add(id);
        rows.push({ feature: { geometry, properties: p }, farHeight: p.eave_height_m });
    }
    const result = [];
    for (const row of rows.sort((a, b) => b.farHeight - a.farHeight).slice(0, 16)) {
        const baseY = absoluteY(row.feature.properties.z_min);
        const groundY = foundationY(row.feature.geometry);
        // Use the same surveyed base as detail. Reject a missing datum
        // or a site where a prism without the detailed skirt could float.
        if (Number.isFinite(baseY) && Number.isFinite(groundY)
            && baseY - groundY <= 0.5 && groundY - baseY <= 2) result.push({ ...row, baseY });
    }
    return result;
}
