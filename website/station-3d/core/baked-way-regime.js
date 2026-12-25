// One reading of the OSM vertical tags, shared by the elevation solver, the tile
// compiler and the traffic network: is a way at grade, on a bridge or in a tunnel?
// A negative layer alone is an open underpass or cutting, not a bored tunnel.

const NOT_A_BORE = new Set(['', 'no', 'false', 'building_passage', 'covered', 'culvert']);

function layerNumber(props) {
    const raw = props?.layer ?? props?.tags?.layer;
    if (raw === null || raw === undefined || raw === '') return null;
    const n = Number(raw);
    return Number.isFinite(n) ? n : null;
}

export function classifyWayRegime(props) {
    const tags = props?.tags || {};
    const bridge = String(props?.bridge || tags.bridge || '').toLowerCase();
    const tunnel = String(props?.tunnel || tags.tunnel || '').toLowerCase();
    const layer = layerNumber(props);
    if (!NOT_A_BORE.has(tunnel)) {
        return { regime: 'tunnel', layer: layer !== null && layer <= -1 ? Math.max(-3, Math.round(layer)) : -1 };
    }
    // Aisles of a parking deck carry a layer too, but rest on a building, not on piers.
    const aisle = String(props?.service || tags.service || '').toLowerCase() === 'parking_aisle';
    const noTunnelTag = !tunnel || tunnel === 'no' || tunnel === 'false';
    if ((bridge && bridge !== 'no' && bridge !== 'false') || (layer !== null && layer >= 1 && noTunnelTag && !aisle)) {
        return { regime: 'bridge', layer: layer !== null && layer >= 1 ? Math.min(3, Math.round(layer)) : 1 };
    }
    return { regime: 'at-grade', layer: 0 };
}

function ringAreaDeg(ring) {
    let a = 0;
    for (let i = 0; i + 1 < ring.length; i += 1) {
        a += (ring[i][0] - ring[0][0]) * (ring[i + 1][1] - ring[0][1]) - (ring[i + 1][0] - ring[0][0]) * (ring[i][1] - ring[0][1]);
    }
    return Math.abs(a) * 0.5;
}

// Half-width of the surface polygon the map data draws for a way (round-capped
// buffer around its centreline), so decks and formations are as wide as the street.
export function drawnHalfWidthM(feature) {
    const line = feature?.properties?.centerline_geometry;
    const poly = feature?.geometry;
    if (line?.type !== 'LineString' || !(poly?.type === 'Polygon' || poly?.type === 'MultiPolygon')) return null;
    const lat = line.coordinates[0][1] * Math.PI / 180;
    const mz = 111320;
    const mx = mz * Math.cos(lat);
    let len = 0;
    for (let i = 1; i < line.coordinates.length; i += 1) {
        const a = line.coordinates[i - 1];
        const b = line.coordinates[i];
        len += Math.hypot((b[0] - a[0]) * mx, (b[1] - a[1]) * mz);
    }
    let area = 0;
    for (const rings of poly.type === 'Polygon' ? [poly.coordinates] : poly.coordinates) {
        rings.forEach((r, i) => { area += (i ? -1 : 1) * ringAreaDeg(r) * mx * mz; });
    }
    if (!(area > 0.5) || !(len > 0.5)) return null;
    const w = (Math.sqrt(len * len + Math.PI * area) - len) / Math.PI;
    return w >= 0.5 && w <= 20 ? w : null;
}
