// Compiles directed lane-topology tiles (surfaceLanes, lanes, connections,
// signals, nodes) into exact 3D carriageway polygons with quintic diagonal
// width tapers, curb outlines, clipped longitudinal lane dividers, stop lines,
// and painted turn arrows. Pure JS with no DOM or Three.js dependencies.

import { Clipper64, ClipType, FillRule, PolyTree64 } from 'clipper2-ts';
import { classifyWayRegime } from './baked-way-regime.js';
import { inferLaneConnections } from './lane-connection-inference.js';
import { openSolidLines } from './solid-line-openings.js';
import { finiteOrNull, geoToLocal, localToGeo } from './math.js';

const CLIP_SCALE = 1000; // 1 mm precision in local planar metres
const MIN_POLYGON_AREA_M2 = 0.08;
const CORRIDOR_MITRE_LIMIT = 4;
const MOTORWAY_EDGE_LINE_TYPES = new Set(['motorway', 'motorway_link', 'trunk', 'trunk_link']);

const ARROW_MIN_JUNCTION_DEGREE = 3;
const ARROW_SETBACK_M = 9;
const ARROW_MIN_LANE_LENGTH_M = 14;
const ARROW_SHAFT_HALF_W = 0.135;

// Central European solid filled-head road arrows:
// sturdy shaft joined cleanly to a solid filled triangular/delta arrowhead.
function buildSolidArrowHeadPoly(tip, dir, headLenM, halfBaseW) {
    const len = Math.hypot(dir[0], dir[1]) || 1;
    const ux = dir[0] / len;
    const uy = dir[1] / len;
    const rx = uy;
    const ry = -ux;
    const bx = tip[0] - ux * headLenM;
    const by = tip[1] - uy * headLenM;
    return [
        [tip[0], tip[1]],
        [bx + rx * halfBaseW, by + ry * halfBaseW],
        [bx - rx * halfBaseW, by - ry * halfBaseW],
    ];
}

function buildRibbonStripPoly(spine, halfW) {
    if (!Array.isArray(spine) || spine.length < 2) return null;
    const left = [];
    const right = [];
    for (let i = 0; i < spine.length; i += 1) {
        const prev = spine[Math.max(0, i - 1)];
        const next = spine[Math.min(spine.length - 1, i + 1)];
        const dx = next[0] - prev[0];
        const dy = next[1] - prev[1];
        const len = Math.hypot(dx, dy) || 1;
        const rx = dy / len;
        const ry = -dx / len;
        left.push([spine[i][0] - rx * halfW, spine[i][1] - ry * halfW]);
        right.push([spine[i][0] + rx * halfW, spine[i][1] + ry * halfW]);
    }
    return [...left, ...right.reverse()];
}

const clamp = (value, low, high) => Math.max(low, Math.min(high, value));
const dot2 = (a, b) => a[0] * b[0] + a[1] * b[1];
const unit2 = angle => [Math.cos(angle), Math.sin(angle)];
const poseXY = pose => [pose.x, pose.y];

export function getLaneTopologyEndpoint(worldProfileOrProvider) {
    const config = worldProfileOrProvider?.laneTopology
        ?? worldProfileOrProvider?.worldProfile?.laneTopology;
    if (!config) return null;
    if (config === true) return 'roads/lane-topology';
    if (typeof config === 'string' && config.trim()) {
        return config.trim().replace(/^\/+|\/+$/g, '');
    }
    if (typeof config === 'object' && typeof config.endpoint === 'string' && config.endpoint.trim()) {
        return config.endpoint.trim().replace(/^\/+|\/+$/g, '');
    }
    return null;
}

export function decodeLaneTopologyTileBody(buffer) {
    if (!buffer) return { features: [] };
    let parsed = buffer;
    if (typeof buffer === 'string') {
        parsed = JSON.parse(buffer);
    } else if (buffer instanceof ArrayBuffer || ArrayBuffer.isView(buffer)) {
        parsed = JSON.parse(new TextDecoder().decode(buffer));
    }
    if (
        parsed
        && typeof parsed === 'object'
        && Array.isArray(parsed.features)
        && !Array.isArray(parsed.lanes)
        && !Array.isArray(parsed.surfaceLanes)
    ) {
        return parsed;
    }
    const features = parsed && typeof parsed === 'object' ? [parsed] : [];
    return { features };
}

export function mergeLaneTopologyTiles(tiles) {
    const coveredWayIds = new Set();
    const surfaceLanes = new Map();
    const lanes = new Map();
    const connections = new Map();
    const signals = new Map();
    const nodes = new Map();
    const tramTracks = new Map();
    const markings = new Map();
    let nonEmptyTiles = 0;
    let preSolvedTiles = 0;

    for (const tile of tiles || []) {
        if (!tile || typeof tile !== 'object') continue;
        const hasGeometry = Boolean(tile.lanes?.length || tile.surfaceLanes?.length || tile.connections?.length);
        if (hasGeometry) {
            nonEmptyTiles += 1;
            if ((Number(tile.surfaceGeometryVersion) || 0) >= 1 && Array.isArray(tile.markings)) {
                preSolvedTiles += 1;
            }
        }
        for (const wayId of tile.coveredWayIds || []) {
            if (wayId != null && wayId !== '') coveredWayIds.add(String(wayId));
        }
        for (const item of tile.surfaceLanes || []) {
            if (item?.sourceWayId != null && item.sourceWayId !== '') {
                coveredWayIds.add(String(item.sourceWayId));
            }
            if (item?.id && !surfaceLanes.has(item.id)) surfaceLanes.set(item.id, item);
        }
        for (const item of tile.lanes || []) {
            if (item?.sourceWayId != null && item.sourceWayId !== '') {
                coveredWayIds.add(String(item.sourceWayId));
            }
            if (item?.id && !lanes.has(item.id)) lanes.set(item.id, item);
        }
        for (const item of tile.connections || []) {
            if (item?.id && !connections.has(item.id)) connections.set(item.id, item);
        }
        for (const item of tile.signals || []) {
            if (!item?.id) continue;
            const prev = signals.get(item.id);
            if (!prev || (item.controls?.length || 0) > (prev.controls?.length || 0)) {
                signals.set(item.id, item);
            }
        }
        for (const item of tile.nodes || []) {
            if (item?.id && !nodes.has(item.id)) nodes.set(item.id, item);
        }
        for (const item of tile.tramTracks || []) {
            if (item?.id && !tramTracks.has(item.id)) tramTracks.set(item.id, item);
        }
        for (const item of tile.markings || []) {
            if (!item || !Array.isArray(item.points) || item.points.length < 2) continue;
            const first = item.points[0];
            const last = item.points[item.points.length - 1];
            const key = `${item.kind || ''}|${item.dashed ? 1 : 0}|${item.filled ? 1 : 0}|${item.laneId || ''}|`
                + `${Math.round((Number(first?.[0]) || 0) * 1e5)},${Math.round((Number(first?.[1]) || 0) * 1e5)}|`
                + `${Math.round((Number(last?.[0]) || 0) * 1e5)},${Math.round((Number(last?.[1]) || 0) * 1e5)}`;
            if (!markings.has(key)) markings.set(key, item);
        }
    }

    const surfaceGeometryVersion = nonEmptyTiles > 0 && preSolvedTiles === nonEmptyTiles ? 1 : 0;

    return {
        surfaceGeometryVersion,
        coveredWayIds: [...coveredWayIds],
        surfaceLanes: [...surfaceLanes.values()],
        lanes: [...lanes.values()],
        connections: [...connections.values()],
        signals: [...signals.values()],
        nodes: [...nodes.values()],
        tramTracks: [...tramTracks.values()],
        markings: [...markings.values()],
    };
}

// Offset a 2D polyline in right-handed East/North planar metres (+offset = left of travel).
export function offsetPolylinePlanar(pointsXY, offset) {
    if (!Array.isArray(pointsXY) || pointsXY.length < 2) return null;
    const normals = [];
    for (let i = 0; i < pointsXY.length - 1; i += 1) {
        const dx = pointsXY[i + 1][0] - pointsXY[i][0];
        const dy = pointsXY[i + 1][1] - pointsXY[i][1];
        const length = Math.hypot(dx, dy);
        if (length < 1e-9) continue;
        normals.push({
            index: i,
            normal: [-dy / length, dx / length],
            direction: [dx / length, dy / length],
        });
    }
    if (!normals.length) return null;

    const move = (pt, normal, dist) => [pt[0] + normal[0] * dist, pt[1] + normal[1] * dist];
    const result = [move(pointsXY[normals[0].index], normals[0].normal, offset)];

    for (let i = 1; i < normals.length; i += 1) {
        const previous = normals[i - 1];
        const next = normals[i];
        const vertex = pointsXY[next.index];
        const mx = previous.normal[0] + next.normal[0];
        const my = previous.normal[1] + next.normal[1];
        const mitreLength = Math.hypot(mx, my);
        const cross = previous.direction[0] * next.direction[1] - previous.direction[1] * next.direction[0];
        const onOutside = cross > 0 ? offset < 0 : offset > 0;
        const bevel = () => {
            result.push(
                move(vertex, previous.normal, offset),
                move(vertex, next.normal, offset),
            );
        };

        if (mitreLength < 1e-9 || onOutside || Math.abs(cross) < 1e-12) {
            bevel();
            continue;
        }
        const mitre = [mx / mitreLength, my / mitreLength];
        const cosHalf = mitre[0] * previous.normal[0] + mitre[1] * previous.normal[1];
        if (Math.abs(cosHalf) < 1 / CORRIDOR_MITRE_LIMIT) {
            bevel();
            continue;
        }
        result.push(move(vertex, mitre, offset / cosHalf));
    }

    const last = normals[normals.length - 1];
    result.push(move(pointsXY[last.index + 1], last.normal, offset));
    return result;
}

