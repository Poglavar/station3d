// Pure offline/runtime traffic & pedestrian path network compiler and sampler
// for pre-baked Station3D cities. City-agnostic, zero Three.js or DOM dependencies.

import { DEG_TO_RAD, EARTH_RADIUS_M } from './math.js';

const DRIVABLE_TRAFFIC_HIGHWAYS = new Set([
    'primary', 'primary_link',
    'secondary', 'secondary_link',
    'tertiary', 'tertiary_link',
    'residential', 'unclassified',
]);

const PEDESTRIAN_HIGHWAYS = new Set([
    'pedestrian', 'footway', 'living_street', 'path',
]);

function geoDistM(a, b) {
    const cosLat = Math.cos(((a[1] + b[1]) * 0.5) * DEG_TO_RAD);
    const dx = (b[0] - a[0]) * DEG_TO_RAD * EARTH_RADIUS_M * cosLat;
    const dz = (a[1] - b[1]) * DEG_TO_RAD * EARTH_RADIUS_M;
    return Math.hypot(dx, dz);
}

function geoDirXZ(a, b) {
    const cosLat = Math.cos(((a[1] + b[1]) * 0.5) * DEG_TO_RAD);
    const dx = (b[0] - a[0]) * DEG_TO_RAD * EARTH_RADIUS_M * cosLat;
    const dz = (a[1] - b[1]) * DEG_TO_RAD * EARTH_RADIUS_M;
    const len = Math.hypot(dx, dz);
    return len > 1e-4 ? [dx / len, dz / len] : null;
}

function polylineLengthM(coords) {
    let total = 0;
    for (let i = 0; i < coords.length - 1; i += 1) {
        total += geoDistM(coords[i], coords[i + 1]);
    }
    return total;
}

function simplifyGeoPolyline(coords, minStepM = 3.5) {
    if (coords.length <= 2) return coords;
    const out = [coords[0]];
    for (let i = 1; i < coords.length - 1; i += 1) {
        if (geoDistM(out[out.length - 1], coords[i]) >= minStepM) {
            out.push(coords[i]);
        }
    }
    const last = coords[coords.length - 1];
    if (geoDistM(out[out.length - 1], last) >= 0.5 || out.length === 1) {
        out.push(last);
    }
    return out;
}

function roundCoords(coords) {
    return coords.map(pt => [
        Math.round(pt[0] * 1e5) / 1e5,
        Math.round(pt[1] * 1e5) / 1e5,
    ]);
}

function offsetGeoLineRight(coords, offsetM) {
    if (!offsetM || coords.length < 2) return coords;
    const out = [];
    for (let i = 0; i < coords.length; i += 1) {
        const prev = coords[Math.max(0, i - 1)];
        const next = coords[Math.min(coords.length - 1, i + 1)];
        const dir = geoDirXZ(prev, next);
        if (!dir) { out.push(coords[i]); continue; }
        // Right-hand lateral in (+X east, +Z south): (-tz, tx)
        const rx = -dir[1];
        const rz = dir[0];
        const cosLat = Math.cos(coords[i][1] * DEG_TO_RAD);
        const dLon = (rx * offsetM) / (DEG_TO_RAD * EARTH_RADIUS_M * Math.max(0.1, cosLat));
        const dLat = -(rz * offsetM) / (DEG_TO_RAD * EARTH_RADIUS_M);
        out.push([coords[i][0] + dLon, coords[i][1] + dLat]);
    }
    return out;
}

