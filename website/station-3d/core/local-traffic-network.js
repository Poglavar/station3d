// The traffic network of the streets around a point, built from the road and rail features and the
// solved lanes that the API returns for a small area. Every edge carries a `key` that is the same in
// whichever area it was fetched, so that areas can be added to one another while the player travels
// (mergeTrafficNetwork).

import { classifyWayRegime } from './baked-way-regime.js';
import { stitchRailRoutes } from './baked-traffic-network.js';
import { geoToLocal, localToGeo } from './math.js';
import { compileLaneTopologyGeometry, decodeLaneTopologyTileBody } from './lane-topology-surface.js';

// Half the size of an area, about 780 m x 830 m in Zagreb: small enough for the row cap of the API
// in a dense city. Centres lie on a grid, so that everyone asks for the same areas.
const HALF_LON = 0.010;
const HALF_LAT = 0.0075;
const GRID_LON = HALF_LON / 2;
const GRID_LAT = HALF_LAT / 2;

export const trafficAreaNear = (lon, lat) => ({
    lon: Math.round(lon / GRID_LON) * GRID_LON,
    lat: Math.round(lat / GRID_LAT) * GRID_LAT,
});

export const trafficAreaBbox = ({ lon, lat }) => [
    lon - HALF_LON, lat - HALF_LAT, lon + HALF_LON, lat + HALF_LAT,
].map(v => v.toFixed(5)).join(',');

// True when the place is so far from the middle of the area that the next one is due: what the player
// can see of the traffic, some 480 m around, must stay inside.
export const leavesTrafficArea = (area, lon, lat) => (
    Math.abs(lon - area.lon) > HALF_LON * 0.4 || Math.abs(lat - area.lat) > HALF_LAT * 0.4);

// The network comes from the worker in portions, so that no single frame has to unpack all of it.
const PORTION = 400;
const portionedLists = network => [
    network.tramGraph.edges, network.roadGraph.edges, network.trains, network.walks,
    ...(network.topology ? [network.topology.lanes, network.topology.connections, network.topology.solidLines] : []),
].filter(Array.isArray);

export function takeApart(network) {
    const portions = [];
    portionedLists(network).forEach((list, listIndex) => {
        for (let i = 0; i < list.length; i += PORTION) portions.push({ listIndex, items: list.slice(i, i + PORTION) });
        list.length = 0;
    });
    return { frame: network, portions };
}

export function putTogether({ frame, portions }) {
    const lists = portionedLists(frame);
    for (const { listIndex, items } of portions) lists[listIndex].push(...items);
    return frame;
}