export function createPlanarPath(points) {
    const clean = [];
    for (let i = 0; i < (points?.length || 0); i += 1) {
        const p = points[i];
        if (!Array.isArray(p) || !Number.isFinite(p[0]) || !Number.isFinite(p[1])) continue;
        if (!clean.length || i === points.length - 1
            || Math.hypot(p[0] - clean[clean.length - 1][0], p[1] - clean[clean.length - 1][1]) > 0.025) {
            clean.push(p);
        }
    }
    if (clean.length > 2) {
        const a = clean[clean.length - 1];
        const b = clean[clean.length - 2];
        if (Math.hypot(a[0] - b[0], a[1] - b[1]) <= 0.025) clean.splice(-2, 1);
    }
    const arcs = [0];
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (let i = 0; i < clean.length; i += 1) {
        const p = clean[i];
        if (p[0] < minX) minX = p[0];
        if (p[1] < minY) minY = p[1];
        if (p[0] > maxX) maxX = p[0];
        if (p[1] > maxY) maxY = p[1];
        if (i > 0) {
            arcs.push(arcs[i - 1] + Math.hypot(p[0] - clean[i - 1][0], p[1] - clean[i - 1][1]));
        }
    }
    return {
        points: clean,
        arcs,
        bounds: [minX, minY, maxX, maxY],
        length: arcs[arcs.length - 1] || 0,
    };
}

export function samplePlanarPath(route, distance) {
    if (!route?.points?.length) return { x: 0, y: 0, angle: 0 };
    if (route.points.length === 1) {
        return { x: route.points[0][0], y: route.points[0][1], angle: route.heading || 0 };
    }
    const s = clamp(distance, 0, route.length);
    let lo = 1;
    let hi = route.arcs.length - 1;
    while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (route.arcs[mid] < s) lo = mid + 1;
        else hi = mid;
    }
    const a = route.points[lo - 1];
    const b = route.points[lo];
    const span = route.arcs[lo] - route.arcs[lo - 1] || 1;
    const t = (s - route.arcs[lo - 1]) / span;
    return {
        x: a[0] + (b[0] - a[0]) * t,
        y: a[1] + (b[1] - a[1]) * t,
        angle: route.heading ?? Math.atan2(b[1] - a[1], b[0] - a[0]),
    };
}

export function slicePlanarPath(route, start, end) {
    if (!route?.points?.length) return createPlanarPath([]);
    const lo = clamp(Math.min(start, end), 0, route.length);
    const hi = clamp(Math.max(start, end), 0, route.length);
    const interior = [];
    for (let i = 0; i < route.points.length; i += 1) {
        if (route.arcs[i] > lo && route.arcs[i] < hi) interior.push(route.points[i]);
    }
    return createPlanarPath([
        poseXY(samplePlanarPath(route, lo)),
        ...interior,
        poseXY(samplePlanarPath(route, hi)),
    ]);
}

export function nearestOnPlanarPath(route, xy) {
    let best = null;
    for (let i = 1; i < (route?.points?.length || 0); i += 1) {
        const a = route.points[i - 1];
        const b = route.points[i];
        const dx = b[0] - a[0];
        const dy = b[1] - a[1];
        const length2 = dx * dx + dy * dy;
        const t = length2 ? clamp(((xy[0] - a[0]) * dx + (xy[1] - a[1]) * dy) / length2, 0, 1) : 0;
        const x = a[0] + dx * t;
        const y = a[1] + dy * t;
        const distance = Math.hypot(xy[0] - x, xy[1] - y);
        if (!best || distance < best.distance) {
            best = {
                s: route.arcs[i - 1] + Math.sqrt(length2) * t,
                x,
                y,
                distance,
                angle: Math.atan2(dy, dx),
            };
        }
    }
    if (!best && route?.points?.length) {
        return {
            s: 0,
            x: route.points[0][0],
            y: route.points[0][1],
            distance: Math.hypot(xy[0] - route.points[0][0], xy[1] - route.points[0][1]),
            angle: route.heading || 0,
        };
    }
    return best;
}

function mapStation(route, sourceS) {
    const map = route.stationMap;
    if (!map?.length) return clamp(sourceS, 0, route.length);
    const s = clamp(sourceS, map[0].source, map[map.length - 1].source);
    let i = 1;
    while (i < map.length && map[i].source < s) i += 1;
    const a = map[i - 1];
    const b = map[i];
    const t = (s - a.source) / (b.source - a.source || 1);
    return a.route + (b.route - a.route) * t;
}

export function roundPlanarCorners(source, { radius = 4, protectedStations = [], protectedRadius = 5 } = {}) {
    const raw = source.points;
    const sourceArcs = source.arcs;
    if (raw.length < 3 || radius <= 0) return source;
    const protectedAt = s => protectedStations.some(value => Math.abs(value - s) <= protectedRadius);
    const entries = [{ point: raw[0], source: 0 }];
    for (let i = 1; i < raw.length - 1; i += 1) {
        const a = raw[i - 1];
        const v = raw[i];
        const b = raw[i + 1];
        const inLen = Math.hypot(v[0] - a[0], v[1] - a[1]);
        const outLen = Math.hypot(b[0] - v[0], b[1] - v[1]);
        if (inLen < 0.05 || outLen < 0.05 || protectedAt(sourceArcs[i])) {
            entries.push({ point: v, source: sourceArcs[i] });
            continue;
        }
        const incoming = [(v[0] - a[0]) / inLen, (v[1] - a[1]) / inLen];
        const outgoing = [(b[0] - v[0]) / outLen, (b[1] - v[1]) / outLen];
        const turn = Math.acos(clamp(dot2(incoming, outgoing), -1, 1));
        if (turn < Math.PI / 6 || turn > Math.PI * 0.83) {
            entries.push({ point: v, source: sourceArcs[i] });
            continue;
        }
        const trim = Math.min(radius, inLen * 0.35, outLen * 0.35);
        const start = [v[0] - incoming[0] * trim, v[1] - incoming[1] * trim];
        const end = [v[0] + outgoing[0] * trim, v[1] + outgoing[1] * trim];
        const sourceStart = sourceArcs[i] - trim;
        const sourceEnd = sourceArcs[i] + trim;
        entries.push({ point: start, source: sourceStart });
        const controls = [
            start,
            [start[0] + incoming[0] * trim * 0.55, start[1] + incoming[1] * trim * 0.55],
            [end[0] - outgoing[0] * trim * 0.55, end[1] - outgoing[1] * trim * 0.55],
            end,
        ];
        const count = Math.max(4, Math.ceil(trim / 0.5));
        for (let j = 1; j <= count; j += 1) {
            const t = j / count;
            const u = 1 - t;
            const p = [
                controls[0][0] * u ** 3 + controls[1][0] * 3 * u * u * t + controls[2][0] * 3 * u * t * t + controls[3][0] * t ** 3,
                controls[0][1] * u ** 3 + controls[1][1] * 3 * u * u * t + controls[2][1] * 3 * u * t * t + controls[3][1] * t ** 3,
            ];
            entries.push({ point: p, source: sourceStart + (sourceEnd - sourceStart) * t });
        }
    }
    entries.push({ point: raw[raw.length - 1], source: source.length });
    const result = createPlanarPath(entries.map(entry => entry.point));
    result.stationMap = entries.map((entry, i) => ({
        source: entry.source,
        route: result.arcs[Math.min(i, result.arcs.length - 1)],
    }));
    return result;
}

export function quinticTaperPath(start, end, spacing = 0.75) {
    const a = poseXY(start);
    const b = poseXY(end);
    const t0 = unit2(start.angle);
    const t1 = unit2(end.angle);
    const angle = Math.atan2(t0[1] + t1[1], t0[0] + t1[0]);
    const axis = unit2(angle);
    const run = dot2([b[0] - a[0], b[1] - a[1]], axis);
    if (run < 0.05) {
        const route = createPlanarPath([a, b]);
        if (route.length < 0.2) route.heading = start.angle;
        return route;
    }
    const h0 = run / (5 * Math.max(0.15, dot2(t0, axis)));
    const h1 = run / (5 * Math.max(0.15, dot2(t1, axis)));
    const controls = [
        a,
        [a[0] + t0[0] * h0, a[1] + t0[1] * h0],
        [a[0] + 2 * t0[0] * h0, a[1] + 2 * t0[1] * h0],
        [b[0] - 2 * t1[0] * h1, b[1] - 2 * t1[1] * h1],
        [b[0] - t1[0] * h1, b[1] - t1[1] * h1],
        b,
    ];
    const count = Math.max(8, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / spacing));
    const points = [];
    for (let step = 0; step <= count; step += 1) {
        const t = step / count;
        const u = 1 - t;
        const weights = [
            u ** 5,
            5 * t * u ** 4,
            10 * t ** 2 * u ** 3,
            10 * t ** 3 * u ** 2,
            5 * t ** 4 * u,
            t ** 5,
        ];
        let px = 0;
        let py = 0;
        for (let i = 0; i < 6; i += 1) {
            px += controls[i][0] * weights[i];
            py += controls[i][1] * weights[i];
        }
        points.push([px, py]);
    }
    return createPlanarPath(points);
}

function availableTrimM(lane, atStart, stops) {
    const route = lane.path;
    let limit = Math.min(60, route.length * 0.45);
    for (const stop of stops.get(lane.id) || []) {
        limit = Math.min(limit, Math.max(0, (atStart ? stop : route.length - stop) - 0.1));
    }
    const anchor = samplePlanarPath(route, atStart ? 0 : route.length);
    const heading = unit2(anchor.angle);
    for (let distance = 1; distance <= limit; distance += 1) {
        const pose = samplePlanarPath(route, atStart ? distance : route.length - distance);
        if (dot2(heading, unit2(pose.angle)) < Math.cos(Math.PI / 12)) {
            return Math.max(0, distance - 1);
        }
    }
    return limit;
}

