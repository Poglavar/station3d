// Puts the city's trams on the rails that are drawn. Their tracks come from OpenStreetMap.
// Where a project lays its own rails along the same street, those are the ones to be seen,
// at the project's own spacing, so the trams take them over. Two tracks that the map draws
// closer together than two trams are wide are moved apart just enough to pass.
//
// Paths are those of projectNetworkPaths: { pts: [x, z, …], cum, total, stops, … }, driven
// from their first point to their last, x east and z south.

import { finiteOrNull, geoToLocal } from './math.js';
import { ridingTrackCenterOffsetM } from './planner-station-flare.js';
import { getRenderedTrackCount, getTrackGaugeMeters } from '../world/tram-trackbed-dimensions.js';

const STEP_M = 4;
const CELL_M = 40;
const REACH_M = 9;
const FULL_SHIFT_M = 2.4;     // the map is hardly ever further off than this (2.1 m on Sarajevska)
const NO_SHIFT_M = 3.2;       // beyond this it is another track
const END_FADE_M = 25;
const ALONG_DOT = Math.cos(12 * Math.PI / 180);
const ACROSS_DOT = Math.cos(28 * Math.PI / 180);
const SURFACE_M = 3;

const PASSING_M = 2.52;       // between the centres of two trams that just clear each other
const APART_FROM_M = 1.7;     // closer than this, the tracks are about to join
const APART_FULL_M = 2;
const OPPOSITE_DOT = -0.97;

const ramp = (value, zeroAt, oneAt) => Math.max(0, Math.min(1, (value - zeroAt) / (oneAt - zeroAt)));

// A grid of segments { ax, az, tx, tz, lengthM, … } to look up by place.
class SegmentGrid {
    constructor(segments) {
        this.cells = new Map();
        for (const segment of segments) {
            const bx = segment.ax + segment.tx * segment.lengthM;
            const bz = segment.az + segment.tz * segment.lengthM;
            const cell = value => Math.floor(value / CELL_M);
            for (let i = cell(Math.min(segment.ax, bx) - REACH_M); i <= cell(Math.max(segment.ax, bx) + REACH_M); i += 1) {
                for (let j = cell(Math.min(segment.az, bz) - REACH_M); j <= cell(Math.max(segment.az, bz) + REACH_M); j += 1) {
                    const key = `${i},${j}`;
                    if (!this.cells.has(key)) this.cells.set(key, []);
                    this.cells.get(key).push(segment);
                }
            }
        }
    }

    near(x, z) {
        return this.cells.get(`${Math.floor(x / CELL_M)},${Math.floor(z / CELL_M)}`) || [];
    }
}

function nearestOn(segment, x, z) {
    const alongM = Math.max(0, Math.min(segment.lengthM, (x - segment.ax) * segment.tx + (z - segment.az) * segment.tz));
    const qx = segment.ax + segment.tx * alongM;
    const qz = segment.az + segment.tz * alongM;
    return { alongM, x: qx, z: qz, distanceM: Math.hypot(x - qx, z - qz) };
}

function segmentsOf(points, extra) {
    const segments = [];
    let fromM = 0;
    for (let i = 1; i < points.length; i += 1) {
        const [a, b] = [points[i - 1], points[i]];
        const lengthM = Math.hypot(b.x - a.x, b.z - a.z);
        if (lengthM < 1e-3) continue;
        segments.push({ ax: a.x, az: a.z, tx: (b.x - a.x) / lengthM, tz: (b.z - a.z) / lengthM, lengthM, fromM, ...extra(i) });
        fromM += lengthM;
    }
    return segments;
}

