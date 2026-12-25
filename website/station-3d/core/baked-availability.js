// Whether a session may draw the world from baked tiles, settled before it opens: the server
// must offer its list of tiles, and the start must lie in the area the list covers.
// Otherwise the session streams its layers as in a world without baked tiles.

const MANIFEST_TIMEOUT_MS = 12000;

let settled = { config: null, manifest: null };
let latest = 0;

export function bakedTilesConfigOf(provider) {
    const config = provider?.worldProfile?.bakedTiles || null;
    return config && typeof config === 'object' && config.manifestUrl ? config : null;
}

export function bakedManifestUrl(config, apiBaseUrl, documentBase) {
    const raw = String(config.manifestUrl).trim();
    const belowApi = apiBaseUrl && !/^([a-z]+:|\/|\.)/i.test(raw);
    return new URL(raw, belowApi ? new URL(`${String(apiBaseUrl).replace(/\/+$/, '')}/`, documentBase) : documentBase).href;
}

export function bakedAreaCovers(manifest, lat, lon) {
    const b = manifest?.bounds;
    if (!b || !Number.isFinite(lat) || !Number.isFinite(lon)) return true;
    return lon >= b.west && lon <= b.east && lat >= b.south && lat <= b.north;
}

// Asks for the list. Never rejects: no answer means no baked tiles this session. The answer to an
// earlier question that comes late, after its session was closed, changes nothing.
export async function settleBakedTiles(provider, { lat = NaN, lon = NaN } = {}, { fetchImpl = fetch, documentBase = globalThis.document?.baseURI } = {}) {
    const config = bakedTilesConfigOf(provider);
    const question = ++latest;
    settled = { config: null, manifest: null };
    if (!config) return false;
    try {
        const url = bakedManifestUrl(config, provider.apiBaseUrl, documentBase);
        const response = await fetchImpl(url, { signal: AbortSignal.timeout(MANIFEST_TIMEOUT_MS) });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const manifest = await response.json();
        if (question !== latest || !bakedAreaCovers(manifest, Number(lat), Number(lon))) return false;
        settled = { config, manifest, url };
        return true;
    } catch (error) {
        console.warn('[baked-city] no baked tiles, streaming the world instead:', error?.message || error);
        return false;
    }
}

// { config, manifest, url } settled for the session being opened; nulls when it streams.
export const settledBakedTiles = () => settled;
