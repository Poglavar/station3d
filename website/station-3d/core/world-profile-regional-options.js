// Resolves the optional regional world-profile settings (the city centre and the
// buildings that wear terminal-scale curtain walls) against the engine's built-in
// values. Pure and DOM-free: callers pass the active profile from getLocation().

// The built-in city centre, used when a profile does not configure `cityCentre`.
// Building facades grade floor height and window pitch by distance from it, and
// the free-roam minimap guide points at it.
export const BUILT_IN_CITY_CENTRE = Object.freeze({
    label: 'TBJJ',
    title: 'Trg bana Josipa Jelačića',
    lat: 45.8131,
    lon: 15.9772,
});

// The built-in buildings that wear terminal-scale curtain glazing, used when a
// profile does not configure `massiveCurtainBuildingIds`: the terminal and the
// two big halls of one airport area, by stable Overture id.
export const BUILT_IN_MASSIVE_CURTAIN_BUILDING_IDS = Object.freeze([
    '23b2322d-0fc4-4302-9447-ba8ff8341a05',
    'a1501102-aa07-45a8-b7ce-7d4d9fd2bc2e',
    'c4302cd3-f4a4-41c4-9ef1-84bb4afd9018',
]);

const BUILT_IN_MASSIVE_CURTAIN_SET = new Set(BUILT_IN_MASSIVE_CURTAIN_BUILDING_IDS);
const NO_MASSIVE_CURTAIN_IDS = new Set();

function describe(value) {
    if (value === null) return 'null';
    if (Array.isArray(value)) return 'an array';
    if (typeof value === 'string') return JSON.stringify(value);
    return typeof value === 'object' ? 'an object' : `${typeof value} ${String(value)}`;
}

function finiteNumber(value) {
    return typeof value === 'number' && Number.isFinite(value);
}

function optionalName(configured, field) {
    const value = configured[field];
    if (value === undefined || value === null) return null;
    if (typeof value !== 'string') {
        throw new TypeError(`worldProfile.cityCentre.${field} must be a string when set; got ${describe(value)}`);
    }
    const trimmed = value.trim();
    return trimmed || null;
}

// The centre to grade and guide by, or null when the profile switches it off.
// `undefined` (not configured) keeps the built-in centre; a configured centre
// without `label`/`title` takes the other one, then `fallbackName`.
export function resolveCityCentre(profile, { fallbackName = null } = {}) {
    const configured = profile?.cityCentre;
    if (configured === undefined) return BUILT_IN_CITY_CENTRE;
    if (configured === null) return null;
    if (typeof configured !== 'object' || Array.isArray(configured)) {
        throw new TypeError(`worldProfile.cityCentre must be { lat, lon, label?, title? } or null; got ${describe(configured)}`);
    }
    const { lat, lon } = configured;
    if (!finiteNumber(lat) || lat < -90 || lat > 90) {
        throw new TypeError(`worldProfile.cityCentre.lat must be a finite number between -90 and 90; got ${describe(lat)}`);
    }
    if (!finiteNumber(lon) || lon < -180 || lon > 180) {
        throw new TypeError(`worldProfile.cityCentre.lon must be a finite number between -180 and 180; got ${describe(lon)}`);
    }
    const label = optionalName(configured, 'label');
    const title = optionalName(configured, 'title');
    return Object.freeze({
        label: label ?? title ?? fallbackName,
        title: title ?? label ?? fallbackName,
        lat,
        lon,
    });
}

let memoIds = null;
let memoSet = null;

// The building ids (as strings) that wear terminal-scale curtain glazing.
// `undefined` keeps the built-in ids; `null` or an empty array means none.
export function resolveMassiveCurtainBuildingIds(profile) {
    const configured = profile?.massiveCurtainBuildingIds;
    if (configured === undefined) return BUILT_IN_MASSIVE_CURTAIN_SET;
    if (configured === null) return NO_MASSIVE_CURTAIN_IDS;
    if (!Array.isArray(configured)) {
        throw new TypeError(`worldProfile.massiveCurtainBuildingIds must be an array of building ids; got ${describe(configured)}`);
    }
    // Called per building while a tile builds; the profile array is the same
    // object every time, so the Set is built once per configuration.
    if (configured === memoIds) return memoSet;
    const ids = new Set();
    configured.forEach((id, index) => {
        if (!(typeof id === 'string' && id.trim()) && !finiteNumber(id)) {
            throw new TypeError(`worldProfile.massiveCurtainBuildingIds[${index}] must be a non-empty string or a finite number; got ${describe(id)}`);
        }
        ids.add(String(id).trim());
    });
    memoIds = configured;
    memoSet = ids;
    return ids;
}