// The project's double tracks of this gauge where they lie in the street.
function streetTrackSegments(features, { anchorLon, anchorLat, gaugeM }) {
    return (features || []).flatMap((feature) => {
        const properties = feature?.properties || {};
        const coordinates = feature?.geometry?.type === 'LineString' ? feature.geometry.coordinates : [];
        if (getRenderedTrackCount(properties) < 2) return [];
        if (Math.abs(getTrackGaugeMeters(properties) - gaugeM) > 0.05) return [];
        const runs = (properties.railCivilRuns || []).filter(run => (
            ['tunnel', 'viaduct', 'bridge'].includes(String(run?.structure ?? run?.regime ?? run?.type).toLowerCase())));
        const chainagesM = properties.railSourceChainagesM;
        const relative = properties.elevationMode !== 'absolute';
        const isHigh = i => relative && Math.abs(finiteOrNull(coordinates[i][2]) ?? 0) > SURFACE_M;
        const inStreet = (i) => {
            if (isHigh(i - 1) || isHigh(i)) return false;
            const atM = (chainagesM?.[i - 1] + chainagesM?.[i]) / 2;
            return !runs.some(run => atM > (run.startM ?? run.fromM) && atM < (run.endM ?? run.toM));
        };
        const points = coordinates.map(([lon, lat]) => geoToLocal(lon, lat, anchorLon, anchorLat));
        const segments = segmentsOf(points, i => ({ properties, street: inStreet(i) }));
        // How far each piece is from the nearest place where the track leaves the street or ends.
        let sinceM = 0;
        for (const segment of segments) {
            segment.fromEndM = segment.street ? sinceM : 0;
            sinceM = segment.street ? sinceM + segment.lengthM : 0;
        }
        let untilM = 0;
        for (const segment of segments.slice().reverse()) {
            segment.toEndM = segment.street ? untilM : 0;
            untilM = segment.street ? untilM + segment.lengthM : 0;
        }
        return segments.filter(segment => segment.street);
    });
}

// The path with a point at least every STEP_M, each knowing where it was along the old one.
function densified({ pts, cum }) {
    const points = [];
    for (let i = 0; i < cum.length; i += 1) {
        if (i > 0) {
            const lengthM = cum[i] - cum[i - 1];
            const parts = Math.max(1, Math.ceil(lengthM / STEP_M));
            for (let k = 1; k < parts; k += 1) {
                const u = k / parts;
                points.push({
                    x: pts[i * 2 - 2] + (pts[i * 2] - pts[i * 2 - 2]) * u,
                    z: pts[i * 2 - 1] + (pts[i * 2 + 1] - pts[i * 2 - 1]) * u,
                    wasM: cum[i - 1] + lengthM * u,
                    from: u < 0.5 ? i - 1 : i,
                });
            }
        }
        points.push({ x: pts[i * 2], z: pts[i * 2 + 1], wasM: cum[i], from: i });
    }
    return points;
}

function withTangents(points) {
    return points.map((point, i) => {
        const a = points[Math.max(0, i - 1)];
        const b = points[Math.min(points.length - 1, i + 1)];
        const lengthM = Math.hypot(b.x - a.x, b.z - a.z) || 1;
        return { ...point, tx: (b.x - a.x) / lengthM, tz: (b.z - a.z) / lengthM };
    });
}

function rebuilt(path, points) {
    const pts = new Float32Array(points.length * 2);
    const cum = new Float32Array(points.length);
    const bounds = { minX: Infinity, maxX: -Infinity, minZ: Infinity, maxZ: -Infinity };
    let total = 0;
    points.forEach((point, i) => {
        pts[i * 2] = point.x;
        pts[i * 2 + 1] = point.z;
        if (i > 0) total += Math.hypot(point.x - points[i - 1].x, point.z - points[i - 1].z);
        cum[i] = total;
        bounds.minX = Math.min(bounds.minX, point.x);
        bounds.maxX = Math.max(bounds.maxX, point.x);
        bounds.minZ = Math.min(bounds.minZ, point.z);
        bounds.maxZ = Math.max(bounds.maxZ, point.z);
    });
    const nowAt = (wasM) => {
        const i = points.findIndex(point => point.wasM >= wasM);
        if (i <= 0) return i ? total : 0;
        const [a, b] = [points[i - 1], points[i]];
        return cum[i - 1] + (cum[i] - cum[i - 1]) * (wasM - a.wasM) / ((b.wasM - a.wasM) || 1);
    };
    const perPoint = flags => (flags ? Uint8Array.from(points, point => flags[point.from]) : flags);
    return {
        ...path,
        ...bounds,
        pts,
        cum,
        total,
        stops: path.stops.map(nowAt),
        tunnelFlags: perPoint(path.tunnelFlags),
        bridgeFlags: perPoint(path.bridgeFlags),
    };
}

