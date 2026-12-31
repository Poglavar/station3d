// Planned buildings from the world provider: a product that knows what will be built (permits,
// reviewed massings) serves it as GeoJSON, and a session that asks for it shows those buildings
// in place of what stands on their plots today. Pure — no THREE, no DOM — so the request and the
// conversion are provable under node; world/proposals.js fetches and ingests the result as an
// ordinary building proposal (same substitution mask, same N display cycle).

import { distanceToRing } from './plan-ring.js';

const DEFAULT_RADIUS_M = 1500;
const METRES_PER_DEGREE_LAT = 111320;

// worldProfile.plannedBuildings: { endpoint: 'path/below/apiBaseUrl', radiusM?: number }.
// Returns the request URL for the square of ±radiusM around the session start, or null when
// the world does not offer planned buildings or the start is not a real position.
export function plannedBuildingsUrl(provider, lat, lon) {
    const config = provider?.worldProfile?.plannedBuildings;
    const endpoint = typeof config?.endpoint === 'string' ? config.endpoint.replace(/^\/+/, '') : '';
    const base = typeof provider?.apiBaseUrl === 'string' ? provider.apiBaseUrl.replace(/\/+$/, '') : '';
    if (!endpoint || !base) return null;
    if (typeof lat !== 'number' || !Number.isFinite(lat) || typeof lon !== 'number' || !Number.isFinite(lon)) return null;
    const radiusM = typeof config.radiusM === 'number' && config.radiusM > 0 ? config.radiusM : DEFAULT_RADIUS_M;
    const dLat = radiusM / METRES_PER_DEGREE_LAT;
    const dLon = radiusM / (METRES_PER_DEGREE_LAT * Math.cos(lat * Math.PI / 180));
    const bbox = [lon - dLon, lat - dLat, lon + dLon, lat + dLat].map(value => value.toFixed(6)).join(',');
    return `${base}/${endpoint}?bbox=${bbox}`;
}

// The provider's FeatureCollection → one building proposal record for ingestBuildings. Each
// feature is a building outline (Polygon/MultiPolygon) with its height in properties.height_m;
// an outline whose height is unknown is left out rather than drawn at a guessed height, and it
// does not hide the building standing there today. Returns null when nothing can be drawn.
// An outline may name a modelled mesh of the building (properties.model_url, a path below the
// provider's apiBaseUrl or an absolute URL, answering in the /buildings-mesh feature format):
// it is carried as `meshUrl`, and the outline still masks today's building and is the fallback.
// properties.model_id with model_version names the same model among the world's ready-made ones
// (the baked manifest's model addresses): it is carried as `model`, and a baked city draws that.
// properties.building_id, the provider's id of the building, is carried as `buildingId`: a walker
// enters the building by it (core/building-interior-request.js buildingInteriorByIdUrl).
export function plannedBuildingsProposal(collection, { apiBaseUrl = null } = {}) {
    const features = Array.isArray(collection?.features) ? collection.features : [];
    const buildings = [];
    for (const feature of features) {
        const type = feature?.geometry?.type;
        if (type !== 'Polygon' && type !== 'MultiPolygon') continue;
        const height = feature.properties?.height_m;
        if (typeof height !== 'number' || !Number.isFinite(height) || height <= 0) continue;
        const meshUrl = plannedModelUrl(feature.properties.model_url, apiBaseUrl);
        const buildingId = typeof feature.properties.building_id === 'string' && feature.properties.building_id.trim()
            ? feature.properties.building_id.trim() : null;
        const { storeys, model_id: modelId, model_version: modelVersion } = feature.properties;
        const model = typeof modelId === 'string' && modelId && typeof modelVersion === 'string' && modelVersion
            ? { id: modelId, version: modelVersion } : null;
        buildings.push({ type: 'Feature', geometry: feature.geometry, properties: {
            height, ...(Number.isInteger(storeys) && storeys > 0 && storeys <= height / 2 ? { storeys } : {}),
            ...(meshUrl ? { meshUrl } : {}), ...(model ? { model } : {}), ...(buildingId ? { buildingId } : {}),
        } });
    }
    if (buildings.length === 0) return null;
    return { id: 'planned-buildings', goal: 'buildings', geometry: { buildings } };
}

