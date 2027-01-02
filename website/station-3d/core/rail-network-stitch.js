// Pure geometric stitching between planned/imported driver tracks and an
// existing rail/tram network (such as OSM tram tracks). A planned track joins
// the existing network ONLY when a surface-level, gauge-compatible endpoint
// actually lands on an existing network segment within tight geometric and
// alignment tolerances. Unconnected tracks never borrow nearby rails.

import { DEG_TO_RAD, EARTH_RADIUS_M } from './math.js';
import { isHeavyRailProperties } from '../world/tram-trackbed-dimensions.js';

export const DEFAULT_MAX_CONNECTION_GAP_M = 0.5;
export const DEFAULT_MAX_CONNECTION_ANGLE_DEG = 60;
const VERTEX_SNAP_EPSILON_M = 0.05;
const MAX_SURFACE_ELEVATION_M = 1.5;

function coordKey(lat, lng) {
    return `${Number(lat).toFixed(7)},${Number(lng).toFixed(7)}`;
}

function featureModeGroup(properties = {}) {
    const railway = String(
        properties.railway_type ?? properties.railway ?? properties.tags?.railway ?? '',
    ).toLowerCase();
    const trackType = String(properties.trackType ?? properties.gauge ?? '').toLowerCase();
    if (railway === 'monorail' || trackType === 'monorail') return 'monorail';
    return isHeavyRailProperties(properties) ? 'heavy-rail' : 'tram';
}

function isEndpointSurfaceConnectable(feature, endName, coord) {
    const explicit = feature?.properties?.connectableEndpoints;
    if (explicit && typeof explicit === 'object' && Object.hasOwn(explicit, endName)) {
        return explicit[endName] !== false;
    }
    const datum = String(feature?.properties?.elevationDatum || '').toLowerCase();
    if (datum === 'asl' || datum === 'evrf2000') return true;
    const z = Number(coord?.[2]);
    if (Number.isFinite(z) && Math.abs(z) > MAX_SURFACE_ELEVATION_M) return false;
    return true;
}

function toLocalXY(lng, lat, originLat, originLng) {
    const cosLat = Math.cos(originLat * DEG_TO_RAD);
    return {
        x: (lng - originLng) * DEG_TO_RAD * EARTH_RADIUS_M * cosLat,
        y: (lat - originLat) * DEG_TO_RAD * EARTH_RADIUS_M,
    };
}

function unitVector(dx, dy) {
    const len = Math.hypot(dx, dy);
    if (len < 1e-9) return null;
    return { x: dx / len, y: dy / len };
}

function minLineAngleDeg(u, v) {
    if (!u || !v) return 0;
    const absDot = Math.min(1, Math.abs(u.x * v.x + u.y * v.y));
    return Math.acos(absDot) * 180 / Math.PI;
}