export function buildPlanarTopologyNetwork(sourceLanes, sourceConnections, nodes, signals = []) {
    const lanes = new Map([...sourceLanes].map(([id, lane]) => [
        id,
        {
            ...lane,
            rawPath: lane.path,
            sourceStops: [],
            startTrim: 0,
            endTrim: 0,
            startTaper: false,
            endTaper: false,
        },
    ]));
    const connections = new Map([...sourceConnections].map(([id, connection]) => [id, { ...connection }]));
    const stops = new Map();
    const sections = new Map();
    const groups = new Map();
    const starts = new Map();
    const ends = new Map();
    const nodeAxial = new Map();
    const sectionKey = lane => `${lane.sectionId}:${lane.direction}`;
    const add = (map, key, value) => {
        if (!map.has(key)) map.set(key, []);
        map.get(key).push(value);
    };

    for (const signal of signals || []) {
        for (const control of signal.controls || []) {
            const lane = lanes.get(control.laneId);
            if (lane && Number.isFinite(control.fraction)) {
                lane.sourceStops.push(clamp(control.fraction, 0, 1) * lane.path.length);
            }
        }
    }

    for (const lane of lanes.values()) {
        const rawStops = lane.sourceStops;
        lane.path = roundPlanarCorners(lane.path, { protectedStations: rawStops });
        lane.sourceStops = rawStops.map(sourceS => ({
            sourceS,
            station: mapStation(lane.path, sourceS),
        }));
        if (lane.sourceStops.length) {
            stops.set(lane.id, lane.sourceStops.map(stop => stop.station));
        }
        add(sections, sectionKey(lane), lane);
    }

    for (const connection of connections.values()) {
        const isAxial = ['continue', 'split', 'merge'].includes(connection.type);
        if (!nodeAxial.has(connection.nodeId)) nodeAxial.set(connection.nodeId, true);
        if (!isAxial) nodeAxial.set(connection.nodeId, false);
    }
    const isTransitionNode = (nodeId) => {
        const degree = nodes.get(nodeId)?.degree;
        if (degree === 2) return true;
        return degree >= 3 && degree <= 4 && nodeAxial.get(nodeId) === true;
    };

    for (const connection of connections.values()) {
        const from = lanes.get(connection.fromLaneId);
        const to = lanes.get(connection.toLaneId);
        if (!from || !to) continue;
        add(ends, connection.fromLaneId, connection);
        add(starts, connection.toLaneId, connection);
        if (!isTransitionNode(connection.nodeId)
            || !['continue', 'split', 'merge'].includes(connection.type)) continue;
        const key = `${connection.nodeId}|${sectionKey(from)}|${sectionKey(to)}`;
        if (!groups.has(key)) {
            groups.set(key, {
                from: sections.get(sectionKey(from)) || [],
                to: sections.get(sectionKey(to)) || [],
                moves: [],
            });
        }
        groups.get(key).moves.push(connection);
    }

    for (const group of groups.values()) {
        if (!group.from.length || !group.to.length) continue;
        const ids = new Set(group.moves.map(move => move.id));
        if (group.from.some(lane => (ends.get(lane.id) || []).some(move => !ids.has(move.id)))
            || group.to.some(lane => (starts.get(lane.id) || []).some(move => !ids.has(move.id)))) {
            continue;
        }
        let lateral = 0;
        let gap = Infinity;
        let separation = 0;
        let aligned = true;
        for (const move of group.moves) {
            const from = lanes.get(move.fromLaneId);
            const to = lanes.get(move.toLaneId);
            const a = samplePlanarPath(from.path, from.path.length);
            const b = samplePlanarPath(to.path, 0);
            const t0 = unit2(a.angle);
            const t1 = unit2(b.angle);
            if (dot2(t0, t1) < Math.cos(Math.PI / 7.2)) {
                aligned = false;
                break;
            }
            const axis = unit2(Math.atan2(t0[1] + t1[1], t0[0] + t1[0]));
            lateral = Math.max(lateral, Math.abs((b.x - a.x) * -axis[1] + (b.y - a.y) * axis[0]));
            gap = Math.min(gap, (b.x - a.x) * axis[0] + (b.y - a.y) * axis[1]);
            separation = Math.max(separation, Math.hypot(b.x - a.x, b.y - a.y));
        }
        if (!aligned) continue;
        const needed = lateral > 0.15 || group.from.length !== group.to.length;
        const length = needed
            ? clamp(Math.max(28, lateral * 8) - gap, 0, 60)
            : separation > 1e-5 ? Math.max(0, 4 - gap) : 0;
        const beforeLimit = Math.min(...group.from.map(lane => availableTrimM(lane, false, stops)));
        const afterLimit = Math.min(...group.to.map(lane => availableTrimM(lane, true, stops)));
        let before = Math.min(length / 2, beforeLimit);
        let after = Math.min(length / 2, afterLimit);
        before = Math.min(beforeLimit, length - after);
        after = Math.min(afterLimit, length - before);
        for (const lane of group.from) {
            lane.endTrim = before;
            if (needed || gap > 0.25) lane.endTaper = true;
        }
        for (const lane of group.to) {
            lane.startTrim = after;
            if (needed || gap > 0.25) lane.startTaper = true;
        }
        for (const move of group.moves) {
            move.geometryKind = needed ? 'taper' : 'continuation';
            move.portalGap = Math.max(0, gap);
        }
    }

    const cornerCandidates = new Map();
    for (const move of connections.values()) {
        if (move.geometryKind || nodes.get(move.nodeId)?.degree !== 2
            || !['continue', 'split', 'merge'].includes(move.type)) continue;
        const from = lanes.get(move.fromLaneId);
        const to = lanes.get(move.toLaneId);
        if (!from || !to || from.endTrim || to.startTrim) continue;
        const a = samplePlanarPath(from.path, from.path.length);
        const b = samplePlanarPath(to.path, 0);
        const gap = Math.hypot(b.x - a.x, b.y - a.y);
        const angle = Math.acos(clamp(dot2(unit2(a.angle), unit2(b.angle)), -1, 1));
        if (gap < 2 && angle >= Math.PI / 4 && angle <= Math.PI * 149 / 180) {
            const before = Math.min(3.5, availableTrimM(from, false, stops));
            const after = Math.min(3.5, availableTrimM(to, true, stops));
            if (before >= 0.25 && after >= 0.25) cornerCandidates.set(move, { before, after });
        }
    }

    let changed;
    do {
        changed = false;
        for (const move of [...cornerCandidates.keys()]) {
            const hasUnsmoothedNeighbor = (ends.get(move.fromLaneId) || []).some(other => !cornerCandidates.has(other))
                || (starts.get(move.toLaneId) || []).some(other => !cornerCandidates.has(other));
            if (hasUnsmoothedNeighbor) {
                cornerCandidates.delete(move);
                changed = true;
            }
        }
    } while (changed);

    const cornerTrims = new Map();
    const setCornerTrim = (laneId, atStart, amount) => {
        if (!cornerTrims.has(laneId)) cornerTrims.set(laneId, { start: 0, end: 0 });
        const trim = cornerTrims.get(laneId);
        trim[atStart ? 'start' : 'end'] = Math.max(trim[atStart ? 'start' : 'end'], amount);
    };
    for (const [move, availableTrim] of cornerCandidates) {
        const from = lanes.get(move.fromLaneId);
        const to = lanes.get(move.toLaneId);
        setCornerTrim(from.id, false, availableTrim.before);
        setCornerTrim(to.id, true, availableTrim.after);
        move.geometryKind = 'corner';
    }
    for (const [laneId, trim] of cornerTrims) {
        const lane = lanes.get(laneId);
        lane.startTrim = Math.max(lane.startTrim, trim.start);
        lane.endTrim = Math.max(lane.endTrim, trim.end);
    }

    for (const lane of lanes.values()) {
        if (lane.startTrim || lane.endTrim) {
            lane.path = slicePlanarPath(lane.path, lane.startTrim, lane.path.length - lane.endTrim);
            lane.sourceStops = lane.sourceStops.map(stop => ({
                ...stop,
                station: stop.station - lane.startTrim,
            }));
        }
    }

    for (const move of connections.values()) {
        const from = lanes.get(move.fromLaneId);
        const to = lanes.get(move.toLaneId);
        if (!from || !to) continue;
        const start = samplePlanarPath(from.path, from.path.length);
        const end = samplePlanarPath(to.path, 0);
        if (!move.geometryKind && nodes.get(move.nodeId)?.degree === 2
            && ['continue', 'split', 'merge'].includes(move.type)
            && Math.hypot(end.x - start.x, end.y - start.y) < 0.2
            && Math.cos(end.angle - start.angle) > Math.cos(Math.PI / 7.2)) {
            move.geometryKind = 'continuation';
        }
        if (move.geometryKind) move.path = quinticTaperPath(start, end);
    }

    return { lanes, connections };
}

function buildPlanarSurfaceRibbons(network, projectedSurfaceLanes) {
    const lanes = projectedSurfaceLanes.map((source) => {
        let route = roundPlanarCorners(source.path);
        const lane = network.lanes.get(source.id);
        if (lane?.startTrim || lane?.endTrim || lane?.startTaper || lane?.endTaper) {
            const start = (lane.startTrim || lane.startTaper) && lane.path.points.length
                ? nearestOnPlanarPath(route, lane.path.points[0]).s
                : 0;
            const end = (lane.endTrim || lane.endTaper) && lane.path.points.length
                ? nearestOnPlanarPath(route, lane.path.points[lane.path.points.length - 1]).s
                : route.length;
            route = slicePlanarPath(route, start, end);
        }
        const width = Math.max(1.8, Number(source.width) || 3);
        return { ...source, width, startWidth: width, endWidth: width, path: route };
    });

    const connections = [];
    for (const connection of network.connections.values()) {
        if (connection.forbidden) continue;
        const from = network.lanes.get(connection.fromLaneId);
        const to = network.lanes.get(connection.toLaneId);
        if (!from || !to || !connection.path?.points?.length || connection.path.length < 0.03) continue;
        const startWidth = Math.max(1.8, Number(from.width) || 3);
        const endWidth = Math.max(1.8, Number(to.width) || startWidth);
        connections.push({
            ...connection,
            width: (startWidth + endWidth) * 0.5,
            startWidth,
            endWidth,
            sourceWayId: from.sourceWayId,
            toSourceWayId: to.sourceWayId,
            tags: from.tags || to.tags || {},
            highway: from.highway || to.highway || '',
        });
    }
    return { lanes, connections };
}