// Greedily stitches consecutive directed polylines whose endpoints meet within
// maxGapM and continue with heading cosine >= minCosAngle.
export function stitchPolylines(segments, {
    maxGapM = 3.0,
    minCosAngle = 0.65,
    minLengthM = 35,
    allowReverse = true,
    maxPaths = 240,
} = {}) {
    const items = segments
        .filter(s => Array.isArray(s.coords) && s.coords.length >= 2)
        .map((s, id) => ({
            id,
            meta: s.meta || null,
            coords: s.coords.slice(),
            used: false,
        }));

    const bucketKey = (pt) => `${Math.round(pt[0] * 8000)}:${Math.round(pt[1] * 8000)}`;
    const endpointMap = new Map();
    const indexItem = (item) => {
        for (const pt of [item.coords[0], item.coords[item.coords.length - 1]]) {
            const k = bucketKey(pt);
            let list = endpointMap.get(k);
            if (!list) endpointMap.set(k, list = []);
            list.push(item);
        }
    };
    for (const item of items) indexItem(item);

    const findContinuation = (endPt, dirXZ, wantMetaKey) => {
        const bx = Math.round(endPt[0] * 8000);
        const by = Math.round(endPt[1] * 8000);
        let best = null;
        let bestScore = -Infinity;
        for (let dx = -1; dx <= 1; dx += 1) {
            for (let dy = -1; dy <= 1; dy += 1) {
                const list = endpointMap.get(`${bx + dx}:${by + dy}`);
                if (!list) continue;
                for (const cand of list) {
                    if (cand.used) continue;
                    if (wantMetaKey !== null && cand.meta?.groupKey !== wantMetaKey) continue;
                    const first = cand.coords[0];
                    const last = cand.coords[cand.coords.length - 1];
                    const dFirst = geoDistM(endPt, first);
                    if (dFirst <= maxGapM) {
                        const cDir = geoDirXZ(cand.coords[0], cand.coords[1]);
                        const cos = cDir ? dirXZ[0] * cDir[0] + dirXZ[1] * cDir[1] : 1;
                        if (cos >= minCosAngle && cos - dFirst * 0.05 > bestScore) {
                            bestScore = cos - dFirst * 0.05;
                            best = { cand, reversed: false };
                        }
                    }
                    if (allowReverse && cand.meta?.oneway !== true) {
                        const dLast = geoDistM(endPt, last);
                        if (dLast <= maxGapM) {
                            const cDir = geoDirXZ(cand.coords[cand.coords.length - 1], cand.coords[cand.coords.length - 2]);
                            const cos = cDir ? dirXZ[0] * cDir[0] + dirXZ[1] * cDir[1] : 1;
                            if (cos >= minCosAngle && cos - dLast * 0.05 > bestScore) {
                                bestScore = cos - dLast * 0.05;
                                best = { cand, reversed: true };
                            }
                        }
                    }
                }
            }
        }
        return best;
    };

    const stitched = [];
    for (const seed of items) {
        if (seed.used) continue;
        seed.used = true;
        let chain = seed.coords.slice();
        const groupKey = seed.meta?.groupKey ?? null;

        // Extend forward
        for (let guard = 0; guard < 120; guard += 1) {
            const dir = geoDirXZ(chain[chain.length - 2], chain[chain.length - 1]);
            if (!dir) break;
            const hit = findContinuation(chain[chain.length - 1], dir, groupKey);
            if (!hit) break;
            hit.cand.used = true;
            const nextPts = hit.reversed ? hit.cand.coords.slice().reverse() : hit.cand.coords;
            chain.push(...nextPts.slice(1));
        }

        // Extend backward (only if reversing is allowed or seed is not strictly oneway)
        for (let guard = 0; guard < 120; guard += 1) {
            const backDir = geoDirXZ(chain[1], chain[0]);
            if (!backDir) break;
            const hit = findContinuation(chain[0], backDir, groupKey);
            if (!hit) break;
            if (seed.meta?.oneway === true && !hit.reversed) {
                // Incoming oneway segment must end at chain[0]
                break;
            }
            hit.cand.used = true;
            const prevPts = hit.reversed ? hit.cand.coords : hit.cand.coords.slice().reverse();
            chain = [...prevPts.slice(0, -1), ...chain];
        }

        const simplified = simplifyGeoPolyline(chain, 3.5);
        const len = polylineLengthM(simplified);
        if (len >= minLengthM) {
            stitched.push({
                coords: roundCoords(simplified),
                lengthM: Math.round(len),
                meta: seed.meta,
            });
        }
    }

    stitched.sort((a, b) => b.lengthM - a.lengthM);
    return stitched.slice(0, maxPaths);
}

