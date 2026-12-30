// Applies designs to a decoded baked tile before it is drawn: takes away the buildings they take and
// the trees, lamps and street furniture on the ground they lay, and adds their own buildings. The
// tile itself is baked without any plan. Pure: no Three.js, no DOM.

import { geoToLocal } from './math.js';

const TREE_STRIDE = 6;
const LAMP_STRIDE = 4;
const PROP_STRIDE = 6;
const WALL_STRIDE = 8;
// A wall stands on its building's outline: this much around the outline still belongs to it.
const OUTLINE_MARGIN_M = 0.35;
// A building goes whole once this share of its plan is taken, and else stays whole: a neighbour a new
// building only leans on shares a few hundredths (measured in Zagreb: up to 0.07, the next from 0.18).
const TAKEN_SHARE = 0.1;

function pointInRing(x, z, ring) {
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
        const a = ring[i];
        const b = ring[j];
        if ((a.z > z) !== (b.z > z) && x < ((b.x - a.x) * (z - a.z)) / (b.z - a.z) + a.x) inside = !inside;
    }
    return inside;
}

function nearRing(x, z, ring, marginM) {
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
        const ax = ring[j].x;
        const az = ring[j].z;
        const dx = ring[i].x - ax;
        const dz = ring[i].z - az;
        const t = Math.max(0, Math.min(1, ((x - ax) * dx + (z - az) * dz) / (dx * dx + dz * dz || 1)));
        if (Math.hypot(x - ax - dx * t, z - az - dz * t) <= marginM) return true;
    }
    return false;
}

function region(outer, holes, toPoint) {
    const ring = outer.map(toPoint);
    const bounds = { minX: Infinity, maxX: -Infinity, minZ: Infinity, maxZ: -Infinity };
    for (const { x, z } of ring) {
        bounds.minX = Math.min(bounds.minX, x);
        bounds.maxX = Math.max(bounds.maxX, x);
        bounds.minZ = Math.min(bounds.minZ, z);
        bounds.maxZ = Math.max(bounds.maxZ, z);
    }
    return { ring, holes: holes.map(hole => hole.map(toPoint)), bounds };
}

// { ground, buildings }: lists of { outer, holes } rings of [lon, lat] → the same in scene metres.
export function compileDesignClearance({ ground = [], buildings = [] } = {}, anchorLon, anchorLat) {
    const toPoint = ([lon, lat]) => geoToLocal(lon, lat, anchorLon, anchorLat);
    const compile = list => list.filter(item => item.outer?.length >= 3).map(item => region(item.outer, item.holes || [], toPoint));
    return { ground: compile(ground), buildings: compile(buildings) };
}

export function insideRegions(regions, x, z, marginM = 0) {
    return regions.some(({ ring, holes, bounds }) => {
        if (x < bounds.minX - marginM || x > bounds.maxX + marginM || z < bounds.minZ - marginM || z > bounds.maxZ + marginM) return false;
        if (pointInRing(x, z, ring)) return !holes.some(hole => pointInRing(x, z, hole) && !(marginM && nearRing(x, z, hole, marginM)));
        return marginM > 0 && nearRing(x, z, ring, marginM);
    });
}

function keepRecords(values, stride, xAt, zAt, cleared) {
    if (!values?.length) return values;
    const kept = [];
    for (let i = 0; i + stride <= values.length; i += stride) {
        if (!cleared(values[i + xAt], values[i + zAt])) for (let k = 0; k < stride; k += 1) kept.push(values[i + k]);
    }
    return kept.length === values.length ? values : Float32Array.from(kept);
}