// Builds a flat-capped closed CCW ring (in right-handed East/North metres) around a planar ribbon,
// linearly interpolating half-width from startWidth to endWidth.
export function ribbonToClosedRingPlanar(route, startWidth, endWidth = startWidth, padM = 0.015) {
    if (!route?.points || route.points.length < 2 || route.length < 0.02) return null;
    const w0 = Math.max(0.5, Number(startWidth) || 3) * 0.5 + padM;
    const w1 = Math.max(0.5, Number(endWidth) || w0 * 2) * 0.5 + padM;
    if (Math.abs(w0 - w1) < 1e-4) {
        const left = offsetPolylinePlanar(route.points, w0);
        const right = offsetPolylinePlanar(route.points, -w0);
        if (!left || !right || left.length < 2 || right.length < 2) return null;
        // Right edge in travel direction + reversed left edge forms a CCW ring in East/North coordinates.
        return [...right, ...left.slice().reverse()];
    }

    const pts = route.points;
    const normals = [];
    for (let i = 0; i < pts.length; i += 1) {
        const prev = pts[Math.max(0, i - 1)];
        const next = pts[Math.min(pts.length - 1, i + 1)];
        const dx = next[0] - prev[0];
        const dy = next[1] - prev[1];
        const len = Math.hypot(dx, dy) || 1;
        normals.push([-dy / len, dx / len]);
    }
    const left = [];
    const right = [];
    const total = Math.max(1e-6, route.length);
    for (let i = 0; i < pts.length; i += 1) {
        const t = clamp((route.arcs[i] || 0) / total, 0, 1);
        const half = w0 + (w1 - w0) * t;
        const n = normals[i];
        left.push([pts[i][0] + n[0] * half, pts[i][1] + n[1] * half]);
        right.push([pts[i][0] - n[0] * half, pts[i][1] - n[1] * half]);
    }
    return [...right, ...left.reverse()];
}

function ringToPath64(ring) {
    const path = [];
    for (const pt of ring) {
        const x = Math.round(pt[0] * CLIP_SCALE);
        const y = Math.round(pt[1] * CLIP_SCALE);
        const prev = path[path.length - 1];
        if (!prev || prev.x !== x || prev.y !== y) path.push({ x, y });
    }
    if (path.length > 2) {
        const first = path[0];
        const last = path[path.length - 1];
        if (first.x === last.x && first.y === last.y) path.pop();
    }
    return path;
}

function path64ToRing(path) {
    const out = [];
    for (const pt of path || []) {
        out.push([Number(pt.x) / CLIP_SCALE, Number(pt.y) / CLIP_SCALE]);
    }
    return out;
}

function signedRingAreaPlanar(ring) {
    let area = 0;
    for (let i = 0, n = ring.length; i < n; i += 1) {
        const a = ring[i];
        const b = ring[(i + 1) % n];
        area += a[0] * b[1] - b[0] * a[1];
    }
    return area * 0.5;
}

function ensureRingOrientation(ring, wantCCW) {
    if (!Array.isArray(ring) || ring.length < 3) return [];
    const area = signedRingAreaPlanar(ring);
    if ((area > 0) !== wantCCW) return ring.slice().reverse();
    return ring;
}

function polyTreeToPolygons(tree, minArea = MIN_POLYGON_AREA_M2) {
    const out = [];
    const visitContainer = (container) => {
        for (let i = 0; i < container.count; i += 1) {
            const child = container.child(i);
            const polyPath = child.poly;
            if (!polyPath || polyPath.length < 3) continue;
            const outer = ensureRingOrientation(path64ToRing(polyPath), true);
            if (Math.abs(signedRingAreaPlanar(outer)) < minArea) continue;
            const holes = [];
            for (let j = 0; j < child.count; j += 1) {
                const holeNode = child.child(j);
                const holePath = holeNode.poly;
                if (holePath && holePath.length >= 3) {
                    const hole = ensureRingOrientation(path64ToRing(holePath), false);
                    if (Math.abs(signedRingAreaPlanar(hole)) >= minArea) holes.push(hole);
                }
                if (holeNode.count > 0) visitContainer(holeNode);
            }
            out.push({ outer, holes });
        }
    };
    visitContainer(tree);
    return out;
}

export function unionPlanarRings(rings, clipRectPlanar = null) {
    const subjects = [];
    for (const ring of rings || []) {
        if (!Array.isArray(ring) || ring.length < 3) continue;
        if (Math.abs(signedRingAreaPlanar(ring)) < 0.02) continue;
        const intPath = ringToPath64(ring);
        if (intPath.length >= 3) subjects.push(intPath);
    }
    if (subjects.length === 0) return [];

    const clipper = new Clipper64();
    clipper.addSubject(subjects);
    const unionTree = new PolyTree64();
    clipper.execute(ClipType.Union, FillRule.NonZero, unionTree);
    const unioned = polyTreeToPolygons(unionTree);
    if (!clipRectPlanar || unioned.length === 0) return unioned;

    const [minX, minY, maxX, maxY] = clipRectPlanar;
    const clipPaths = [ringToPath64([
        [minX, minY],
        [maxX, minY],
        [maxX, maxY],
        [minX, maxY],
    ])];

    const subj2 = [];
    for (const poly of unioned) {
        const outerPath = ringToPath64(poly.outer);
        if (outerPath.length >= 3) subj2.push(outerPath);
        for (const hole of poly.holes) {
            const holePath = ringToPath64(hole);
            if (holePath.length >= 3) subj2.push(holePath);
        }
    }
    const interClipper = new Clipper64();
    interClipper.addSubject(subj2);
    interClipper.addClip(clipPaths);
    const clippedTree = new PolyTree64();
    interClipper.execute(ClipType.Intersection, FillRule.NonZero, clippedTree);
    return polyTreeToPolygons(clippedTree);
}

function pavedAtPoint(point, roads) {
    for (const road of roads) {
        const half = (road.width || 3) * 0.5;
        const bounds = road.path.bounds;
        if (point[0] < bounds[0] - half || point[0] > bounds[2] + half
            || point[1] < bounds[1] - half || point[1] > bounds[3] + half) continue;
        const hit = nearestOnPlanarPath(road.path, point);
        if (!hit || hit.distance > half + 0.02) continue;
        const along = (point[0] - hit.x) * Math.cos(hit.angle) + (point[1] - hit.y) * Math.sin(hit.angle);
        if (!(hit.s < 0.01 && along < -0.02) && !(hit.s > road.path.length - 0.01 && along > 0.02)) {
            return true;
        }
    }
    return false;
}

function clipMarkingToRoads(route, roads) {
    const result = [];
    const count = Math.max(1, Math.ceil(route.length / 0.5));
    let previous = poseXY(samplePlanarPath(route, 0));
    let inside = pavedAtPoint(previous, roads);
    let points = inside ? [previous] : [];
    const finish = () => {
        if (points.length > 1) {
            const part = createPlanarPath(points);
            if (part.length > 0.08) result.push(part);
        }
        points = [];
    };
    for (let i = 1; i <= count; i += 1) {
        const current = poseXY(samplePlanarPath(route, (route.length * i) / count));
        const nextInside = pavedAtPoint(current, roads);
        if (nextInside !== inside) {
            let a = previous;
            let b = current;
            for (let j = 0; j < 10; j += 1) {
                const middle = [(a[0] + b[0]) * 0.5, (a[1] + b[1]) * 0.5];
                if (pavedAtPoint(middle, roads) === inside) a = middle;
                else b = middle;
            }
            const boundary = [(a[0] + b[0]) * 0.5, (a[1] + b[1]) * 0.5];
            if (inside) {
                points.push(boundary);
                finish();
            } else {
                points = [boundary];
            }
        }
        if (nextInside) points.push(current);
        previous = current;
        inside = nextInside;
    }
    finish();
    return result;
}

function arrowMovementsOf(turn) {
    if (typeof turn !== 'string') return [];
    return turn
        .split(';')
        .map(token => token.trim().toLowerCase())
        .filter(token => token && token !== 'none');
}

function arrowPolygonsFor(movement) {
    // All shapes in local lane coordinates: +x = right across lane, +y = forward along lane.
    if (movement === 'through') {
        const shaft = buildRibbonStripPoly([[0, 0], [0, 3.35]], ARROW_SHAFT_HALF_W);
        const head = buildSolidArrowHeadPoly([0, 4.85], [0, 1], 1.62, 0.46);
        return [shaft, head];
    }
    if (movement === 'left' || movement === 'right') {
        const s = movement === 'right' ? 1 : -1;
        // Smooth curved turn shaft curving 90 deg from vertical into lateral head
        const spine = [
            [0, 0],
            [0, 2.05],
            [s * 0.08, 2.55],
            [s * 0.28, 2.95],
            [s * 0.60, 3.20],
            [s * 0.92, 3.26],
        ];
        const shaft = buildRibbonStripPoly(spine, ARROW_SHAFT_HALF_W * 0.96);
        const head = buildSolidArrowHeadPoly([s * 1.46, 3.26], [s, 0], 0.92, 0.42);
        return [shaft, head];
    }
    if (movement === 'slight_left' || movement === 'slight_right') {
        const s = movement === 'slight_right' ? 1 : -1;
        const spine = [
            [0, 0],
            [0, 2.0],
            [s * 0.14, 2.55],
            [s * 0.44, 3.15],
            [s * 0.70, 3.60],
        ];
        const shaft = buildRibbonStripPoly(spine, ARROW_SHAFT_HALF_W * 0.96);
        const head = buildSolidArrowHeadPoly([s * 1.06, 4.32], [s * 0.46, 0.89], 1.32, 0.43);
        return [shaft, head];
    }
    if (movement === 'sharp_left' || movement === 'sharp_right') {
        const s = movement === 'sharp_right' ? 1 : -1;
        const spine = [
            [0, 0],
            [0, 2.25],
            [s * 0.16, 2.75],
            [s * 0.52, 2.98],
            [s * 0.92, 2.86],
        ];
        const shaft = buildRibbonStripPoly(spine, ARROW_SHAFT_HALF_W * 0.95);
        const head = buildSolidArrowHeadPoly([s * 1.42, 2.55], [s * 0.85, -0.52], 0.92, 0.40);
        return [shaft, head];
    }
    if (movement === 'reverse') {
        const spine = [
            [0.24, 0],
            [0.24, 2.75],
            [0.14, 3.22],
            [-0.18, 3.45],
            [-0.56, 3.38],
            [-0.82, 3.05],
            [-0.88, 2.45],
        ];
        const shaft = buildRibbonStripPoly(spine, ARROW_SHAFT_HALF_W * 0.92);
        const head = buildSolidArrowHeadPoly([-0.88, 1.52], [0, -1], 1.05, 0.39);
        return [shaft, head];
    }
    return null;
}