// `roads` and `topology` are the two API answers, already parsed. Scene metres are counted from the
// session anchor; `centre` is the middle of the area, and what lies nearest to it is kept first.
export function buildLocalTrafficNetwork({ roads: fc, topology: topoBody, anchorLon, anchorLat, centre }) {
    const topoTile = topoBody ? decodeLaneTopologyTileBody(topoBody)?.features?.[0] || null : null;
    const coveredWayIds = new Set((topoTile?.coveredWayIds || []).map(String));
    for (const lane of [...(topoTile?.lanes || []), ...(topoTile?.surfaceLanes || [])]) {
        if (lane?.sourceWayId != null && lane.sourceWayId !== '') {
            coveredWayIds.add(String(lane.sourceWayId));
        }
    }
    const features = Array.isArray(fc?.features) ? fc.features : [];
    const railSegs = [];
    const rawTrams = [];
    const rawRoads = [];
    const rawWalks = [];
    const bridgeWayIds = new Set(); // the solved lanes only name their way, not what it is
    const DRIVABLE = new Set(['primary', 'secondary', 'tertiary', 'residential', 'unclassified', 'living_street', 'trunk', 'primary_link', 'secondary_link']);
    const WALKABLE = new Set(['footway', 'pedestrian', 'path', 'living_street', 'residential', 'tertiary']);
    const dist2ToCentre = (pts) => {
        const m = pts[Math.floor(pts.length / 2)];
        const dx = (m[0] - centre.lon) * 0.72;
        const dy = m[1] - centre.lat;
        return dx * dx + dy * dy;
    };
    for (const f of features) {
        const props = f?.properties || {};
        const geom = props.centerline_geometry || f?.geometry;
        if (!geom) continue;
        const lines = geom.type === 'LineString'
            ? [geom.coordinates]
            : (geom.type === 'MultiLineString' ? geom.coordinates : []);
        const railType = String(props.railway_type || props.railway || '').toLowerCase();
        const hwType = String(props.highway_type || props.highway || '').toLowerCase();
        const { regime } = classifyWayRegime(props);
        const isBridge = regime === 'bridge';
        if (isBridge && props.osm_id != null) bridgeWayIds.add(String(props.osm_id));
        const isTunnel = regime === 'tunnel';
        const isOneWay = String(props.tags?.oneway || props.oneway || '').toLowerCase() === 'yes';
        const isTopoCovered = props.osm_id != null && coveredWayIds.has(String(props.osm_id));
        for (const [part, raw] of lines.entries()) {
            if (!Array.isArray(raw) || raw.length < 2) continue;
            const pts = raw.map(c => [Number(c[0]), Number(c[1])]).filter(c => Number.isFinite(c[0]) && Number.isFinite(c[1]));
            if (pts.length < 2) continue;
            const key = `${props.osm_id ?? pts[0].join()}:${part}`;
            if (railType === 'rail') {
                // Keep open-air, bridge, and tunnel rail segments tagged separately so trains
                // follow tunnel slabs & rail bridges without ever snapping up onto road overpasses!
                railSegs.push({
                    pts,
                    tunnel: isTunnel,
                    bridge: isBridge,
                    osmId: props.osm_id != null ? String(props.osm_id) : '',
                    ref: String(props.ref ?? props.tags?.ref ?? ''),
                });
            } else if (railType === 'tram' && !isTunnel) {
                rawTrams.push({ key, pts, oneway: isOneWay, isBridge, d2: dist2ToCentre(pts) });
            } else if (!isTunnel && DRIVABLE.has(hwType) && !isTopoCovered) {
                rawRoads.push({ key, osmId: String(props.osm_id ?? ''), pts, hw: hwType, oneway: isOneWay, isBridge, d2: dist2ToCentre(pts) });
            } else if (!isTunnel && WALKABLE.has(hwType)) {
                rawWalks.push({ key, pts, isBridge, d2: dist2ToCentre(pts) });
            }
        }
    }
    rawRoads.sort((a, b) => a.d2 - b.d2);
    rawWalks.sort((a, b) => a.d2 - b.d2);
    const roads = rawRoads.slice(0, 650);
    const walks = rawWalks.slice(0, 360).map(w => ({ key: w.key, coords: w.pts, isBridge: Boolean(w.isBridge) }));
    // Build a connected directed roadGraph using exact tapered lane topology where solved
    // and OSM centerlines only on uncovered perimeter ways.
    const nodeKey = (pt) => `${Math.round(pt[0] * 12000)}:${Math.round(pt[1] * 12000)}`;
    const roadEdges = [];
    const outgoingByNode = new Map();
    let compiledTopology = null;
    if (topoTile) {
        const compiled = compileLaneTopologyGeometry(
            topoTile,
            (lon, lat) => {
                const p = geoToLocal(lon, lat, anchorLon, anchorLat);
                return [p.x, p.z];
            },
            { includeSurface: false, includeMarkings: true, includeCurbs: false },
        );
        compiledTopology = {
            anchorLon,
            anchorLat,
            lanes: compiled.lanes || [],
            connections: compiled.connections || [],
            solidLines: compiled.solidLines || [],
            signals: Array.isArray(topoTile.signals) ? topoTile.signals : [],
            nodes: Array.isArray(topoTile.nodes) ? topoTile.nodes : [],
        };
        const toGeoPair = (pt) => {
            const g = localToGeo(pt[0], pt[1], anchorLon, anchorLat);
            return [g.lon, g.lat];
        };
        const laneIdxById = new Map();
        for (const lane of compiled.lanes || []) {
            if (!lane?.id || lane.kind === 'foot' || lane.kind === 'cycle' || lane.points?.length < 2) continue;
            const idx = roadEdges.length;
            laneIdxById.set(String(lane.id), idx);
            roadEdges.push({
                key: `lane:${lane.id}`,
                coords: lane.points.map(toGeoPair),
                hw: lane.highway || 'secondary',
                isBridge: bridgeWayIds.has(String(lane.sourceWayId ?? '')),
                isRoundabout: Boolean(lane.isRoundabout),
                laneId: String(lane.id),
                sectionId: lane.sectionId || null,
                widthM: Number(lane.width) || 3.2,
                speedKph: Number(lane.speedKph) || 50,
                leftClearM: Number(lane.leftClearM) || 0,
                rightClearM: Number(lane.rightClearM) || 0,
                turn: lane.turn || null,
                next: [],
                nextMeta: {},
                _topoOnly: true,
            });
        }
        for (const conn of compiled.connections || []) {
            const fromIdx = laneIdxById.get(String(conn?.fromLaneId || ''));
            const toIdx = laneIdxById.get(String(conn?.toLaneId || ''));
            if (fromIdx == null || toIdx == null) continue;
            if (!roadEdges[fromIdx].next.includes(toIdx)) {
                roadEdges[fromIdx].next.push(toIdx);
            }
            roadEdges[fromIdx].nextMeta[toIdx] = {
                type: conn.type || 'continue',
                turnType: conn.turnType || null,
                geometryKind: conn.geometryKind || null,
                points: Array.isArray(conn.points) && conn.points.length >= 2 ? conn.points : null,
            };
        }
    }
    const pushDirEdge = (key, osmId, pts, hw, isBridge) => {
        const idx = roadEdges.length;
        const startK = nodeKey(pts[0]);
        const endK = nodeKey(pts[pts.length - 1]);
        roadEdges.push({ key, osmId, coords: pts, hw, isBridge: Boolean(isBridge), next: [], _endK: endK });
        let list = outgoingByNode.get(startK);
        if (!list) outgoingByNode.set(startK, list = []);
        list.push(idx);
    };
    for (const r of roads) {
        pushDirEdge(r.key, r.osmId, r.pts, r.hw, r.isBridge);
        if (!r.oneway) pushDirEdge(`${r.key}:back`, r.osmId, r.pts.slice().reverse(), r.hw, r.isBridge);
    }
    for (let i = 0; i < roadEdges.length; i += 1) {
        const e = roadEdges[i];
        if (e._topoOnly) {
            delete e._topoOnly;
            continue;
        }
        const cands = outgoingByNode.get(e._endK);
        if (cands) {
            for (const j of cands) {
                if (j === i) continue;
                // Avoid immediate 180° U-turn back onto the reverse twin of the same segment
                const a0 = e.coords[e.coords.length - 2];
                const a1 = e.coords[e.coords.length - 1];
                const b0 = roadEdges[j].coords[0];
                const b1 = roadEdges[j].coords[1];
                const d1x = a1[0] - a0[0]; const d1y = a1[1] - a0[1];
                const d2x = b1[0] - b0[0]; const d2y = b1[1] - b0[1];
                const l1 = Math.hypot(d1x, d1y); const l2 = Math.hypot(d2x, d2y);
                if (l1 > 1e-7 && l2 > 1e-7 && (d1x * d2x + d1y * d2y) / (l1 * l2) < -0.82) continue;
                e.next.push(j);
            }
        }
        delete e._endK;
    }
    const tramEdges = [];
    const outgoingTramByNode = new Map();
    const pushTramEdge = (key, coords, isBridge) => {
        if (!Array.isArray(coords) || coords.length < 2) return;
        const idx = tramEdges.length;
        const startK = nodeKey(coords[0]);
        const endK = nodeKey(coords[coords.length - 1]);
        tramEdges.push({ key, coords, isBridge: Boolean(isBridge), next: [], _endK: endK });
        let list = outgoingTramByNode.get(startK);
        if (!list) outgoingTramByNode.set(startK, list = []);
        list.push(idx);
    };
    rawTrams.sort((a, b) => a.d2 - b.d2);
    for (const tr of rawTrams.slice(0, 480)) {
        pushTramEdge(tr.key, tr.pts, tr.isBridge);
        if (!tr.oneway) pushTramEdge(`${tr.key}:back`, tr.pts.slice().reverse(), tr.isBridge);
    }
    for (let i = 0; i < tramEdges.length; i += 1) {
        const e = tramEdges[i];
        const cands = outgoingTramByNode.get(e._endK);
        if (cands) {
            const a0 = e.coords[e.coords.length - 2];
            const a1 = e.coords[e.coords.length - 1];
            const d1x = a1[0] - a0[0];
            const d1y = a1[1] - a0[1];
            const l1 = Math.hypot(d1x, d1y);
            for (const j of cands) {
                if (j === i) continue;
                const b0 = tramEdges[j].coords[0];
                const b1 = tramEdges[j].coords[1];
                const d2x = b1[0] - b0[0];
                const d2y = b1[1] - b0[1];
                const l2 = Math.hypot(d2x, d2y);
                if (l1 > 1e-7 && l2 > 1e-7 && (d1x * d2x + d1y * d2y) / (l1 * l2) < -0.55) continue;
                e.next.push(j);
            }
        }
        delete e._endK;
    }

    const trains = stitchRailRoutes(railSegs).slice(0, 12).map(route => ({ ...route, oneway: false }));
    if (!tramEdges.length && !trains.length && !roadEdges.length && !walks.length) return null;
    return {
        tramGraph: { edges: tramEdges },
        trains,
        roadGraph: { edges: roadEdges },
        walks,
        topology: compiledTopology,
        coveredWayIds: [...coveredWayIds],
    };
}