// Moves the points of each path by shiftAt(point) → { x, z } or null. Paths that meet keep
// meeting: a place shared by several, driven the same way, is moved once for all of them.
function moved(paths, isNear, shiftAt) {
    const shared = new Map();
    return paths.map((path) => {
        if (!path || !isNear(path)) return path;
        let any = false;
        const points = withTangents(densified(path));
        const shifted = points.map((point, i) => {
            const isEnd = i === 0 || i === points.length - 1;
            const key = isEnd && `${Math.round(point.x * 20)},${Math.round(point.z * 20)},${Math.round(Math.atan2(point.tz, point.tx) * 2)}`;
            const shift = isEnd && shared.has(key) ? shared.get(key) : shiftAt(point);
            if (isEnd) shared.set(key, shift);
            if (!shift || Math.hypot(shift.x, shift.z) < 1e-3) return point;
            any = true;
            return { ...point, x: point.x + shift.x, z: point.z + shift.z };
        });
        return any ? rebuilt(path, shifted) : path;
    });
}

function onProjectRails(paths, features, options) {
    const segments = streetTrackSegments(features, options);
    if (!segments.length) return paths;
    const grid = new SegmentGrid(segments);
    const isNear = ({ minX, maxX, minZ, maxZ }) => segments.some(segment => (
        Math.min(segment.ax, segment.ax + segment.tx * segment.lengthM) - REACH_M < maxX
        && Math.max(segment.ax, segment.ax + segment.tx * segment.lengthM) + REACH_M > minX
        && Math.min(segment.az, segment.az + segment.tz * segment.lengthM) - REACH_M < maxZ
        && Math.max(segment.az, segment.az + segment.tz * segment.lengthM) + REACH_M > minZ));
    return moved(paths, isNear, (point) => {
        let best = null;
        for (const segment of grid.near(point.x, point.z)) {
            const at = nearestOn(segment, point.x, point.z);
            if (at.distanceM > REACH_M || (best && at.distanceM >= best.at.distanceM)) continue;
            best = { segment, at };
        }
        if (!best) return null;
        const { segment, at } = best;
        const dot = point.tx * segment.tx + point.tz * segment.tz;
        const way = Math.sign(dot);
        const offsetM = ridingTrackCenterOffsetM(segment.properties, at.x, at.z, options.stationFlares);
        // Trams keep right: seen along +t, right is (-tz, tx).
        const x = at.x - segment.tz * way * offsetM - point.x;
        const z = at.z + segment.tx * way * offsetM - point.z;
        const weight = ramp(Math.abs(dot), ACROSS_DOT, ALONG_DOT)
            * ramp(Math.hypot(x, z), NO_SHIFT_M, FULL_SHIFT_M)
            * ramp(Math.min(segment.fromEndM + at.alongM, segment.toEndM + segment.lengthM - at.alongM), 0, END_FADE_M);
        return weight > 0 ? { x: x * weight, z: z * weight } : null;
    });
}

function farEnoughApart(paths) {
    const segments = paths.flatMap((path) => {
        if (!path) return [];
        const points = Array.from(path.cum, (_, i) => ({ x: path.pts[i * 2], z: path.pts[i * 2 + 1] }));
        return segmentsOf(points, () => ({}));
    });
    const grid = new SegmentGrid(segments);
    return moved(paths, () => true, (point) => {
        let nearestM = Infinity;
        for (const segment of grid.near(point.x, point.z)) {
            if (point.tx * segment.tx + point.tz * segment.tz > OPPOSITE_DOT) continue;
            const at = nearestOn(segment, point.x, point.z);
            // Only a track to the left: there is nothing to pass on one's own.
            const leftM = (at.x - point.x) * point.tz - (at.z - point.z) * point.tx;
            if (leftM > 0.5 && at.distanceM < nearestM) nearestM = at.distanceM;
        }
        if (nearestM >= PASSING_M) return null;
        const byM = (PASSING_M - nearestM) / 2 * ramp(nearestM, APART_FROM_M, APART_FULL_M);
        return { x: -point.tz * byM, z: point.tx * byM };
    });
}

// features are the project's tracks, gaugeM the city's, stationFlares those the rails were built with.
export function alignTramPaths(paths, features, { anchorLon, anchorLat, gaugeM = 1, stationFlares = [] }) {
    return farEnoughApart(onProjectRails(paths, features, { anchorLon, anchorLat, gaugeM, stationFlares }));
}