function closestSegmentMatch(endpointCoord, outwardTangent, networkFeatures, modeGroup, maxGapM, maxAngleDeg) {
    const pLng = Number(endpointCoord?.[0]);
    const pLat = Number(endpointCoord?.[1]);
    if (!Number.isFinite(pLng) || !Number.isFinite(pLat)) return null;
    const cosLat = Math.cos(pLat * DEG_TO_RAD);
    const padLat = (maxGapM + 20) / (DEG_TO_RAD * EARTH_RADIUS_M);
    const padLng = padLat / Math.max(1e-4, cosLat);

    let best = null;
    for (let netIdx = 0; netIdx < networkFeatures.length; netIdx += 1) {
        const netFeature = networkFeatures[netIdx];
        if (!netFeature?.geometry || netFeature.geometry.type !== 'LineString') continue;
        if (featureModeGroup(netFeature.properties) !== modeGroup) continue;
        const coords = netFeature.geometry.coordinates;
        if (!Array.isArray(coords) || coords.length < 2) continue;

        for (let segIdx = 0; segIdx < coords.length - 1; segIdx += 1) {
            const a = coords[segIdx];
            const b = coords[segIdx + 1];
            const aLng = Number(a?.[0]), aLat = Number(a?.[1]);
            const bLng = Number(b?.[0]), bLat = Number(b?.[1]);
            if (!Number.isFinite(aLng) || !Number.isFinite(aLat)
                || !Number.isFinite(bLng) || !Number.isFinite(bLat)) continue;
            if (pLat < Math.min(aLat, bLat) - padLat || pLat > Math.max(aLat, bLat) + padLat
                || pLng < Math.min(aLng, bLng) - padLng || pLng > Math.max(aLng, bLng) + padLng) {
                continue;
            }
            const ptA = toLocalXY(aLng, aLat, pLat, pLng);
            const ptB = toLocalXY(bLng, bLat, pLat, pLng);
            const dx = ptB.x - ptA.x;
            const dy = ptB.y - ptA.y;
            const lenSq = dx * dx + dy * dy;
            if (lenSq < 1e-9) continue;
            const tRaw = (-(ptA.x) * dx - (ptA.y) * dy) / lenSq;
            const t = Math.max(0, Math.min(1, tRaw));
            const qx = ptA.x + dx * t;
            const qy = ptA.y + dy * t;
            const distM = Math.hypot(qx, qy);
            if (distM > maxGapM) continue;

            const segDir = unitVector(dx, dy);
            const angleDeg = minLineAngleDeg(outwardTangent, segDir);
            if (angleDeg > maxAngleDeg) continue;

            const segLenM = Math.sqrt(lenSq);
            const distFromA = t * segLenM;
            const distFromB = (1 - t) * segLenM;
            let snapT = t;
            let qLng = aLng + (bLng - aLng) * t;
            let qLat = aLat + (bLat - aLat) * t;
            let splitSegment = true;
            if (distFromA <= VERTEX_SNAP_EPSILON_M) {
                snapT = 0;
                qLng = aLng;
                qLat = aLat;
                splitSegment = false;
            } else if (distFromB <= VERTEX_SNAP_EPSILON_M) {
                snapT = 1;
                qLng = bLng;
                qLat = bLat;
                splitSegment = false;
            }

            if (!best || distM < best.distM - 1e-4
                || (Math.abs(distM - best.distM) <= 1e-4 && angleDeg < best.angleDeg)) {
                best = {
                    netIdx,
                    segIdx,
                    t: snapT,
                    distM,
                    angleDeg,
                    lng: qLng,
                    lat: qLat,
                    splitSegment,
                    aKey: coordKey(aLat, aLng),
                    bKey: coordKey(bLat, bLng),
                    qKey: coordKey(qLat, qLng),
                };
            }
        }
    }
    return best;
}

function remapSwitchRulesForSplits(switchRules, neighborRemaps) {
    if (!switchRules?.switches || neighborRemaps.length === 0) return switchRules;
    const switches = {};
    for (const [switchKey, incomingMap] of Object.entries(switchRules.switches)) {
        if (!incomingMap || typeof incomingMap !== 'object') continue;
        const remapsHere = neighborRemaps.filter(r => r.switchKey === switchKey);
        if (remapsHere.length === 0) {
            switches[switchKey] = incomingMap;
            continue;
        }
        const mapKey = (key) => {
            const found = remapsHere.find(r => r.oldNeighborKey === key);
            return found ? found.newNeighborKey : key;
        };
        const nextIncoming = {};
        for (const [incomingKey, allowed] of Object.entries(incomingMap)) {
            if (!Array.isArray(allowed)) continue;
            nextIncoming[mapKey(incomingKey)] = Array.from(new Set(allowed.map(mapKey)));
        }
        switches[switchKey] = nextIncoming;
    }
    return {
        version: switchRules.version ?? 1,
        switches,
    };
}