// Extracts stitched tram, car-lane, and pedestrian networks from road GeoJSON features.
export function buildBakedTrafficNetwork(roadFeatures, {
    maxTramPaths = 80,
    maxRoadPaths = 220,
    maxWalkPaths = 280,
} = {}) {
    const seen = new Set();
    const tramSegs = [];
    const roadSegs = [];
    const walkSegs = [];

    for (const f of roadFeatures || []) {
        const props = f?.properties || {};
        const tags = props.tags || {};
        const railType = String(props.railway_type || props.railway || '').toLowerCase();
        const hwType = String(props.highway_type || props.highway || '').toLowerCase();
        const tunTag = String(props.tunnel || tags.tunnel || '').toLowerCase();
        const brTag = String(props.bridge || tags.bridge || '').toLowerCase();
        const layerNum = Number(props.layer ?? tags.layer);
        if ((tunTag && tunTag !== 'no' && tunTag !== 'false' && tunTag !== 'building_passage')
            || (Number.isFinite(layerNum) && layerNum <= -1)) {
            continue;
        }
        if ((brTag && brTag !== 'no' && brTag !== 'false') || (Number.isFinite(layerNum) && layerNum >= 1)) {
            continue;
        }

        const cl = props.centerline_geometry;
        if (!cl) continue;
        const lines = cl.type === 'LineString'
            ? [cl.coordinates]
            : cl.type === 'MultiLineString'
                ? cl.coordinates
                : [];
        if (!lines.length) continue;

        const key = `${props.osm_id ?? ''}:${railType || hwType}:${lines[0]?.[0]?.[0]?.toFixed?.(5) ?? ''}`;
        if (props.osm_id != null && seen.has(key)) continue;
        if (props.osm_id != null) seen.add(key);

        if (railType === 'tram' || railType === 'light_rail') {
            for (const coords of lines) {
                if (coords.length >= 2) tramSegs.push({ coords, meta: { oneway: false, groupKey: 'tram' } });
            }
        } else if (DRIVABLE_TRAFFIC_HIGHWAYS.has(hwType) && !railType) {
            const ow = String(props.oneway ?? tags.oneway ?? '').toLowerCase();
            const isOneway = ow === 'yes' || ow === 'true' || ow === '1' || ow === '-1';
            const reverseOneway = ow === '-1';
            const lanes = Number(tags.lanes) || (hwType === 'primary' ? 3 : hwType === 'secondary' ? 2 : 2);
            const halfW = Number(props.width_meters) ? Number(props.width_meters) * 0.5 : (lanes >= 3 ? 5.0 : 3.6);
            for (const rawCoords of lines) {
                if (rawCoords.length < 2) continue;
                const coords = reverseOneway ? rawCoords.slice().reverse() : rawCoords;
                roadSegs.push({
                    coords,
                    meta: {
                        oneway: isOneway,
                        lanes,
                        halfW,
                        groupKey: isOneway ? 'ow' : 'tw',
                    },
                });
                // Generate sidewalk walkway along one side of major urban streets
                if (hwType === 'primary' || hwType === 'secondary' || hwType === 'tertiary') {
                    walkSegs.push({
                        coords: offsetGeoLineRight(coords, halfW + 1.15),
                        meta: { oneway: false, groupKey: 'walk' },
                    });
                }
            }
        } else if (PEDESTRIAN_HIGHWAYS.has(hwType) && !railType) {
            for (const coords of lines) {
                if (coords.length >= 2) walkSegs.push({ coords, meta: { oneway: false, groupKey: 'walk' } });
            }
        }
    }

    const trams = stitchPolylines(tramSegs, {
        maxGapM: 3.5,
        minCosAngle: 0.6,
        minLengthM: 45,
        allowReverse: true,
        maxPaths: maxTramPaths,
    }).map(p => ({ coords: p.coords, lengthM: p.lengthM }));

    const stitchedRoads = stitchPolylines(roadSegs, {
        maxGapM: 3.0,
        minCosAngle: 0.65,
        minLengthM: 45,
        allowReverse: true,
        maxPaths: maxRoadPaths,
    });

    // Emit directed driving lanes: oneway avenues keep 1–2 lanes; two-way roads emit both right-hand lanes.
    const roads = [];
    for (const p of stitchedRoads) {
        if (p.meta?.oneway) {
            if ((p.meta?.lanes || 1) >= 2) {
                roads.push({ coords: roundCoords(offsetGeoLineRight(p.coords, -1.5)), lengthM: p.lengthM });
                roads.push({ coords: roundCoords(offsetGeoLineRight(p.coords, 1.5)), lengthM: p.lengthM });
            } else {
                roads.push({ coords: p.coords, lengthM: p.lengthM });
            }
        } else {
            roads.push({ coords: roundCoords(offsetGeoLineRight(p.coords, 1.55)), lengthM: p.lengthM });
            roads.push({ coords: roundCoords(offsetGeoLineRight(p.coords.slice().reverse(), 1.55)), lengthM: p.lengthM });
        }
    }

    const walks = stitchPolylines(walkSegs, {
        maxGapM: 3.5,
        minCosAngle: 0.55,
        minLengthM: 25,
        allowReverse: true,
        maxPaths: maxWalkPaths,
    }).map(p => ({ coords: p.coords, lengthM: p.lengthM }));

    return {
        contract: 'station3d-baked-traffic-network-v1',
        version: 1,
        trams,
        roads,
        walks,
    };
}

// Samples XZ position and unit tangent along a pre-projected local polyline at distanceM.
export function sampleLocalPolyline(path, distanceM, out) {
    const cum = path.cum;
    const pts = path.pts;
    const count = cum.length;
    if (count < 2) return false;
    const total = cum[count - 1];
    if (!(total > 0.01)) return false;
    const d = Math.max(0, Math.min(total, distanceM));
    let lo = 0;
    let hi = count - 2;
    while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (cum[mid] <= d) lo = mid;
        else hi = mid - 1;
    }
    const segLen = cum[lo + 1] - cum[lo];
    const t = segLen > 1e-4 ? (d - cum[lo]) / segLen : 0;
    const ax = pts[lo * 2];
    const az = pts[lo * 2 + 1];
    const bx = pts[(lo + 1) * 2];
    const bz = pts[(lo + 1) * 2 + 1];
    const dx = bx - ax;
    const dz = bz - az;
    const len = Math.hypot(dx, dz) || 1;
    out.x = ax + dx * t;
    out.z = az + dz * t;
    out.tx = dx / len;
    out.tz = dz / len;
    return true;
}