function buildPlanarMarkings(network, surface, nodes) {
    const sections = new Map();
    const allSectionLanes = new Map();
    const surfaceSections = new Map();
    const groups = new Map();
    const widthMoves = new Set();
    const sectionDirKey = lane => `${lane.sectionId}:${lane.direction}`;
    const add = (map, key, value) => {
        if (!map.has(key)) map.set(key, []);
        map.get(key).push(value);
    };

    for (const lane of network.lanes.values()) {
        add(sections, sectionDirKey(lane), lane);
        add(allSectionLanes, lane.sectionId, lane);
    }
    for (const lane of surface.lanes) {
        add(surfaceSections, sectionDirKey(lane), lane);
    }

    for (const move of network.connections.values()) {
        if (move.geometryKind !== 'taper') continue;
        const from = network.lanes.get(move.fromLaneId);
        const to = network.lanes.get(move.toLaneId);
        if (!from || !to) continue;
        const before = sections.get(sectionDirKey(from)) || [];
        const after = sections.get(sectionDirKey(to)) || [];
        if (before.length === after.length) continue;
        const key = `${move.nodeId}|${sectionDirKey(from)}|${sectionDirKey(to)}`;
        if (!groups.has(key)) groups.set(key, { before, after, moves: [] });
        groups.get(key).moves.push(move);
        widthMoves.add(move.id);
    }

    const starts = new Map();
    const ends = new Map();
    for (const group of groups.values()) {
        group.portalGap = Math.max(0, ...group.moves.map(move => Number(move.portalGap) || 0));
        group.roads = [
            ...(surfaceSections.get(sectionDirKey(group.before[0])) || []),
            ...(surfaceSections.get(sectionDirKey(group.after[0])) || []),
            ...group.moves.map(move => ({
                path: move.path,
                width: network.lanes.get(move.fromLaneId)?.width || 3,
            })),
        ];
        for (const lane of group.before) ends.set(lane.id, group);
        for (const lane of group.after) starts.set(lane.id, group);
    }

    const sameDirAdjacent = (lane, side) => (sections.get(sectionDirKey(lane)) || []).some(other => (
        other.ordinal === lane.ordinal - side
        && Math.abs((other.stripIndex ?? 0) - (lane.stripIndex ?? 0)) === 1
    ));

    // In right-hand traffic, +1 (left side of travel) on the innermost lane borders any opposing lane.
    const opposingAdjacent = (lane, side) => {
        if (side !== 1) return false;
        const siblings = allSectionLanes.get(lane.sectionId) || [];
        return siblings.some(other => (
            other.direction !== lane.direction
            && Math.abs((other.stripIndex ?? -99) - (lane.stripIndex ?? 0)) === 1
        ));
    };

    const canonicalDividerOwner = (lane, side) => {
        if (sameDirAdjacent(lane, side)) {
            // Paint shared interior divider once from the right-hand lane (+1 side).
            return side === 1;
        }
        if (opposingAdjacent(lane, side)) {
            // Paint shared centreline once from the 'forward' direction (or if no forward exists).
            const siblings = allSectionLanes.get(lane.sectionId) || [];
            const hasForward = siblings.some(other => other.direction === 'forward' && opposingAdjacent(other, 1));
            return lane.direction === 'forward' || !hasForward;
        }
        return false;
    };

    const boundaryBecomesDivider = (lane, side, atEnd, others) => {
        const pose = samplePlanarPath(lane.rawPath, atEnd ? lane.rawPath.length : 0);
        const normal = [-Math.sin(pose.angle), Math.cos(pose.angle)];
        const edge = [
            pose.x + normal[0] * side * (lane.width || 3) * 0.5,
            pose.y + normal[1] * side * (lane.width || 3) * 0.5,
        ];
        const spans = others.map((other) => {
            const center = samplePlanarPath(other.rawPath, atEnd ? 0 : other.rawPath.length);
            const lateral = (center.x - edge[0]) * normal[0] + (center.y - edge[1]) * normal[1];
            const half = (other.width || 3) * 0.5;
            return [lateral - half, lateral + half];
        });
        if (!spans.length) return false;
        return Math.min(...spans.map(span => span[0])) < -0.1
            && Math.max(...spans.map(span => span[1])) > 0.1;
    };

    const laneChangeBlockedOnSide = (lane, side) => {
        const change = String(lane.change || '').trim().toLowerCase();
        if (!change || change === 'yes') return false;
        if (change === 'no' || change === 'none') return true;
        if (side === 1 && (change === 'not_left' || change === 'only_right')) return true;
        if (side === -1 && (change === 'not_right' || change === 'only_left')) return true;
        return false;
    };

    const markings = [];
    const emitEdges = (route, lane, roads = null, taperSideResolver = null) => {
        if (!route?.points || route.points.length < 2 || route.length < 0.25) return;
        for (const side of [-1, 1]) {
            let mode = null; // 'dashed' | 'solid' | null
            if (taperSideResolver) {
                mode = taperSideResolver(side);
            } else if (canonicalDividerOwner(lane, side)) {
                if (opposingAdjacent(lane, side) || laneChangeBlockedOnSide(lane, side)) {
                    mode = 'solid';
                } else {
                    mode = 'dashed';
                }
            } else if (!sameDirAdjacent(lane, side) && !opposingAdjacent(lane, side)
                && MOTORWAY_EDGE_LINE_TYPES.has(String(lane.highway || '').toLowerCase())) {
                mode = 'solid';
            }
            if (!mode) continue;
            const offsetPts = offsetPolylinePlanar(route.points, side * (lane.width || 3) * 0.5);
            if (!offsetPts) continue;
            const edge = createPlanarPath(offsetPts);
            const clipped = roads ? clipMarkingToRoads(edge, roads) : [edge];
            for (const part of clipped) {
                if (part.length >= 0.35) {
                    markings.push({
                        points: part.points,
                        dashed: mode === 'dashed',
                        widthM: 0.14,
                        kind: mode === 'dashed' ? 'divider' : 'line',
                        sourceWayId: lane.sourceWayId != null ? String(lane.sourceWayId) : null,
                    });
                }
            }
        }
    };

    const blendBetweenMoves = (moveL, moveR, wL, wR, { minSepRatio = 0 } = {}) => {
        if (!moveL?.path || !moveR?.path) return null;
        const lenL = moveL.path.length;
        const lenR = moveR.path.length;
        const maxLen = Math.max(lenL, lenR);
        if (maxLen < 0.4) return null;
        const steps = Math.max(12, Math.ceil(maxLen / 0.65));
        const totalW = Math.max(0.5, (wL || 3) + (wR || 3));
        const alpha = (wL || 3) / totalW;
        const minSep = minSepRatio > 0 ? minSepRatio * (totalW * 0.5) : 0;
        const pts = [];
        for (let s = 0; s <= steps; s += 1) {
            const t = s / steps;
            const pL = samplePlanarPath(moveL.path, lenL * t);
            const pR = samplePlanarPath(moveR.path, lenR * t);
            const sep = Math.hypot(pR.x - pL.x, pR.y - pL.y);
            if (minSep > 0 && sep < minSep) continue;
            pts.push([
                pL.x * (1 - alpha) + pR.x * alpha,
                pL.y * (1 - alpha) + pR.y * alpha,
            ]);
        }
        if (pts.length < 2) return null;
        const route = createPlanarPath(pts);
        return route.length >= 0.4 ? route : null;
    };

    const emitTaperGroupDividers = (group) => {
        const before = [...group.before].sort((a, b) => (a.ordinal ?? 0) - (b.ordinal ?? 0));
        const after = [...group.after].sort((a, b) => (a.ordinal ?? 0) - (b.ordinal ?? 0));
        if (!before.length || !after.length || !group.moves.length) return;

        const movesFrom = new Map();
        const movesTo = new Map();
        for (const move of group.moves) {
            add(movesFrom, move.fromLaneId, move);
            add(movesTo, move.toLaneId, move);
        }
        for (const list of movesFrom.values()) {
            list.sort((a, b) => (network.lanes.get(a.toLaneId)?.ordinal ?? 0)
                - (network.lanes.get(b.toLaneId)?.ordinal ?? 0));
        }
        for (const list of movesTo.values()) {
            list.sort((a, b) => (network.lanes.get(a.fromLaneId)?.ordinal ?? 0)
                - (network.lanes.get(b.fromLaneId)?.ordinal ?? 0));
        }

        const pushDivider = (route, isSolid, sourceWayId) => {
            if (!route || route.length < 0.4) return;
            markings.push({
                points: route.points,
                dashed: !isSolid,
                widthM: 0.14,
                kind: isSolid ? 'line' : 'divider',
                sourceWayId: sourceWayId != null ? String(sourceWayId) : null,
            });
        };

        // 1. Continuous interior dividers: smoothly connect every incoming lane seam
        //    to its corresponding outgoing lane seam along the adjacent taper curves.
        for (let i = 1; i < before.length; i += 1) {
            const leftLane = before[i - 1];
            const rightLane = before[i];
            const leftList = movesFrom.get(leftLane.id) || [];
            const rightList = movesFrom.get(rightLane.id) || [];
            if (!leftList.length || !rightList.length) continue;
            const moveL = leftList[leftList.length - 1];
            const moveR = rightList[0];
            if (moveL.toLaneId === moveR.toLaneId) continue;
            const toL = network.lanes.get(moveL.toLaneId);
            const toR = network.lanes.get(moveR.toLaneId);
            const wL = ((leftLane.width || 3) + (toL?.width || leftLane.width || 3)) * 0.5;
            const wR = ((rightLane.width || 3) + (toR?.width || rightLane.width || 3)) * 0.5;
            const route = blendBetweenMoves(moveL, moveR, wL, wR);
            const isSolid = laneChangeBlockedOnSide(leftLane, -1)
                || laneChangeBlockedOnSide(rightLane, 1)
                || (toL && laneChangeBlockedOnSide(toL, -1))
                || (toR && laneChangeBlockedOnSide(toR, 1));
            pushDivider(route, Boolean(isSolid), leftLane.sourceWayId);
        }

        // 2. Expansion split dividers: when one incoming lane fans into 2+ outgoing lanes,
        //    open the new divider mid-taper once the streams separate and join the outgoing seam.
        for (const lane of before) {
            const outList = movesFrom.get(lane.id) || [];
            if (outList.length < 2) continue;
            for (let m = 0; m < outList.length - 1; m += 1) {
                const moveL = outList[m];
                const moveR = outList[m + 1];
                const toL = network.lanes.get(moveL.toLaneId);
                const toR = network.lanes.get(moveR.toLaneId);
                const route = blendBetweenMoves(
                    moveL,
                    moveR,
                    toL?.width || lane.width || 3,
                    toR?.width || lane.width || 3,
                    { minSepRatio: 0.52 },
                );
                const isSolid = (toL && laneChangeBlockedOnSide(toL, -1))
                    || (toR && laneChangeBlockedOnSide(toR, 1));
                pushDivider(route, Boolean(isSolid), toR?.sourceWayId ?? lane.sourceWayId);
            }
        }

        // 3. Contraction merge dividers: when 2+ incoming lanes merge into one outgoing lane,
        //    carry the incoming divider into the taper and taper it off smoothly before collapse.
        for (const lane of after) {
            const inList = movesTo.get(lane.id) || [];
            if (inList.length < 2) continue;
            for (let m = 0; m < inList.length - 1; m += 1) {
                const moveL = inList[m];
                const moveR = inList[m + 1];
                const fromL = network.lanes.get(moveL.fromLaneId);
                const fromR = network.lanes.get(moveR.fromLaneId);
                const route = blendBetweenMoves(
                    moveL,
                    moveR,
                    fromL?.width || lane.width || 3,
                    fromR?.width || lane.width || 3,
                    { minSepRatio: 0.52 },
                );
                const isSolid = (fromL && laneChangeBlockedOnSide(fromL, -1))
                    || (fromR && laneChangeBlockedOnSide(fromR, 1));
                pushDivider(route, Boolean(isSolid), fromL?.sourceWayId ?? lane.sourceWayId);
            }
        }

        // 4. Outermost opposing centreline (+1 of leftmost lane) and motorway solid edges.
        const firstLeftMove = (movesFrom.get(before[0].id) || [])[0];
        if (firstLeftMove) {
            const wantCentre = (opposingAdjacent(before[0], 1) && canonicalDividerOwner(before[0], 1))
                || (opposingAdjacent(after[0], 1) && canonicalDividerOwner(after[0], 1));
            const wantMotorwayLeft = !opposingAdjacent(before[0], 1)
                && MOTORWAY_EDGE_LINE_TYPES.has(String(before[0].highway || '').toLowerCase());
            if (wantCentre || wantMotorwayLeft) {
                const w = ((before[0].width || 3) + (after[0].width || 3)) * 0.5;
                const offsetPts = offsetPolylinePlanar(firstLeftMove.path.points, w * 0.5);
                if (offsetPts) pushDivider(createPlanarPath(offsetPts), true, before[0].sourceWayId);
            }
        }
        const lastBefore = before[before.length - 1];
        const lastAfter = after[after.length - 1];
        const lastMoves = movesFrom.get(lastBefore.id) || [];
        const lastRightMove = lastMoves[lastMoves.length - 1];
        if (lastRightMove && MOTORWAY_EDGE_LINE_TYPES.has(String(lastBefore.highway || '').toLowerCase())) {
            const w = ((lastBefore.width || 3) + (lastAfter.width || 3)) * 0.5;
            const offsetPts = offsetPolylinePlanar(lastRightMove.path.points, -w * 0.5);
            if (offsetPts) pushDivider(createPlanarPath(offsetPts), true, lastBefore.sourceWayId);
        }
    };

    for (const group of groups.values()) {
        emitTaperGroupDividers(group);
    }

    for (const lane of network.lanes.values()) {
        emitEdges(lane.path, lane);

        // Stop lines on signal-controlled approaches.
        if (lane.sourceStops.length > 0 && lane.path.length >= 3.5) {
            const rawStop = Math.max(...lane.sourceStops.map(s => s.station));
            const stopStation = clamp(Math.min(rawStop, lane.path.length - 0.6), 0.6, lane.path.length - 0.4);
            const pose = samplePlanarPath(lane.path, stopStation);
            const normal = [-Math.sin(pose.angle), Math.cos(pose.angle)];
            const halfSpan = Math.max(1.0, (lane.width || 3) * 0.46);
            markings.push({
                points: [
                    [pose.x - normal[0] * halfSpan, pose.y - normal[1] * halfSpan],
                    [pose.x + normal[0] * halfSpan, pose.y + normal[1] * halfSpan],
                ],
                dashed: false,
                widthM: 0.36,
                kind: 'stop-line',
                sourceWayId: lane.sourceWayId != null ? String(lane.sourceWayId) : null,
            });
        }

        // Turn arrows on lanes approaching degree >= 3 junctions.
        const toNode = nodes.get(lane.toNode);
        if ((toNode?.degree || 0) >= ARROW_MIN_JUNCTION_DEGREE && lane.path.length >= ARROW_MIN_LANE_LENGTH_M) {
            const movements = arrowMovementsOf(lane.turn);
            if (movements.length > 0) {
                const arrowS = Math.max(2.5, lane.path.length - ARROW_SETBACK_M);
                const pose = samplePlanarPath(lane.path, arrowS);
                const forward = [Math.cos(pose.angle), Math.sin(pose.angle)];
                const right = [forward[1], -forward[0]];
                const toPlanar = ([lx, ly]) => [
                    pose.x + right[0] * lx + forward[0] * ly,
                    pose.y + right[1] * lx + forward[1] * ly,
                ];
                for (const movement of movements) {
                    const polys = arrowPolygonsFor(movement);
                    if (!polys) continue;
                    for (const poly of polys) {
                        if (!poly || poly.length < 3) continue;
                        markings.push({
                            points: poly.map(toPlanar),
                            dashed: false,
                            filled: true,
                            widthM: 0,
                            kind: 'turn-arrow',
                            sourceWayId: lane.sourceWayId != null ? String(lane.sourceWayId) : null,
                        });
                    }
                }
            }
        }
    }

    // Channelizing continuation dividers across non-width-changing axial moves.
    for (const move of network.connections.values()) {
        if (widthMoves.has(move.id) || !move.geometryKind || move.path.length < 1) continue;
        const from = network.lanes.get(move.fromLaneId);
        const to = network.lanes.get(move.toLaneId);
        if (!from || !to) continue;
        const drawLeft = canonicalDividerOwner(from, 1)
            || (opposingAdjacent(to, 1) && !sameDirAdjacent(from, 1) && !sameDirAdjacent(to, 1));
        if (drawLeft) {
            const width = ((from.width || 3) + (to.width || 3)) * 0.5;
            const offsetPts = offsetPolylinePlanar(move.path.points, width * 0.5);
            if (offsetPts) {
                const part = createPlanarPath(offsetPts);
                if (part.length >= 0.4) {
                    const isSolid = opposingAdjacent(from, 1) || opposingAdjacent(to, 1)
                        || laneChangeBlockedOnSide(from, 1) || laneChangeBlockedOnSide(to, 1);
                    markings.push({
                        points: part.points,
                        dashed: !isSolid,
                        widthM: 0.14,
                        kind: isSolid ? 'line' : 'divider',
                        sourceWayId: from.sourceWayId != null ? String(from.sourceWayId) : null,
                    });
                }
            }
        }
    }

    return markings;
}