// Which of the tile's buildings are taken, as a test of its triangles and one of its walls. A tile
// without records of its buildings answers for each triangle and wall by itself.
function takenBuildings(decoded, inside) {
    const { positions, indices } = decoded.buildings;
    const walls = decoded.walls;
    const corners = first => [indices[first] * 3, indices[first + 1] * 3, indices[first + 2] * 3];
    const triangleInside = (first) => {
        const [a, b, c] = corners(first);
        return inside((positions[a] + positions[b] + positions[c]) / 3, (positions[a + 2] + positions[b + 2] + positions[c + 2]) / 3);
    };
    const features = decoded.provenance?.buildingFeatures;
    if (!features?.length) {
        return {
            triangle: triangleInside,
            wall: i => inside((walls[i] + walls[i + 2]) / 2, (walls[i + 1] + walls[i + 3]) / 2),
        };
    }
    const triangles = new Set();
    const wallStarts = new Set();
    for (const feature of features) {
        let plan = 0;
        let covered = 0;
        for (let i = feature.firstIndex; i < feature.firstIndex + feature.indexCount; i += 3) {
            const [a, b, c] = corners(i);
            const area = Math.abs((positions[b] - positions[a]) * (positions[c + 2] - positions[a + 2])
                - (positions[c] - positions[a]) * (positions[b + 2] - positions[a + 2]));
            plan += area;
            if (area > 0 && triangleInside(i)) covered += area;
        }
        if (!covered || covered < plan * TAKEN_SHARE) continue;
        for (const [first, count] of [[feature.firstIndex, feature.indexCount], [feature.skirtFirstIndex, feature.skirtIndexCount]]) {
            for (let i = first; i < first + count; i += 3) triangles.add(i);
        }
        for (let w = feature.wallStart; w < feature.wallStart + feature.wallCount; w += 1) wallStarts.add(w * WALL_STRIDE);
    }
    return { triangle: first => triangles.has(first), wall: i => wallStarts.has(i) };
}

// Changes `decoded` in place. Triangles and walls keep their numbers, which the tile's spatial index
// refers to: a cleared triangle collapses to a point and a cleared wall to no height.
export function clearDesignLand(decoded, clearance, offsetX, offsetZ) {
    const near = regions => regions.filter(({ bounds }) => bounds.maxX >= offsetX - 40 && bounds.minX <= offsetX + decoded.spanX + 40
        && bounds.maxZ >= offsetZ - 40 && bounds.minZ <= offsetZ + decoded.spanZ + 40);
    const buildings = near(clearance.buildings);
    const ground = near(clearance.ground);
    let triangles = 0;
    if (buildings.length && decoded.buildings?.indices) {
        const { indices } = decoded.buildings;
        const taken = takenBuildings(decoded, (x, z) => insideRegions(buildings, x + offsetX, z + offsetZ, OUTLINE_MARGIN_M));
        for (let i = 0; i + 2 < indices.length; i += 3) {
            if (!taken.triangle(i)) continue;
            indices[i + 1] = indices[i];
            indices[i + 2] = indices[i];
            triangles += 1;
        }
        const walls = decoded.walls;
        for (let i = 0; walls && i + WALL_STRIDE <= walls.length; i += WALL_STRIDE) {
            if (taken.wall(i)) {
                walls[i + 4] = Infinity;
                walls[i + 5] = -Infinity;
            }
        }
    }
    if (ground.length) {
        const cleared = (x, z) => insideRegions(ground, x + offsetX, z + offsetZ);
        decoded.trees = keepRecords(decoded.trees, TREE_STRIDE, 0, 2, cleared);
        decoded.lamps = keepRecords(decoded.lamps, LAMP_STRIDE, 0, 2, cleared);
        decoded.props = keepRecords(decoded.props, PROP_STRIDE, 1, 3, cleared);
    }
    return { triangles };
}

function joined(a, b, Type = a.constructor) {
    const out = new Type(a.length + b.length);
    out.set(a);
    out.set(b, a.length);
    return out;
}

// `compiled` is buildBuildingsFromGeoJson's answer for this tile. The tile's spatial index is dropped,
// so collision is built again with the added walls and roofs.
export function addDesignBuildings(decoded, { buildings: added, walls } = {}, scaleX = 1, scaleZ = 1) {
    if (!added) return;
    for (let i = 0; i + 2 < added.positions.length; i += 3) { added.positions[i] *= scaleX; added.positions[i + 2] *= scaleZ; }
    for (let i = 0; walls && i + 3 < walls.length; i += 8) {
        walls[i] *= scaleX; walls[i + 1] *= scaleZ; walls[i + 2] *= scaleX; walls[i + 3] *= scaleZ;
    }
    const own = decoded.buildings;
    if (!own) {
        decoded.buildings = { ...added };
    } else {
        const first = own.positions.length / 3;
        const white = positions => new Uint8Array((positions.length / 3) * 4);
        decoded.buildings = {
            positions: joined(own.positions, added.positions),
            normals: joined(own.normals, added.normals),
            indices: joined(own.indices, Uint32Array.from(added.indices, index => index + first), Uint32Array),
            wall: joined(own.wall, added.wall),
            style: joined(own.style, added.style),
            color: joined(own.color || white(own.positions), added.color || white(added.positions)),
        };
    }
    decoded.walls = joined(decoded.walls || new Float32Array(0), walls);
    decoded.spatialIndex = null;
}