// One provider result per free-roam session. Turning off during a request
// must take effect immediately. The same pending request can serve the next
// click, but neither a late answer nor a closed session may turn it back on.
export function createPlannedBuildingSwitch({ load, install, display, changed }) {
    let enabled = false, disposed = false, installed = false, request = null;
    const controller = new AbortController();
    function notify(error = null) {
        changed({ enabled, loading: enabled && !installed, error });
    }
    function set(value, position) {
        if (disposed || enabled === value) return;
        enabled = value;
        if (installed) display(enabled);
        notify();
        if (!enabled || installed || request) return;
        request = Promise.resolve().then(() => load(position, controller.signal)).then(data => {
            if (disposed) return;
            request = null;
            if (!enabled) return;
            if (!data) throw Error('No planned buildings');
            install(data);
            installed = true;
            display(true);
            notify();
        }).catch(error => {
            request = null;
            if (disposed || !enabled) return;
            enabled = false;
            notify(error);
        });
    }
    return {
        set, notify,
        get ready() { return request || Promise.resolve(); },
        get enabled() { return enabled; },
        dispose() {
            disposed = true;
            controller.abort();
        },
    };
}

// A model reference resolved against the provider base: absolute http(s) URLs pass, a path is
// taken below apiBaseUrl, anything else (or a path with no base to resolve it) is no model.
export function plannedModelUrl(value, apiBaseUrl) {
    if (typeof value !== 'string' || !value.trim()) return null;
    if (/^https?:\/\//i.test(value)) return value;
    const base = typeof apiBaseUrl === 'string' ? apiBaseUrl.replace(/\/+$/, '') : '';
    return base ? `${base}/${value.replace(/^\/+/, '')}` : null;
}

// A modelled mesh's answer ({ features } in the /buildings-mesh format: one MultiPolygon Z of
// triangles per material, absolute z_min) can be a massing without any
// authored openings. Decide for the whole model: an opaque wall or frame of
// a glazed building must never receive a second layer of procedural windows. Returns null when nothing can be drawn.
export function plannedMeshFeatures(response, meshUrl) {
    const features = Array.isArray(response?.features) ? response.features : [];
    const model = typeof response?.landmark_id === 'string' ? response.landmark_id : meshUrl;
    const parts = features.filter(f => f?.geometry?.type === 'MultiPolygon' && f.properties
        && (f.properties.material || (Number.isFinite(f.properties.z_min)
            && Number.isFinite(f.geometry.coordinates?.[0]?.[0]?.[0]?.[2]))));
    const massing = parts.every(({ properties: { material } }) => !material
        || (['solid', 'concrete', 'stone'].includes(material.kind)
            && !material.texture && !material.emissive && !material.window_layout));
    const out = [];
    for (const feature of parts) {
        const { material, ...properties } = feature.properties;
        out.push({
            type: 'Feature',
            geometry: feature.geometry,
            properties: {
                ...properties,
                ...(massing || !material ? { geometry_kind: 'mesh' } : { material }),
                source: 'planned',
                object_id: `${model}:${properties.object_id ?? 'part-' + out.length}`,
                __proposalBuilding: true,
            },
        });
    }
    return out.length ? out : null;
}

// The planned building a walker at (x, z) can enter: one with a building id whose outline
// (sceneRing, scene XZ) they stand inside or within reachM of, the nearest. Each candidate is
// { buildingId, sceneRing, minX, maxX, minZ, maxZ, ... }; returns { building, distanceM } or null.
export function nearestPlannedBuilding(candidates, x, z, reachM) {
    let best = null;
    for (const building of candidates || []) {
        if (!building?.buildingId || !Array.isArray(building.sceneRing) || building.sceneRing.length < 3) continue;
        if (x < building.minX - reachM || x > building.maxX + reachM || z < building.minZ - reachM || z > building.maxZ + reachM) continue;
        const distanceM = distanceToRing(building.sceneRing, x, z);
        if (distanceM <= reachM && (!best || distanceM < best.distanceM)) best = { building, distanceM };
    }
    return best;
}

// A planned building's outline in scene XZ with its bounds, for nearestPlannedBuilding.
// ring: [lon, lat] points; toScene(lon, lat) → { x, z }.
export function plannedSceneOutline(ring, toScene) {
    const sceneRing = [];
    for (const point of ring || []) {
        if (!Array.isArray(point)) continue;
        const p = toScene(point[0], point[1]);
        if (Number.isFinite(p?.x) && Number.isFinite(p?.z)) sceneRing.push([p.x, p.z]);
    }
    if (sceneRing.length < 3) return null;
    const xs = sceneRing.map(p => p[0]), zs = sceneRing.map(p => p[1]);
    return { sceneRing, minX: Math.min(...xs), maxX: Math.max(...xs), minZ: Math.min(...zs), maxZ: Math.max(...zs) };
}