export function compileLaneTopologyGeometry(
    tileOrTiles,
    projectionOrOptions = {},
    extraOptions = {},
) {
    const customProjectToSceneXZ = typeof projectionOrOptions === 'function'
        ? projectionOrOptions
        : null;
    const opts = customProjectToSceneXZ
        ? (extraOptions || {})
        : (projectionOrOptions || {});
    const {
        centerLon,
        centerLat,
        includeMarkings = true,
        includeCurbs = true,
        includeSurface = !(opts?.includeMarkings === false && opts?.includeCurbs === false),
    } = opts;

    const merged = Array.isArray(tileOrTiles)
        ? mergeLaneTopologyTiles(tileOrTiles)
        : mergeLaneTopologyTiles([tileOrTiles]);

    const fallbackNode = merged.nodes[0]?.point
        || merged.surfaceLanes[0]?.points?.[0]
        || merged.lanes[0]?.points?.[0]
        || [0, 0];
    const refLon = Number.isFinite(centerLon) ? centerLon : Number(fallbackNode[0]) || 0;
    const refLat = Number.isFinite(centerLat) ? centerLat : Number(fallbackNode[1]) || 0;

    // Project WGS84 [lon, lat] into right-handed East/North planar metres: eastM = x, northM = -z.
    const projectGeo = customProjectToSceneXZ
        ? ([lon, lat]) => {
            const pt = customProjectToSceneXZ(lon, lat);
            return [Number(pt?.[0]) || 0, -(Number(pt?.[1]) || 0)];
        }
        : ([lon, lat]) => {
            const local = geoToLocal(lon, lat, refLon, refLat);
            return [local.x, -local.z];
        };
    const unprojectPlanarToGeo = ([eastM, northM]) => {
        const geo = localToGeo(eastM, -northM, refLon, refLat);
        return [Number(geo.lon.toFixed(7)), Number(geo.lat.toFixed(7))];
    };
    const planarToSceneLocal = ([eastM, northM]) => ({ x: eastM, z: -northM });
    const planarToScenePair = ([eastM, northM]) => [eastM, -northM];

    const nodesMap = new Map(merged.nodes.map(node => [node.id, node]));
    const usePreSolved = (merged.surfaceGeometryVersion || 0) >= 1;
    let network;
    if (usePreSolved) {
        // Shared topology API already solved tapers, corner rounding, and trims:
        // project directly into local scene coordinates without re-running the solver.
        const solvedLanes = new Map();
        for (const lane of merged.lanes) {
            const pts = Array.isArray(lane.solvedPoints) && lane.solvedPoints.length >= 2
                ? lane.solvedPoints
                : lane.points;
            if (!Array.isArray(pts) || pts.length < 2) continue;
            const planarPath = createPlanarPath(pts.map(projectGeo));
            if (planarPath.length < 0.05) continue;
            const rawPath = Array.isArray(lane.points) && lane.points.length >= 2
                ? createPlanarPath(lane.points.map(projectGeo))
                : planarPath;
            solvedLanes.set(lane.id, {
                ...lane,
                rawPath,
                path: planarPath,
                sourceStops: [],
                startTrim: finiteOrNull(lane.startTrim) ?? 0,
                endTrim: finiteOrNull(lane.endTrim) ?? 0,
                startTaper: Boolean(lane.startTaper),
                endTaper: Boolean(lane.endTaper),
            });
        }
        const solvedConnections = new Map();
        for (const conn of merged.connections) {
            if (!solvedLanes.has(conn.fromLaneId) || !solvedLanes.has(conn.toLaneId)) continue;
            const pts = Array.isArray(conn.solvedPoints) && conn.solvedPoints.length >= 2
                ? conn.solvedPoints
                : conn.points;
            if (!Array.isArray(pts) || pts.length < 2) continue;
            const planarPath = createPlanarPath(pts.map(projectGeo));
            if (planarPath.length < 0.02) continue;
            solvedConnections.set(conn.id, {
                ...conn,
                path: planarPath,
                geometryKind: conn.geometryKind || null,
                portalGap: finiteOrNull(conn.portalGap) ?? 0,
            });
        }
        network = { lanes: solvedLanes, connections: solvedConnections };
    } else {
        const sourceLanesMap = new Map();
        for (const lane of merged.lanes) {
            if (!Array.isArray(lane.points) || lane.points.length < 2) continue;
            const planarPath = createPlanarPath(lane.points.map(projectGeo));
            if (planarPath.length < 0.05) continue;
            sourceLanesMap.set(lane.id, { ...lane, path: planarPath });
        }
        const sourceConnectionsMap = new Map();
        for (const conn of merged.connections) {
            if (!sourceLanesMap.has(conn.fromLaneId) || !sourceLanesMap.has(conn.toLaneId)) continue;
            if (!Array.isArray(conn.points) || conn.points.length < 2) continue;
            const planarPath = createPlanarPath(conn.points.map(projectGeo));
            if (planarPath.length < 0.02) continue;
            sourceConnectionsMap.set(conn.id, { ...conn, path: planarPath });
        }
        network = buildPlanarTopologyNetwork(
            sourceLanesMap,
            sourceConnectionsMap,
            nodesMap,
            merged.signals,
        );
    }

    const projectedSurfaceLanes = [];
    if (includeSurface || includeMarkings || includeCurbs) {
        for (const lane of merged.surfaceLanes) {
            const pts = usePreSolved && Array.isArray(lane.solvedPoints) && lane.solvedPoints.length >= 2
                ? lane.solvedPoints
                : lane.points;
            if (!Array.isArray(pts) || pts.length < 2) continue;
            const planarPath = createPlanarPath(pts.map(projectGeo));
            if (planarPath.length < 0.05) continue;
            projectedSurfaceLanes.push({ ...lane, path: planarPath, preSolvedRibbon: usePreSolved && Array.isArray(lane.solvedPoints) });
        }
    }

    let surface = { lanes: [], connections: [] };
    if (includeSurface || includeMarkings || includeCurbs) {
        if (usePreSolved) {
            const ribbonLanes = projectedSurfaceLanes.map((source) => {
                const width = Math.max(1.8, Number(source.width) || 3);
                return { ...source, width, startWidth: width, endWidth: width, path: source.path };
            });
            const ribbonConns = [];
            for (const connection of network.connections.values()) {
                if (connection.forbidden) continue;
                const from = network.lanes.get(connection.fromLaneId);
                const to = network.lanes.get(connection.toLaneId);
                if (!from || !to || !connection.path?.points?.length || connection.path.length < 0.03) continue;
                const startWidth = Math.max(1.8, Number(from.width) || 3);
                const endWidth = Math.max(1.8, Number(to.width) || startWidth);
                ribbonConns.push({
                    ...connection,
                    width: (startWidth + endWidth) * 0.5,
                    startWidth,
                    endWidth,
                    sourceWayId: from.sourceWayId,
                    toSourceWayId: to.sourceWayId,
                    tags: from.tags || to.tags || {},
                    highway: from.highway || to.highway || '',
                });
            }
            surface = { lanes: ribbonLanes, connections: ribbonConns };
        } else {
            surface = buildPlanarSurfaceRibbons(network, projectedSurfaceLanes);
        }
    }
    const ringsByWayId = new Map();
    const metaByWayId = new Map();
    const ringsByVerticalLayer = new Map();
    const wayIdsByVerticalLayer = new Map();

    const addRingForWay = (wayId, ring, meta) => {
        if (!ring || ring.length < 3 || wayId == null) return;
        const key = String(wayId);
        if (!ringsByWayId.has(key)) ringsByWayId.set(key, []);
        ringsByWayId.get(key).push(ring);
        if (!metaByWayId.has(key) && meta) metaByWayId.set(key, meta);

        const regime = classifyWayRegime({ tags: meta?.tags || {} });
        if (regime.regime !== 'at-grade') return;
        const layer = regime.layer || 0;
        if (!ringsByVerticalLayer.has(layer)) ringsByVerticalLayer.set(layer, []);
        ringsByVerticalLayer.get(layer).push(ring);
        if (!wayIdsByVerticalLayer.has(layer)) wayIdsByVerticalLayer.set(layer, new Set());
        if (/^\d+$/.test(key)) wayIdsByVerticalLayer.get(layer).add(Number(key));
    };

    if (includeSurface || includeCurbs) {
        for (const lane of surface.lanes) {
            const regime = classifyWayRegime({ tags: lane.tags || {} });
            if (regime.regime !== 'at-grade') continue;
            const ring = ribbonToClosedRingPlanar(lane.path, lane.startWidth, lane.endWidth);
            addRingForWay(lane.sourceWayId, ring, {
                highway: lane.highway || lane.tags?.highway || 'residential',
                tags: lane.tags || {},
                width: lane.width,
                samplePoints: lane.points,
            });
        }

        for (const conn of surface.connections) {
            const regime = classifyWayRegime({ tags: conn.tags || {} });
            if (regime.regime !== 'at-grade') continue;
            const fromWay = String(conn.sourceWayId ?? '');
            const toWay = String(conn.toSourceWayId ?? fromWay);
            if (fromWay === toWay || conn.path.length < 0.4) {
                const ring = ribbonToClosedRingPlanar(conn.path, conn.startWidth, conn.endWidth);
                addRingForWay(fromWay, ring, null);
            } else {
                // Split cross-way movement ribbons at midpoint with a 3 cm overlap so per-way
                // road surfaces meet cleanly without claiming the entire junction under one osm_id.
                const mid = conn.path.length * 0.5;
                const midWidth = (conn.startWidth + conn.endWidth) * 0.5;
                const firstHalf = slicePlanarPath(conn.path, 0, Math.min(conn.path.length, mid + 0.03));
                const secondHalf = slicePlanarPath(conn.path, Math.max(0, mid - 0.03), conn.path.length);
                addRingForWay(fromWay, ribbonToClosedRingPlanar(firstHalf, conn.startWidth, midWidth), null);
                addRingForWay(toWay, ribbonToClosedRingPlanar(secondHalf, midWidth, conn.endWidth), null);
            }
        }
    }

    const polygonsByWayId = new Map();
    if (includeSurface) {
        for (const [wayId, rings] of ringsByWayId.entries()) {
            const polys = unionPlanarRings(rings);
            if (polys.length > 0) polygonsByWayId.set(wayId, polys);
        }
    }

    const unionedByLayer = new Map();
    if (includeCurbs) {
        for (const [layer, rings] of ringsByVerticalLayer.entries()) {
            const polys = unionPlanarRings(rings);
            if (polys.length > 0) {
                unionedByLayer.set(layer, {
                    polygons: polys,
                    osmIds: [...(wayIdsByVerticalLayer.get(layer) || [])].sort((a, b) => a - b),
                });
            }
        }
    }

    const planarMarkings = includeMarkings
        ? (usePreSolved
            ? merged.markings.map(item => ({
                points: item.points.map(projectGeo),
                dashed: Boolean(item.dashed),
                filled: Boolean(item.filled),
                widthM: finiteOrNull(item.widthM) ?? 0.14,
                kind: item.kind || 'divider',
                sourceWayId: item.sourceWayId ?? null,
            }))
            : buildPlanarMarkings(network, surface, nodesMap))
        : [];
    const markingPaths = planarMarkings.map(item => ({
        points: item.points.map(planarToSceneLocal),
        geoPoints: item.points.map(unprojectPlanarToGeo),
        dashed: item.dashed,
        filled: Boolean(item.filled),
        widthM: item.widthM,
        kind: item.kind,
        sourceWayId: item.sourceWayId ?? null,
    }));

    const lanesBySectionDir = new Map();
    for (const lane of network.lanes.values()) {
        if (!lane?.path?.points || lane.path.points.length < 2) continue;
        const sk = `${lane.sectionId}:${lane.direction}`;
        if (!lanesBySectionDir.has(sk)) lanesBySectionDir.set(sk, []);
        lanesBySectionDir.get(sk).push(lane);
    }

    const lanes = [];
    for (const lane of network.lanes.values()) {
        if (!lane?.path?.points || lane.path.points.length < 2) continue;
        const sk = `${lane.sectionId}:${lane.direction}`;
        const siblings = lanesBySectionDir.get(sk) || [lane];
        const ord = finiteOrNull(lane.ordinal) ?? 0;
        const laneW = Number(lane.width) || 3.2;
        const leftSiblings = siblings.filter(other => Number(other.ordinal) < ord);
        const rightSiblings = siblings.filter(other => Number(other.ordinal) > ord);
        const leftClearM = leftSiblings.reduce((acc, s) => acc + (Number(s.width) || 3.2), 0);
        const rightClearM = rightSiblings.reduce((acc, s) => acc + (Number(s.width) || 3.2), 0);
        const rawMaxspeed = Number.parseFloat(String(lane.speedKph ?? lane.tags?.maxspeed ?? ''));
        const hw = String(lane.highway || lane.tags?.highway || 'secondary').toLowerCase();
        const fallbackSpeedKph = hw === 'motorway' ? 110
            : hw === 'trunk' ? 80
            : (hw === 'primary' || hw === 'primary_link') ? 60
            : (hw === 'living_street') ? 20
            : (hw === 'residential' || hw === 'service') ? 40 : 50;
        const resolvedSpeedKph = (Number.isFinite(rawMaxspeed) && rawMaxspeed >= 10 && rawMaxspeed <= 160)
            ? rawMaxspeed
            : fallbackSpeedKph;
        const junctionTag = String(lane.tags?.junction || '').toLowerCase();
        const isRoundabout = junctionTag === 'roundabout' || junctionTag === 'circular';
        lanes.push({
            id: lane.id,
            sectionId: lane.sectionId,
            sourceWayId: lane.sourceWayId,
            fromNode: lane.fromNode,
            toNode: lane.toNode,
            direction: lane.direction,
            ordinal: ord,
            stripIndex: finiteOrNull(lane.stripIndex) ?? ord,
            sectionLaneCount: siblings.length,
            leftClearM,
            rightClearM,
            type: lane.type || 'driving',
            kind: lane.type || lane.kind || 'driving',
            width: laneW,
            lengthM: lane.path.length,
            highway: lane.highway || lane.tags?.highway || 'secondary',
            speedKph: resolvedSpeedKph,
            turn: lane.turn,
            change: lane.change || null,
            isRoundabout,
            tags: lane.tags || {},
            points: lane.path.points.map(planarToScenePair),
        });
    }

    const connections = [];
    for (const conn of network.connections.values()) {
        if (conn.forbidden || !conn?.path?.points || conn.path.points.length < 2) continue;
        connections.push({
            id: conn.id,
            fromLaneId: conn.fromLaneId,
            toLaneId: conn.toLaneId,
            nodeId: conn.nodeId,
            type: conn.type || 'continue',
            geometryKind: conn.geometryKind || null,
            turnType: conn.turnType || null,
            lengthM: conn.path.length,
            points: conn.path.points.map(planarToScenePair),
        });
    }

    connections.push(...inferLaneConnections({ lanes, connections, nodes: merged.nodes }));

    const solidLines = openSolidLines(
        markingPaths
            .filter(item => !item.dashed && (item.kind === 'line' || item.kind === 'divider') && item.points?.length >= 2)
            .map(item => ({
                points: item.points,
                sourceWayId: item.sourceWayId,
            })),
        [...lanes, ...connections].map(path => path.points).filter(points => points?.length >= 2),
    );

    return {
        centerLon: refLon,
        centerLat: refLat,
        coveredWayIds: new Set(merged.coveredWayIds.map(String)),
        merged,
        network,
        lanes,
        connections,
        surface,
        polygonsByWayId,
        metaByWayId,
        unionedByLayer,
        markingPaths,
        solidLines,
        projectGeo,
        unprojectPlanarToGeo,
        planarToSceneLocal,
    };
}

