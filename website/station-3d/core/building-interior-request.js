// The floor plans of an entered building, from the world provider: the request
// made when the player presses E at a door, and the provider's answer read into
// one plan per storey. Pure — no THREE, no DOM, no fetch — so the contract is
// unit-tested under node; world/building-interiors.js makes the request.
//
// worldProfile.buildingInteriors: { endpoint: 'path/{objectId}/below/apiBaseUrl' }.
// The engine fills in the building's survey object id and appends the door's
// position (lon, lat) and the storey the door opens on (floor). A world without
// the field offers no plans, and every building is entered as its empty shell
// (core/building-shell.js).

const COORDINATE_DIGITS = 7;

function finite(value) {
    return typeof value === 'number' && Number.isFinite(value);
}

// The request for one building's plans, or null when the world offers none or
// the inputs are not real values.
export function buildingInteriorUrl(provider, { objectId, lon, lat, floor = 0 } = {}) {
    const config = provider?.worldProfile?.buildingInteriors;
    const endpoint = typeof config?.endpoint === 'string' ? config.endpoint.replace(/^\/+/, '') : '';
    const base = typeof provider?.apiBaseUrl === 'string' ? provider.apiBaseUrl.replace(/\/+$/, '') : '';
    const id = objectId === null || objectId === undefined ? '' : String(objectId);
    if (!endpoint.includes('{objectId}') || !base || !id || !finite(lon) || !finite(lat)) return null;
    const query = new URLSearchParams({ lon: lon.toFixed(COORDINATE_DIGITS), lat: lat.toFixed(COORDINATE_DIGITS) });
    if (Number.isInteger(floor)) query.set('floor', String(floor));
    return `${base}/${endpoint.replaceAll('{objectId}', encodeURIComponent(id))}?${query}`;
}

function drawable(plan) {
    const corners = plan?.registration?.corners;
    return Array.isArray(plan?.parts3d) && plan.parts3d.length > 0
        && finite(plan.widthM) && plan.widthM > 0 && finite(plan.depthM) && plan.depthM > 0
        && Array.isArray(corners) && corners.length === 4
        && corners.every(point => Array.isArray(point) && finite(point[0]) && finite(point[1]));
}

// A provider still estimating answers with when to ask again; asking again
// joins the estimate it is running. The wait before the next ask, in ms, or
// null when there is no point: the answer is final, or the next answer could
// not come before the door's time is up.
export function interiorRetryDelayMs(read, elapsedMs, budgetMs) {
    if (!finite(read?.retryAfterS) || read.retryAfterS < 0) return null;
    const delayMs = read.retryAfterS * 1000;
    return elapsedMs + delayMs < budgetMs ? delayMs : null;
}

// The storey a street door opens on: the ground floor (key 0), else the lowest
// one at or above the ground, else the lowest.
function entryIndex(levels) {
    const ground = levels.findIndex(level => level.key === 0);
    if (ground >= 0) return ground;
    const above = levels.findIndex(level => level.elevationM >= 0);
    return above >= 0 ? above : 0;
}

// The provider's answer → the storeys that have a plan to draw, bottom up:
// { storeys: [{ key, elevationM, heightM, source: 'published'|'estimated', plan }],
// entry: index of the door's storey }, or { reason } when there is nothing to
// draw. Only a full answer is drawn: the quick one-floor answer has no 3D
// parts. The storeys drawn are the unbroken run with plans around the door's
// storey, so stairs never lead to a storey that is not there.
export function interiorStoreysFromAnswer(answer) {
    if (!answer || typeof answer !== 'object') return { reason: 'no-answer' };
    if (answer.status !== 'full') return { reason: `status-${answer.status ?? 'unknown'}`, retryAfterS: finite(answer.retry_after_s) ? answer.retry_after_s : null };
    const levels = answer.storeys?.levels;
    if (!Array.isArray(levels) || !levels.length) return { reason: 'no-storeys' };
    const plans = new Map();
    for (const plan of [...(answer.published || []), ...(answer.estimate?.choices || []).map(choice => choice?.plan)]) {
        if (plan?.key !== undefined && plan?.key !== null && !plans.has(plan.key)) plans.set(plan.key, plan);
    }
    // A floor drawn exactly as another names it and carries no drawing of its own.
    const resolve = key => {
        let plan = plans.get(key);
        for (let hops = 0; plan?.sameAs !== undefined && plan?.sameAs !== null && hops < 4; hops++) plan = plans.get(plan.sameAs);
        return plan;
    };
    const all = [];
    for (const level of levels) {
        if (!finite(level?.elevationM) || !finite(level?.heightM) || level.heightM <= 0) return { reason: 'storey-without-height' };
        const plan = level.planKey === null || level.planKey === undefined ? null : resolve(level.planKey);
        all.push({
            key: level.key,
            elevationM: level.elevationM,
            heightM: level.heightM,
            source: level.planSource === 'published' ? 'published' : 'estimated',
            plan: drawable(plan) ? plan : null,
        });
    }
    all.sort((a, b) => a.elevationM - b.elevationM);
    const door = entryIndex(all);
    if (!all[door].plan) return { reason: 'entry-storey-without-plan', key: all[door].key ?? null };
    let low = door, high = door;
    while (low > 0 && all[low - 1].plan) low--;
    while (high + 1 < all.length && all[high + 1].plan) high++;
    return { storeys: all.slice(low, high + 1), entry: door - low };
}