// Stitches `networkFeatures` onto `plannedFeatures` wherever a planned track
// endpoint actually connects to a compatible surface network segment.
// Returns `{ connected, features, networkFeatureCount, junctionKeys, connections, switchRules }`.
export function stitchConnectedNetworkTracks(plannedFeatures, networkFeatures, {
    maxGapM = DEFAULT_MAX_CONNECTION_GAP_M,
    maxAngleDeg = DEFAULT_MAX_CONNECTION_ANGLE_DEG,
    switchRules = null,
} = {}) {
    const planned = Array.isArray(plannedFeatures) ? plannedFeatures : [];
    const network = Array.isArray(networkFeatures) ? networkFeatures : [];
    const empty = {
        connected: false,
        features: planned,
        networkFeatureCount: 0,
        junctionKeys: new Set(),
        connections: [],
        switchRules,
    };
    if (planned.length === 0 || network.length === 0) return empty;

    const connections = [];
    for (let planIdx = 0; planIdx < planned.length; planIdx += 1) {
        const feature = planned[planIdx];
        if (!feature?.geometry || feature.geometry.type !== 'LineString') continue;
        const coords = feature.geometry.coordinates;
        if (!Array.isArray(coords) || coords.length < 2) continue;
        const modeGroup = featureModeGroup(feature.properties);
        if (modeGroup === 'monorail') continue;

        const endpoints = [
            { endName: 'start', coordIdx: 0, neighborIdx: 1 },
            { endName: 'end', coordIdx: coords.length - 1, neighborIdx: coords.length - 2 },
        ];
        for (const ep of endpoints) {
            const coord = coords[ep.coordIdx];
            const neighbor = coords[ep.neighborIdx];
            if (!isEndpointSurfaceConnectable(feature, ep.endName, coord)) continue;
            const neighborXY = toLocalXY(
                Number(neighbor?.[0]),
                Number(neighbor?.[1]),
                Number(coord?.[1]),
                Number(coord?.[0]),
            );
            // Outward tangent points from interior neighbor toward the endpoint (0,0).
            const outwardTangent = unitVector(-neighborXY.x, -neighborXY.y);
            const match = closestSegmentMatch(
                coord,
                outwardTangent,
                network,
                modeGroup,
                maxGapM,
                maxAngleDeg,
            );
            if (!match) continue;
            connections.push({
                planIdx,
                endName: ep.endName,
                coordIdx: ep.coordIdx,
                modeGroup,
                ...match,
            });
        }
    }

    if (connections.length === 0) return empty;

    const matchedModes = new Set(connections.map(c => c.modeGroup));
    const junctionKeys = new Set(connections.map(c => c.qKey));

    // Snap matched planned endpoints onto their exact junction coordinate so
    // TramSwitchUtils.buildExactGraph shares the exact node key.
    const nextPlanned = planned.map((feature) => {
        if (!feature?.geometry || feature.geometry.type !== 'LineString') return feature;
        return {
            ...feature,
            geometry: {
                ...feature.geometry,
                coordinates: feature.geometry.coordinates.map(c => (Array.isArray(c) ? c.slice() : c)),
            },
        };
    });
    for (const conn of connections) {
        const coord = nextPlanned[conn.planIdx].geometry.coordinates[conn.coordIdx];
        coord[0] = conn.lng;
        coord[1] = conn.lat;
    }

    // Group mid-segment splits per network feature & segment so multiple hits
    // on the same segment insert cleanly in ascending t order.
    const splitsByNetFeature = new Map();
    for (const conn of connections) {
        if (!conn.splitSegment) continue;
        let bySeg = splitsByNetFeature.get(conn.netIdx);
        if (!bySeg) {
            bySeg = new Map();
            splitsByNetFeature.set(conn.netIdx, bySeg);
        }
        let list = bySeg.get(conn.segIdx);
        if (!list) {
            list = [];
            bySeg.set(conn.segIdx, list);
        }
        if (!list.some(item => item.qKey === conn.qKey)) list.push(conn);
    }

    const neighborRemaps = [];
    const includedNetwork = [];
    for (let netIdx = 0; netIdx < network.length; netIdx += 1) {
        const netFeature = network[netIdx];
        if (!netFeature?.geometry || netFeature.geometry.type !== 'LineString') continue;
        if (!matchedModes.has(featureModeGroup(netFeature.properties))) continue;
        const bySeg = splitsByNetFeature.get(netIdx);
        if (!bySeg) {
            includedNetwork.push(netFeature);
            continue;
        }
        const origCoords = netFeature.geometry.coordinates;
        const nextCoords = [];
        for (let segIdx = 0; segIdx < origCoords.length; segIdx += 1) {
            nextCoords.push(origCoords[segIdx]);
            const splits = bySeg.get(segIdx);
            if (!splits || segIdx >= origCoords.length - 1) continue;
            const ordered = splits.slice().sort((p, q) => p.t - q.t);
            for (const split of ordered) {
                nextCoords.push([split.lng, split.lat]);
            }
            const first = ordered[0];
            const last = ordered[ordered.length - 1];
            neighborRemaps.push(
                { switchKey: first.aKey, oldNeighborKey: first.bKey, newNeighborKey: first.qKey },
                { switchKey: last.bKey, oldNeighborKey: last.aKey, newNeighborKey: last.qKey },
            );
        }
        includedNetwork.push({
            ...netFeature,
            geometry: {
                ...netFeature.geometry,
                coordinates: nextCoords,
            },
        });
    }

    return {
        connected: true,
        features: nextPlanned.concat(includedNetwork),
        networkFeatureCount: includedNetwork.length,
        junctionKeys,
        connections,
        switchRules: remapSwitchRulesForSplits(switchRules, neighborRemaps),
    };
}