function planarPolygonsToGeoJsonGeometry(polygons, unprojectPlanarToGeo) {
    const closeRing = (ring) => {
        const coords = ring.map(unprojectPlanarToGeo);
        if (coords.length >= 3) {
            const first = coords[0];
            const last = coords[coords.length - 1];
            if (first[0] !== last[0] || first[1] !== last[1]) {
                coords.push([first[0], first[1]]);
            }
        }
        return coords;
    };
    const valid = polygons
        .map(poly => [closeRing(poly.outer), ...poly.holes.map(closeRing)].filter(r => r.length >= 4))
        .filter(rings => rings.length >= 1);
    if (valid.length === 0) return null;
    if (valid.length === 1) {
        return { type: 'Polygon', coordinates: valid[0] };
    }
    return { type: 'MultiPolygon', coordinates: valid };
}

export function buildTopologyRoadSurfaceFeatures(compiled, fallbackCabFeatures = []) {
    if (!compiled || compiled.coveredWayIds.size === 0) return fallbackCabFeatures;
    const cabByWayId = new Map();
    const retained = [];

    for (const feature of fallbackCabFeatures || []) {
        const props = feature?.properties || {};
        const osmId = props.osm_id != null ? String(props.osm_id) : null;
        const regime = classifyWayRegime(props);
        if (osmId && compiled.coveredWayIds.has(osmId) && !props.railway_type && regime.regime === 'at-grade') {
            if (!cabByWayId.has(osmId)) cabByWayId.set(osmId, feature);
            continue;
        }
        retained.push(feature);
    }

    for (const [wayId, polygons] of compiled.polygonsByWayId.entries()) {
        if (!compiled.coveredWayIds.has(wayId)) continue;
        const geometry = planarPolygonsToGeoJsonGeometry(polygons, compiled.unprojectPlanarToGeo);
        if (!geometry) continue;
        const sourceCab = cabByWayId.get(wayId);
        const meta = compiled.metaByWayId.get(wayId);
        const numericWayId = /^\d+$/.test(wayId) ? Number(wayId) : wayId;
        retained.push({
            type: 'Feature',
            geometry,
            properties: {
                osm_id: sourceCab?.properties?.osm_id ?? numericWayId,
                highway_type: sourceCab?.properties?.highway_type || meta?.highway || 'residential',
                railway_type: null,
                width_meters: sourceCab?.properties?.width_meters ?? null,
                tags: sourceCab?.properties?.tags || meta?.tags || {},
                centerline_geometry: sourceCab?.properties?.centerline_geometry || (
                    Array.isArray(meta?.samplePoints) && meta.samplePoints.length >= 2
                        ? { type: 'LineString', coordinates: meta.samplePoints }
                        : null
                ),
                topologySurface: true,
            },
        });
    }

    return retained;
}

const NON_ROADBED_HIGHWAYS = new Set([
    'pedestrian', 'footway', 'path', 'cycleway', 'steps', 'bridleway',
]);

export function buildTopologyCurbFeatures(compiled, fallbackCabFeatures = [], tileBounds = null) {
    if (!compiled) return [];
    const ringsByLayer = new Map();
    const idsByLayer = new Map();
    const addRing = (layer, ring, osmId) => {
        if (!ringsByLayer.has(layer)) ringsByLayer.set(layer, []);
        ringsByLayer.get(layer).push(ring);
        if (!idsByLayer.has(layer)) idsByLayer.set(layer, new Set());
        const osmNum = finiteOrNull(osmId);
        if (osmNum != null) {
            idsByLayer.get(layer).add(Number(osmId));
        }
    };

    for (const [layer, entry] of compiled.unionedByLayer.entries()) {
        for (const poly of entry.polygons) {
            addRing(layer, ensureRingOrientation(poly.outer, true), null);
            for (const hole of poly.holes || []) {
                addRing(layer, ensureRingOrientation(hole, false), null);
            }
        }
        if (!idsByLayer.has(layer)) idsByLayer.set(layer, new Set());
        for (const id of entry.osmIds) idsByLayer.get(layer).add(id);
    }

    for (const feature of fallbackCabFeatures || []) {
        const props = feature?.properties || {};
        const osmId = props.osm_id != null ? String(props.osm_id) : null;
        if (osmId && compiled.coveredWayIds.has(osmId) && !props.railway_type) continue;
        const eligible = (props.highway_type && !NON_ROADBED_HIGHWAYS.has(props.highway_type))
            || props.railway_type === 'tram';
        if (!eligible) continue;
        const regime = classifyWayRegime(props);
        const layer = regime.regime === 'bridge' ? regime.layer : regime.regime === 'tunnel' ? regime.layer : 0;
        const geom = feature?.geometry;
        const polyCoords = geom?.type === 'Polygon'
            ? [geom.coordinates]
            : geom?.type === 'MultiPolygon' ? geom.coordinates : [];
        for (const rings of polyCoords) {
            if (Array.isArray(rings?.[0]) && rings[0].length >= 4) {
                addRing(layer, ensureRingOrientation(rings[0].map(compiled.projectGeo), true), props.osm_id);
                for (let h = 1; h < rings.length; h += 1) {
                    if (Array.isArray(rings[h]) && rings[h].length >= 4) {
                        addRing(layer, ensureRingOrientation(rings[h].map(compiled.projectGeo), false), null);
                    }
                }
            }
        }
    }

    let clipRect = null;
    if (tileBounds && Number.isFinite(tileBounds.west) && Number.isFinite(tileBounds.east)) {
        const sw = compiled.projectGeo([tileBounds.west, tileBounds.south]);
        const ne = compiled.projectGeo([tileBounds.east, tileBounds.north]);
        clipRect = [
            Math.min(sw[0], ne[0]),
            Math.min(sw[1], ne[1]),
            Math.max(sw[0], ne[0]),
            Math.max(sw[1], ne[1]),
        ];
    }

    const features = [];
    for (const layer of [...ringsByLayer.keys()].sort((a, b) => a - b)) {
        const unioned = unionPlanarRings(ringsByLayer.get(layer), clipRect);
        const geometry = planarPolygonsToGeoJsonGeometry(unioned, compiled.unprojectPlanarToGeo);
        if (!geometry) continue;
        features.push({
            type: 'Feature',
            geometry,
            properties: {
                vertical_layer: layer,
                osm_ids: [...(idsByLayer.get(layer) || [])].sort((a, b) => a - b),
            },
        });
    }
    return features;
}
