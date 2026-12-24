// Pure tile geometry compiler for S3T1 baked-city tiles. Turns terrain grids,
// road/landuse/water polygons, buildings (extruded GeoJSON or surveyed MST1),
// and trees into quantized, merged GPU-ready tile buffers.

import earcut from 'earcut';
import {
    computeBuildingFacadeAttributes,
    encodeBakedCityTile,
    geoToTileLocal,
    latToMercatorY,
    lonToMercatorX,
    mercatorXToLon,
    mercatorYToLat,
    PROP_KINDS,
    seedOfId,
    tileLocalFrame,
} from './baked-city-tile.js';
import {
    buildAdaptiveTerrainField,
    bufferPolylineToPolygons,
    conditionTerrainGrid,
    emitConformingBoundaryWall,
    emitConformingGroundSurface,
    partitionGroundLayers,
    sampleElevationGrid,
} from './baked-ground-partition.js';

export { sampleElevationGrid };

const DEFAULT_GRID_SIZE = 129;
const CARRIAGEWAY_RECESS_M = -0.12;
const WATER_RECESS_M = -0.35;
const GROUND_PRIORITY_ORDER = Object.freeze([
    'rail',
    'asphalt',
    'cycleway',
    'footpath',
    'sidewalk',
    'greenery',
    'water',
]);
const SHARED_BOUNDS_SURFACE_KINDS = new Set([
    'terrain',
    'rail',
    'asphalt',
    'cycleway',
    'footpath',
    'sidewalk',
    'greenery',
    'water',
    'curb',
]);
const SURFACE_LIFT_M = Object.freeze({
    water: WATER_RECESS_M,
    greenery: 0.0,
    sidewalk: 0.0,
    footpath: 0.0,
    asphalt: CARRIAGEWAY_RECESS_M,
    cycleway: 0.0,
    rail: 0.0,
    platform: 0.0,
    roadMarking: CARRIAGEWAY_RECESS_M + 0.018,
    railSteel: 0.015,
    tactileStrip: 0.232,
});
const CURB_WIDTH_M = 0.16;

const DRIVABLE_HIGHWAYS = new Set([
    'motorway', 'motorway_link',
    'trunk', 'trunk_link',
    'primary', 'primary_link',
    'secondary', 'secondary_link',
    'tertiary', 'tertiary_link',
    'residential', 'unclassified',
]);
const LAMP_HIGHWAYS = new Set([
    ...DRIVABLE_HIGHWAYS,
    'pedestrian', 'living_street',
]);
const DEFAULT_ROAD_HALF_WIDTH_M = Object.freeze({
    motorway: 7.0, trunk: 6.5, primary: 5.5, secondary: 4.8,
    tertiary: 4.0, residential: 3.2, unclassified: 3.2,
    pedestrian: 3.5, living_street: 3.0,
});

function finite(value) {
    return typeof value === 'number' && Number.isFinite(value);
}

function stripClosingPoint(ring) {
    if (ring.length < 2) return ring;
    const first = ring[0];
    const last = ring[ring.length - 1];
    if (Math.hypot(last[0] - first[0], last[1] - first[1]) < 1e-6) {
        return ring.slice(0, -1);
    }
    return ring;
}

function ringSignedArea(ring) {
    let area = 0;
    for (let i = 0; i < ring.length; i += 1) {
        const a = ring[i];
        const b = ring[(i + 1) % ring.length];
        area += a[0] * b[1] - b[0] * a[1];
    }
    return area * 0.5;
}

function createMeshCollector() {
    const positions = [];
    const normals = [];
    const uvs = [];
    const indices = [];
    return {
        positions,
        normals,
        uvs,
        indices,
        pushVertex(x, y, z, nx, ny, nz) {
            const idx = positions.length / 3;
            positions.push(x, y, z);
            normals.push(nx, ny, nz);
            return idx;
        },
        pushVertexUv(x, y, z, nx, ny, nz, u, v) {
            const idx = positions.length / 3;
            positions.push(x, y, z);
            normals.push(nx, ny, nz);
            uvs.push(u, v);
            return idx;
        },
        pushTri(a, b, c) {
            indices.push(a, b, c);
        },
        pushFlatTri(ax, ay, az, bx, by, bz, cx, cy, cz) {
            const abx = bx - ax;
            const aby = by - ay;
            const abz = bz - az;
            const acx = cx - ax;
            const acy = cy - ay;
            const acz = cz - az;
            const nx = aby * acz - abz * acy;
            const ny = abz * acx - abx * acz;
            const nz = abx * acy - aby * acx;
            const len = Math.hypot(nx, ny, nz);
            if (!(len > 1e-7)) return;
            const inx = nx / len;
            const iny = ny / len;
            const inz = nz / len;
            const i0 = this.pushVertex(ax, ay, az, inx, iny, inz);
            const i1 = this.pushVertex(bx, by, bz, inx, iny, inz);
            const i2 = this.pushVertex(cx, cy, cz, inx, iny, inz);
            indices.push(i0, i1, i2);
        },
        finish(kind, { sharedTileBounds = false } = {}) {
            if (indices.length === 0) return null;
            return {
                kind,
                sharedTileBounds,
                positions: Float32Array.from(positions),
                normals: Float32Array.from(normals),
                uvs: uvs.length === (positions.length / 3) * 2 ? Float32Array.from(uvs) : null,
                indices: Uint32Array.from(indices),
            };
        },
    };
}

function pointInRing(x, z, ring) {
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
        const xi = ring[i][0], zi = ring[i][1];
        const xj = ring[j][0], zj = ring[j][1];
        if (((zi > z) !== (zj > z)) && (x < ((xj - xi) * (z - zi)) / (zj - zi) + xi)) {
            inside = !inside;
        }
    }
    return inside;
}

function makeIndexedRing(ring) {
    let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
    for (const pt of ring) {
        if (pt[0] < minX) minX = pt[0];
        if (pt[0] > maxX) maxX = pt[0];
        if (pt[1] < minZ) minZ = pt[1];
        if (pt[1] > maxZ) maxZ = pt[1];
    }
    return { ring, minX, maxX, minZ, maxZ };
}

function buildIndexedPolygons(polygons) {
    const out = [];
    for (const poly of polygons || []) {
        if (!poly?.outer || poly.outer.length < 3) continue;
        const indexed = makeIndexedRing(poly.outer);
        out.push({ ...indexed, holes: poly.holes || [] });
    }
    return out;
}

function pointInIndexedPolygons(x, z, indexedPolys) {
    for (let i = 0; i < indexedPolys.length; i += 1) {
        const p = indexedPolys[i];
        if (x < p.minX || x > p.maxX || z < p.minZ || z > p.maxZ) continue;
        if (!pointInRing(x, z, p.ring)) continue;
        let inHole = false;
        for (let h = 0; h < p.holes.length; h += 1) {
            if (pointInRing(x, z, p.holes[h])) { inHole = true; break; }
        }
        if (!inHole) return true;
    }
    return false;
}

function classifyRoadSurface(feature) {
    const props = feature?.properties || {};
    const rail = String(props.railway_type || props.railway || '').toLowerCase();
    // Heavy rail owns a dedicated gravel ballast corridor; street trams ride on
    // whichever asphalt or pedestrian plaza surface owns the street.
    if (rail === 'rail') return 'rail';
    if (rail === 'tram' || rail === 'light_rail') return null;
    const hw = String(props.highway_type || props.highway || '').toLowerCase();
    if (hw === 'cycleway') return 'cycleway';
    if (hw === 'pedestrian' || hw === 'footway' || hw === 'path' || hw === 'steps' || hw === 'living_street') {
        return 'sidewalk';
    }
    return 'asphalt';
}

function classifyDecorSurface(feature) {
    const t = String(feature?.properties?.t || '').toLowerCase();
    if (t === 'water') return 'water';
    if (t === 'paving' || t === 'playground') return 'sidewalk';
    if (t === 'parking') return 'asphalt';
    if (t === 'grass' || t === 'forest' || t === 'park' || t === 'meadow' || t === 'pitch' || t === 'flowerbed') return 'greenery';
    return null;
}

function extractPolygons(geometry) {
    if (!geometry) return [];
    if (geometry.type === 'Polygon') return [geometry.coordinates];
    if (geometry.type === 'MultiPolygon') return geometry.coordinates;
    return [];
}

function geoRingToTileLocal(ring, frame) {
    const stripped = stripClosingPoint(ring);
    const out = [];
    for (const pt of stripped) {
        if (!Array.isArray(pt) || pt.length < 2) continue;
        const p = geoToTileLocal(pt[0], pt[1], frame);
        out.push([p.x, p.z]);
    }
    return out;
}

// Decodes an MST1 binary tile (from /api/massing) directly into building triangles
// in our target z16 tile's local coordinate frame.
export function decodeMst1Payload(input) {
    const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
    if (bytes.byteLength < 96) throw new Error('Truncated MST1 payload');
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (bytes[0] !== 0x4d || bytes[1] !== 0x53 || bytes[2] !== 0x54 || bytes[3] !== 0x31) {
        throw new Error('Invalid MST1 magic');
    }
    const vertexCount = view.getUint32(60, true);
    const indexCount = view.getUint32(64, true);
    const featureCount = view.getUint32(68, true);
    const posOff = view.getUint32(72, true);
    const normOff = view.getUint32(76, true);
    const idxOff = view.getUint32(80, true);
    const featOff = view.getUint32(84, true);
    const minX = view.getFloat64(24, true);
    const minY = view.getFloat64(32, true);
    const spanX = view.getFloat64(40, true);
    const spanY = view.getFloat64(48, true);
    const zBase = view.getFloat32(56, true);

    const positions = new Float64Array(vertexCount * 3);
    const normals = new Float32Array(vertexCount * 3);
    for (let v = 0; v < vertexCount; v += 1) {
        const p = posOff + v * 6;
        const t = v * 3;
        positions[t] = minX + (view.getUint16(p, true) / 65535) * spanX;
        positions[t + 1] = minY + (view.getUint16(p + 2, true) / 65535) * spanY;
        positions[t + 2] = zBase + view.getInt16(p + 4, true) / 10;
        normals[t] = view.getInt8(normOff + t) / 127;
        normals[t + 1] = view.getInt8(normOff + t + 1) / 127;
        normals[t + 2] = view.getInt8(normOff + t + 2) / 127;
    }
    const indices = new Uint32Array(indexCount);
    for (let i = 0; i < indexCount; i += 1) {
        indices[i] = view.getUint32(idxOff + i * 4, true);
    }
    const features = [];
    for (let i = 0; i < featureCount; i += 1) {
        const off = featOff + i * 24;
        features.push({
            featureId: view.getBigUint64(off, true).toString(),
            firstIndex: view.getUint32(off + 8, true),
            indexCount: view.getUint32(off + 12, true),
            statusCode: view.getUint8(off + 16),
        });
    }
    return { positions, normals, indices, features };
}

function extractWallSegmentsFromTriangles(positions, indices, outWalls) {
    const edgeMap = new Map();
    for (let i = 0; i < indices.length; i += 3) {
        const ia = indices[i] * 3;
        const ib = indices[i + 1] * 3;
        const ic = indices[i + 2] * 3;
        const ax = positions[ia]; const ay = positions[ia + 1]; const az = positions[ia + 2];
        const bx = positions[ib]; const by = positions[ib + 1]; const bz = positions[ib + 2];
        const cx = positions[ic]; const cy = positions[ic + 1]; const cz = positions[ic + 2];
        const nx = (by - ay) * (cz - az) - (bz - az) * (cy - ay);
        const ny = (bz - az) * (cx - ax) - (bx - ax) * (cz - az);
        const nz = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
        const len = Math.hypot(nx, ny, nz);
        if (!(len > 1e-6) || Math.abs(ny) / len >= 0.35) continue;
        const baseY = Math.min(ay, by, cy);
        const topY = Math.max(ay, by, cy);
        if (topY - baseY < 1.2) continue;
        const pts = [[ax, az], [bx, bz], [cx, cz]];
        let best = null;
        let bestLenSq = 0;
        for (const [p, q] of [[pts[0], pts[1]], [pts[1], pts[2]], [pts[2], pts[0]]]) {
            const lsq = (q[0] - p[0]) ** 2 + (q[1] - p[1]) ** 2;
            if (lsq > bestLenSq) { bestLenSq = lsq; best = [p, q]; }
        }
        if (!best || bestLenSq < 0.72) continue;
        const [p, q] = best;
        const qx0 = Math.round(p[0] * 2); const qz0 = Math.round(p[1] * 2);
        const qx1 = Math.round(q[0] * 2); const qz1 = Math.round(q[1] * 2);
        const key = (qx0 < qx1 || (qx0 === qx1 && qz0 <= qz1))
            ? `${qx0},${qz0}|${qx1},${qz1}`
            : `${qx1},${qz1}|${qx0},${qz0}`;
        const existing = edgeMap.get(key);
        const hLen = Math.hypot(nx, nz) || 1;
        if (existing) {
            if (baseY < existing.baseY) existing.baseY = baseY;
            if (topY > existing.topY) existing.topY = topY;
        } else {
            edgeMap.set(key, {
                ax: p[0], az: p[1], bx: q[0], bz: q[1],
                baseY, topY, nx: nx / hLen, nz: nz / hLen,
            });
        }
    }
    for (const w of edgeMap.values()) {
        outWalls.push(w.ax, w.az, w.bx, w.bz, w.baseY, w.topY, w.nx, w.nz);
    }
}

function parseHexRgb(hex) {
    if (typeof hex !== 'string') return null;
    const m = hex.trim().match(/^#?([0-9a-f]{6})$/i);
    if (!m) return null;
    const n = parseInt(m[1], 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function buildIndexedColorPolygons(colorFeatures, frame) {
    const out = [];
    for (const item of colorFeatures || []) {
        const rgb = Array.isArray(item?.rgb) ? item.rgb : parseHexRgb(item?.hex);
        if (!rgb) continue;
        for (const poly of extractPolygons(item.geometry)) {
            const ring = geoRingToTileLocal(poly[0], frame);
            if (ring.length < 3) continue;
            const indexed = makeIndexedRing(ring);
            out.push({ ...indexed, r: rgb[0], g: rgb[1], b: rgb[2] });
        }
    }
    return out;
}

function lookupColorPolygonAt(x, z, colorPolys) {
    for (let i = 0; i < colorPolys.length; i += 1) {
        const p = colorPolys[i];
        if (x < p.minX || x > p.maxX || z < p.minZ || z > p.maxZ) continue;
        if (pointInRing(x, z, p.ring)) return p;
    }
    return null;
}

function assignMeasuredBuildingColors(positions, indices, features, colorPolys) {
    const vertexCount = Math.floor(positions.length / 3);
    const colors = new Uint8Array(vertexCount * 4);
    let matchedFeatures = 0;
    if (!colorPolys?.length && !features.some(f => f.measuredRgb)) {
        return { colors, matchedFeatures: 0 };
    }
    for (const f of features) {
        let rgb = f.measuredRgb || null;
        if (!rgb && colorPolys?.length) {
            let sx = 0, sz = 0, cnt = 0;
            const end = f.firstIndex + f.indexCount;
            for (let i = f.firstIndex; i < end; i += 1) {
                const vi = indices[i] * 3;
                sx += positions[vi];
                sz += positions[vi + 2];
                cnt += 1;
            }
            if (cnt > 0) {
                const hit = lookupColorPolygonAt(sx / cnt, sz / cnt, colorPolys);
                if (hit) rgb = [hit.r, hit.g, hit.b];
            }
        }
        if (!rgb) continue;
        matchedFeatures += 1;
        const end = f.firstIndex + f.indexCount;
        for (let i = f.firstIndex; i < end; i += 1) {
            const c = indices[i] * 4;
            colors[c] = rgb[0];
            colors[c + 1] = rgb[1];
            colors[c + 2] = rgb[2];
            colors[c + 3] = 255;
        }
    }
    return { colors, matchedFeatures };
}

// Clips a 3D polygon (array of [x, y, z]) to the half-space evalFn(p) >= 0.
function clipPoly3D(poly, evalFn) {
    if (poly.length < 3) return [];
    const out = [];
    let prev = poly[poly.length - 1];
    let prevVal = evalFn(prev);
    for (let i = 0; i < poly.length; i += 1) {
        const cur = poly[i];
        const curVal = evalFn(cur);
        if (curVal >= 0) {
            if (prevVal < 0) {
                const t = prevVal / (prevVal - curVal);
                out.push([
                    prev[0] + (cur[0] - prev[0]) * t,
                    prev[1] + (cur[1] - prev[1]) * t,
                    prev[2] + (cur[2] - prev[2]) * t,
                ]);
            }
            out.push(cur);
        } else if (prevVal >= 0) {
            const t = prevVal / (prevVal - curVal);
            out.push([
                prev[0] + (cur[0] - prev[0]) * t,
                prev[1] + (cur[1] - prev[1]) * t,
                prev[2] + (cur[2] - prev[2]) * t,
            ]);
        }
        prev = cur;
        prevVal = curVal;
    }
    return out.length >= 3 ? out : [];
}

function buildPassageCorridors(roads, frame, sampleLocal) {
    const corridors = [];
    const seen = new Set();
    for (const f of roads || []) {
        const props = f?.properties || {};
        const tags = props.tags || {};
        const tun = String(props.tunnel || tags.tunnel || '').toLowerCase();
        if (tun !== 'building_passage' && tun !== 'covered') continue;
        const lines = extractCenterlines(f, frame);
        for (const line of lines) {
            for (let i = 0; i < line.length - 1; i += 1) {
                const a = line[i];
                const b = line[i + 1];
                const dx = b[0] - a[0];
                const dz = b[1] - a[1];
                const segLen = Math.hypot(dx, dz);
                if (segLen < 1.8) continue;
                const mx = (a[0] + b[0]) * 0.5;
                const mz = (a[1] + b[1]) * 0.5;
                if (!insideTile(mx, mz, frame, 4)) continue;
                const key = `${Math.round(mx)}:${Math.round(mz)}`;
                if (seen.has(key)) continue;
                seen.add(key);
                const ux = dx / segLen;
                const uz = dz / segLen;
                const rx = -uz;
                const rz = ux;
                const halfLen = segLen * 0.5 + 1.0;
                const halfW = 1.8;
                const floorY = sampleLocal(mx, mz) + SURFACE_LIFT_M.sidewalk;
                const ceilY = floorY + 3.85;
                const pad = halfLen + halfW + 1;
                corridors.push({
                    mx, mz, ux, uz, rx, rz, halfLen, halfW, floorY, ceilY,
                    minX: mx - pad, maxX: mx + pad, minZ: mz - pad, maxZ: mz + pad,
                    carvedMinU: Infinity,
                    carvedMaxU: -Infinity,
                    carvedCount: 0,
                });
            }
        }
    }
    return corridors;
}

function carveTrianglesAgainstPassages(srcPos, srcNorm, srcIdx, srcFeatures, passages) {
    if (!passages?.length || !srcIdx?.length) {
        return { positions: srcPos, normals: srcNorm, indices: srcIdx, features: srcFeatures };
    }
    const collector = createMeshCollector();
    const outFeatures = [];

    const pushPoly = (poly, nx, ny, nz) => {
        if (poly.length < 3) return;
        const base = collector.pushVertex(poly[0][0], poly[0][1], poly[0][2], nx, ny, nz);
        let prev = collector.pushVertex(poly[1][0], poly[1][1], poly[1][2], nx, ny, nz);
        for (let k = 2; k < poly.length; k += 1) {
            const cur = collector.pushVertex(poly[k][0], poly[k][1], poly[k][2], nx, ny, nz);
            collector.pushTri(base, prev, cur);
            prev = cur;
        }
    };

    for (const f of srcFeatures) {
        const firstIndex = collector.indices.length;
        const end = f.firstIndex + f.indexCount;
        for (let i = f.firstIndex; i < end; i += 3) {
            const ia = srcIdx[i] * 3;
            const ib = srcIdx[i + 1] * 3;
            const ic = srcIdx[i + 2] * 3;
            const p0 = [srcPos[ia], srcPos[ia + 1], srcPos[ia + 2]];
            const p1 = [srcPos[ib], srcPos[ib + 1], srcPos[ib + 2]];
            const p2 = [srcPos[ic], srcPos[ic + 1], srcPos[ic + 2]];
            const nx = srcNorm[ia], ny = srcNorm[ia + 1], nz = srcNorm[ia + 2];

            // Only carve vertical wall triangles whose lower portion can overlap a passage.
            let pieces = [[p0, p1, p2]];
            if (Math.abs(ny) < 0.35) {
                const tMinX = Math.min(p0[0], p1[0], p2[0]);
                const tMaxX = Math.max(p0[0], p1[0], p2[0]);
                const tMinZ = Math.min(p0[2], p1[2], p2[2]);
                const tMaxZ = Math.max(p0[2], p1[2], p2[2]);
                const tMinY = Math.min(p0[1], p1[1], p2[1]);

                for (const c of passages) {
                    if (tMinY >= c.ceilY || tMaxX < c.minX || tMinX > c.maxX || tMaxZ < c.minZ || tMinZ > c.maxZ) {
                        continue;
                    }
                    const nextPieces = [];
                    for (const poly of pieces) {
                        // Quick check whether poly overlaps corridor along u and s
                        let minU = Infinity, maxU = -Infinity, minS = Infinity, maxS = -Infinity, pMinY = Infinity;
                        for (const pt of poly) {
                            const dx = pt[0] - c.mx;
                            const dz = pt[2] - c.mz;
                            const u = dx * c.ux + dz * c.uz;
                            const s = dx * c.rx + dz * c.rz;
                            if (u < minU) minU = u;
                            if (u > maxU) maxU = u;
                            if (s < minS) minS = s;
                            if (s > maxS) maxS = s;
                            if (pt[1] < pMinY) pMinY = pt[1];
                        }
                        if (pMinY >= c.ceilY || maxU < -c.halfLen || minU > c.halfLen || maxS < -c.halfW || minS > c.halfW) {
                            nextPieces.push(poly);
                            continue;
                        }
                        // Carve doorway: keep y >= ceilY, keep s <= -halfW, keep s >= +halfW.
                        const above = clipPoly3D(poly, pt => pt[1] - c.ceilY);
                        if (above.length >= 3) nextPieces.push(above);
                        const below = clipPoly3D(poly, pt => c.ceilY - pt[1]);
                        if (below.length >= 3) {
                            const left = clipPoly3D(below, pt => -c.halfW - ((pt[0] - c.mx) * c.rx + (pt[2] - c.mz) * c.rz));
                            if (left.length >= 3) nextPieces.push(left);
                            const right = clipPoly3D(below, pt => ((pt[0] - c.mx) * c.rx + (pt[2] - c.mz) * c.rz) - c.halfW);
                            if (right.length >= 3) nextPieces.push(right);
                            const midU = (Math.max(-c.halfLen, minU) + Math.min(c.halfLen, maxU)) * 0.5;
                            if (midU < c.carvedMinU) c.carvedMinU = midU;
                            if (midU > c.carvedMaxU) c.carvedMaxU = midU;
                            c.carvedCount += 1;
                        }
                    }
                    pieces = nextPieces;
                    if (!pieces.length) break;
                }
            }
            for (const poly of pieces) pushPoly(poly, nx, ny, nz);
        }
        const count = collector.indices.length - firstIndex;
        if (count >= 3) {
            outFeatures.push({ ...f, firstIndex, indexCount: count });
        }
    }
    return {
        positions: Float32Array.from(collector.positions),
        normals: Float32Array.from(collector.normals),
        indices: Uint32Array.from(collector.indices),
        features: outFeatures,
    };
}

function emitPassageLinings(collector, passages) {
    for (const c of passages || []) {
        if (c.carvedCount === 0) continue;
        const u0 = Math.max(-c.halfLen, c.carvedMinU - 0.6);
        const u1 = Math.min(c.halfLen, c.carvedMaxU + 0.6);
        if (u1 - u0 < 1.2) continue;
        const w = c.halfW - 0.04;
        const x0 = c.mx + c.ux * u0;
        const z0 = c.mz + c.uz * u0;
        const x1 = c.mx + c.ux * u1;
        const z1 = c.mz + c.uz * u1;
        const rx = c.rx * w;
        const rz = c.rz * w;
        const y0 = c.floorY - 0.05;
        const y1 = c.ceilY;
        // Ceiling soffit
        collector.pushFlatTri(x0 - rx, y1, z0 - rz, x1 - rx, y1, z1 - rz, x1 + rx, y1, z1 + rz);
        collector.pushFlatTri(x0 - rx, y1, z0 - rz, x1 + rx, y1, z1 + rz, x0 + rx, y1, z0 + rz);
        // Left & right interior passage walls
        collector.pushFlatTri(x0 - rx, y0, z0 - rz, x1 - rx, y0, z1 - rz, x1 - rx, y1, z1 - rz);
        collector.pushFlatTri(x0 - rx, y0, z0 - rz, x1 - rx, y1, z1 - rz, x0 - rx, y1, z0 - rz);
        collector.pushFlatTri(x1 + rx, y0, z1 + rz, x0 + rx, y0, z0 + rz, x0 + rx, y1, z0 + rz);
        collector.pushFlatTri(x1 + rx, y0, z1 + rz, x0 + rx, y1, z0 + rz, x1 + rx, y1, z1 + rz);
    }
}

function pointToPolylineDistM(px, pz, line) {
    let bestSq = Infinity;
    for (let i = 0; i < line.length - 1; i += 1) {
        const a = line[i];
        const b = line[i + 1];
        const dx = b[0] - a[0];
        const dz = b[1] - a[1];
        const lenSq = dx * dx + dz * dz;
        const t = lenSq > 1e-6 ? Math.max(0, Math.min(1, ((px - a[0]) * dx + (pz - a[1]) * dz) / lenSq)) : 0;
        const qx = a[0] + dx * t;
        const qz = a[1] + dz * t;
        const dSq = (px - qx) ** 2 + (pz - qz) ** 2;
        if (dSq < bestSq) bestSq = dSq;
    }
    return Math.sqrt(bestSq);
}

function pointClearOfAsphalt(px, pz, indexedAsphalt, marginM = 1.2) {
    if (!indexedAsphalt?.length) return true;
    if (pointInIndexedPolygons(px, pz, indexedAsphalt)) return false;
    if (marginM > 0) {
        if (pointInIndexedPolygons(px + marginM, pz, indexedAsphalt)) return false;
        if (pointInIndexedPolygons(px - marginM, pz, indexedAsphalt)) return false;
        if (pointInIndexedPolygons(px, pz + marginM, indexedAsphalt)) return false;
        if (pointInIndexedPolygons(px, pz - marginM, indexedAsphalt)) return false;
    }
    return true;
}

function addBridgeStructure(deckCollector, structCollector, line, halfW, deckLiftM, heightAt, frame, {
    indexedAsphalt = null,
    skipStructure = false,
} = {}) {
    const slabThicknessM = 0.65;
    const parapetH = 1.02;
    const parapetW = 0.24;
    const pierSpacingM = 18;
    const maxStep = 6;
    const cum = [0];
    for (let i = 0; i < line.length - 1; i += 1) {
        cum.push(cum[i] + Math.hypot(line[i + 1][0] - line[i][0], line[i + 1][1] - line[i][1]));
    }
    const totalLen = cum[cum.length - 1];
    if (totalLen < 3) return null;

    // Sample true abutment embankment elevations at both ends (plus 3 m approach behind ends)
    const pStart = line[0];
    const pStartNext = line[1];
    const sDx = pStartNext[0] - pStart[0];
    const sDz = pStartNext[1] - pStart[1];
    const sLen = Math.hypot(sDx, sDz) || 1;
    const yStart = Math.max(
        heightAt(pStart[0], pStart[1]),
        heightAt(pStart[0] - (sDx / sLen) * 3.0, pStart[1] - (sDz / sLen) * 3.0),
    );
    const pEnd = line[line.length - 1];
    const pEndPrev = line[line.length - 2];
    const eDx = pEnd[0] - pEndPrev[0];
    const eDz = pEnd[1] - pEndPrev[1];
    const eLen = Math.hypot(eDx, eDz) || 1;
    const yEnd = Math.max(
        heightAt(pEnd[0], pEnd[1]),
        heightAt(pEnd[0] + (eDx / eLen) * 3.0, pEnd[1] + (eDz / eLen) * 3.0),
    );

    // Measure minimum ground elevation under the crossing span
    let minUnderY = Infinity;
    for (let i = 0; i < line.length - 1; i += 1) {
        const a = line[i];
        const b = line[i + 1];
        const steps = Math.max(1, Math.ceil((cum[i + 1] - cum[i]) / 4));
        for (let s = 0; s <= steps; s += 1) {
            const dist = cum[i] + (cum[i + 1] - cum[i]) * (s / steps);
            const frac = dist / totalLen;
            if (frac < 0.15 || frac > 0.85) continue;
            const gy = heightAt(a[0] + (b[0] - a[0]) * (s / steps), a[1] + (b[1] - a[1]) * (s / steps));
            if (gy < minUnderY) minUnderY = gy;
        }
    }
    if (!Number.isFinite(minUnderY)) minUnderY = Math.min(yStart, yEnd);
    const hasEmbankments = Math.min(yStart, yEnd) - minUnderY >= 2.6;
    const minDeckY = minUnderY + Math.min(deckLiftM, 5.0);

    // Smooth abutment-to-abutment deck profile (eliminates ski-jump wings over embankments!)
    const deckAtDist = (dist) => {
        const frac = Math.max(0, Math.min(1, dist / totalLen));
        const linear = yStart + (yEnd - yStart) * frac;
        if (hasEmbankments) {
            // Spans straight across from embankment to embankment, ensuring clearance over dip
            const bell = Math.sin(Math.PI * frac);
            const needLift = Math.max(0, minDeckY - linear);
            return linear + needLift * bell;
        }
        // Flat terrain overpass: smoothly arch from flush abutments up to clearance height
        const ramp = Math.sin(Math.PI * frac);
        return linear + Math.max(0, minDeckY - linear) * ramp;
    };

    const projectDist = (x, z) => {
        let bestSq = Infinity;
        let bestDist = 0;
        for (let i = 0; i < line.length - 1; i += 1) {
            const a = line[i];
            const b = line[i + 1];
            const dx = b[0] - a[0];
            const dz = b[1] - a[1];
            const lenSq = dx * dx + dz * dz;
            const t = lenSq > 1e-6 ? Math.max(0, Math.min(1, ((x - a[0]) * dx + (z - a[1]) * dz) / lenSq)) : 0;
            const qx = a[0] + dx * t;
            const qz = a[1] + dz * t;
            const dSq = (x - qx) ** 2 + (z - qz) ** 2;
            if (dSq < bestSq) {
                bestSq = dSq;
                bestDist = cum[i] + Math.sqrt(lenSq) * t;
            }
        }
        return bestDist;
    };
    const elevAt = (x, z) => deckAtDist(projectDist(x, z));

    if (skipStructure) return elevAt;

    let pierAccum = pierSpacingM * 0.5;
    for (let i = 0; i < line.length - 1; i += 1) {
        const a = line[i];
        const b = line[i + 1];
        const dx = b[0] - a[0];
        const dz = b[1] - a[1];
        const segLen = Math.hypot(dx, dz);
        if (segLen < 0.2) continue;
        const ux = dx / segLen;
        const uz = dz / segLen;
        const rx = -uz;
        const rz = ux;
        const steps = Math.max(1, Math.ceil(segLen / maxStep));
        for (let s = 0; s < steps; s += 1) {
            const t0 = s / steps;
            const t1 = (s + 1) / steps;
            const x0 = a[0] + dx * t0;
            const z0 = a[1] + dz * t0;
            const x1 = a[0] + dx * t1;
            const z1 = a[1] + dz * t1;
            if (!insideTile((x0 + x1) * 0.5, (z0 + z1) * 0.5, frame, 2.0)) continue;
            // Walkable/drivable top deck
            emitRibbonQuad(deckCollector, x0, z0, x1, z1, halfW, elevAt, 0.02, 0);
            // Concrete girder slab + side walls
            emitRibbonQuad(structCollector, x0, z0, x1, z1, halfW + 0.15, elevAt, -slabThicknessM, slabThicknessM);
            // Left & right side parapets
            const pOff = halfW + 0.04;
            emitRibbonQuad(structCollector, x0 - rx * pOff, z0 - rz * pOff, x1 - rx * pOff, z1 - rz * pOff, parapetW * 0.5, elevAt, 0, parapetH);
            emitRibbonQuad(structCollector, x0 + rx * pOff, z0 + rz * pOff, x1 + rx * pOff, z1 + rz * pOff, parapetW * 0.5, elevAt, 0, parapetH);
        }
        // Vertical concrete bridge piers ONLY outside drivable asphalt carriageways & embankment slopes
        let pos = 0;
        while (pos < segLen) {
            const need = pierSpacingM - pierAccum;
            if (pos + need > segLen) {
                pierAccum += segLen - pos;
                break;
            }
            pos += need;
            pierAccum = 0;
            const spanDist = cum[i] + pos;
            if (spanDist < 5.5 || spanDist > totalLen - 5.5) continue;
            const px = a[0] + ux * pos;
            const pz = a[1] + uz * pos;
            if (!insideTile(px, pz, frame, 1.0)) continue;
            if (!pointClearOfAsphalt(px, pz, indexedAsphalt, 1.4)) continue;
            const gy = heightAt(px, pz) - 0.6;
            const topY = deckAtDist(spanDist) - slabThicknessM;
            const pierH = topY - gy;
            if (pierH < 1.8) continue;
            const pierHalfW = Math.min(halfW * 0.58, 1.9);
            const pierHalfLen = 0.52;
            emitRibbonQuad(
                structCollector,
                px - ux * pierHalfLen, pz - uz * pierHalfLen,
                px + ux * pierHalfLen, pz + uz * pierHalfLen,
                pierHalfW,
                () => gy, 0, pierH,
            );
        }
    }
    return elevAt;
}

function appendMst1FoundationSkirts(positions, normals, indices, wall, style, color, features, sampleLocal, outWalls) {
    if (!sampleLocal || !features?.length) {
        return { positions, normals, indices, wall, style, color };
    }
    const extraPos = [];
    const extraNorm = [];
    const extraIdx = [];
    const extraWall = [];
    const extraStyle = [];
    const extraColor = color ? [] : null;
    const baseVertOffset = positions.length / 3;
    let addedVerts = 0;

    for (const f of features) {
        const end = f.firstIndex + f.indexCount;
        let featMinY = Infinity;
        let sampleVert = -1;
        for (let i = f.firstIndex; i < end; i += 1) {
            const vi = indices[i];
            const y = positions[vi * 3 + 1];
            if (y < featMinY) featMinY = y;
            if (sampleVert < 0) sampleVert = vi;
        }
        if (!Number.isFinite(featMinY) || sampleVert < 0) continue;

        const fSeed = style[sampleVert * 4];
        const fHeightCode = style[sampleVert * 4 + 1];
        const fSurveyed = style[sampleVert * 4 + 2];
        const fMeasured = style[sampleVert * 4 + 3];
        const fR = color ? color[sampleVert * 4] : 0;
        const fG = color ? color[sampleVert * 4 + 1] : 0;
        const fB = color ? color[sampleVert * 4 + 2] : 0;
        const fA = color ? color[sampleVert * 4 + 3] : 0;

        // Deduplicate bottom wall edges belonging to this building feature
        const featEdges = new Map();
        for (let i = f.firstIndex; i < end; i += 3) {
            const ia = indices[i] * 3;
            const ib = indices[i + 1] * 3;
            const ic = indices[i + 2] * 3;
            const ax = positions[ia], ay = positions[ia + 1], az = positions[ia + 2];
            const bx = positions[ib], by = positions[ib + 1], bz = positions[ib + 2];
            const cx = positions[ic], cy = positions[ic + 1], cz = positions[ic + 2];
            const nx = (by - ay) * (cz - az) - (bz - az) * (cy - ay);
            const ny = (bz - az) * (cx - ax) - (bx - ax) * (cz - az);
            const nz = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
            const len = Math.hypot(nx, ny, nz);
            if (!(len > 1e-6) || Math.abs(ny) / len >= 0.35) continue;
            const baseY = Math.min(ay, by, cy);
            const topY = Math.max(ay, by, cy);
            if (topY - baseY < 1.2) continue;
            const pts = [[ax, az], [bx, bz], [cx, cz]];
            let best = null, bestLenSq = 0;
            for (const [p, q] of [[pts[0], pts[1]], [pts[1], pts[2]], [pts[2], pts[0]]]) {
                const lsq = (q[0] - p[0]) ** 2 + (q[1] - p[1]) ** 2;
                if (lsq > bestLenSq) { bestLenSq = lsq; best = [p, q]; }
            }
            if (!best || bestLenSq < 0.25) continue;
            const [p, q] = best;
            const qx0 = Math.round(p[0] * 4), qz0 = Math.round(p[1] * 4);
            const qx1 = Math.round(q[0] * 4), qz1 = Math.round(q[1] * 4);
            const key = (qx0 < qx1 || (qx0 === qx1 && qz0 <= qz1))
                ? `${qx0},${qz0}|${qx1},${qz1}`
                : `${qx1},${qz1}|${qx0},${qz0}`;
            const ex = featEdges.get(key);
            const hLen = Math.hypot(nx, nz) || 1;
            if (ex) {
                if (baseY < ex.baseY) ex.baseY = baseY;
                if (topY > ex.topY) ex.topY = topY;
            } else {
                featEdges.set(key, { ax: p[0], az: p[1], bx: q[0], bz: q[1], baseY, topY, nx: nx / hLen, nz: nz / hLen });
            }
        }

        for (const e of featEdges.values()) {
            // Only extend real building base walls (skip upper-floor overhangs / roof parapets)
            if (e.baseY > featMinY + 0.65) continue;
            if (e.topY - e.baseY < 2.6) continue;
            const gA = sampleLocal(e.ax, e.az);
            const gB = sampleLocal(e.bx, e.bz);
            if (!finite(gA) || !finite(gB)) continue;
            const minG = Math.min(gA, gB);
            const maxG = Math.max(gA, gB);
            const gap = e.baseY - minG;
            if (gap <= 0.25) continue;
            // Ground floating buildings on steep slopes / bad survey datums up to 18 m above downhill street
            if (e.baseY - maxG > 18.0) continue;

            const needY = minG - 0.85;
            const extH = (e.baseY + 0.04) - needY;
            const dx = e.bx - e.ax;
            const dz = e.bz - e.az;
            const flip = (dz * e.nx - dx * e.nz) < 0;
            const p0x = flip ? e.bx : e.ax;
            const p0z = flip ? e.bz : e.az;
            const p1x = flip ? e.ax : e.bx;
            const p1z = flip ? e.az : e.bz;
            const segLenM = Math.hypot(dx, dz);
            const segLenCm = Math.min(65535, Math.round(segLenM * 100));
            const extHCm = Math.min(65535, Math.round(extH * 100));
            // For tall floating gaps (>= 3.0 m on steep slopes), continue facade windows down to the street;
            // for shorter slope skirts, draw a solid stone foundation plinth.
            const showWindows = gap >= 3.0;
            const winTopCm = showWindows ? extHCm : 0;
            const v0 = baseVertOffset + addedVerts;

            extraPos.push(
                p0x, needY, p0z,
                p1x, needY, p1z,
                p1x, e.baseY + 0.04, p1z,
                p0x, e.baseY + 0.04, p0z,
            );
            const hVals = [0, 0, extHCm, extHCm];
            const alongVals = [0, segLenCm, segLenCm, 0];
            for (let k = 0; k < 4; k += 1) {
                extraNorm.push(e.nx, 0, e.nz);
                extraWall.push(showWindows ? hVals[k] : 0, alongVals[k], segLenCm, winTopCm);
                extraStyle.push(fSeed, Math.max(fHeightCode, 16), fSurveyed, fMeasured);
                if (extraColor) {
                    extraColor.push(fR, fG, fB, fA);
                }
            }
            extraIdx.push(v0, v0 + 2, v0 + 1, v0, v0 + 3, v0 + 2);
            addedVerts += 4;
            if (outWalls) {
                outWalls.push(p0x, p0z, p1x, p1z, needY, e.baseY + 0.04, e.nx, e.nz);
            }
        }
    }

    if (addedVerts === 0) return { positions, normals, indices, wall, style, color };

    const concatF32 = (a, b) => { const o = new Float32Array(a.length + b.length); o.set(a); o.set(b, a.length); return o; };
    const concatU32 = (a, b) => { const o = new Uint32Array(a.length + b.length); o.set(a); o.set(b, a.length); return o; };
    const concatU16 = (a, b) => { const o = new Uint16Array(a.length + b.length); o.set(a); o.set(b, a.length); return o; };
    const concatU8 = (a, b) => { const o = new Uint8Array(a.length + b.length); o.set(a); o.set(b, a.length); return o; };

    return {
        positions: concatF32(positions, extraPos),
        normals: concatF32(normals, extraNorm),
        indices: concatU32(indices, extraIdx),
        wall: concatU16(wall, extraWall),
        style: concatU8(style, extraStyle),
        color: extraColor ? concatU8(color, extraColor) : null,
    };
}

function buildBuildingsFromMst1(mst1Buffers, frame, hiddenFeatureIds = null, { colorPolys = null, passages = null, sampleLocal = null } = {}) {
    const collector = createMeshCollector();
    const features = [];
    const seenIds = new Set();
    for (const item of mst1Buffers) {
        const buf = item?.bytes || item;
        const filterToTile = item?.oversized === true;
        const mst = decodeMst1Payload(buf);
        const vCount = mst.positions.length / 3;
        const localPos = new Float32Array(vCount * 3);
        const localNorm = new Float32Array(vCount * 3);
        for (let v = 0; v < vCount; v += 1) {
            const t = v * 3;
            const lon = mercatorXToLon(mst.positions[t]);
            const lat = mercatorYToLat(mst.positions[t + 1]);
            const p = geoToTileLocal(lon, lat, frame);
            localPos[t] = p.x;
            localPos[t + 1] = mst.positions[t + 2];
            localPos[t + 2] = p.z;
            const nx = mst.normals[t];
            const ny = mst.normals[t + 1];
            const nz = mst.normals[t + 2];
            const len = Math.hypot(nx, nz, ny) || 1;
            localNorm[t] = nx / len;
            localNorm[t + 1] = nz / len;
            localNorm[t + 2] = -ny / len;
        }
        for (const f of mst.features) {
            if (seenIds.has(f.featureId)) continue;
            if (hiddenFeatureIds?.has(f.featureId)) continue;
            const end = f.firstIndex + f.indexCount;
            if (filterToTile) {
                let bMinX = Infinity, bMaxX = -Infinity, bMinZ = Infinity, bMaxZ = -Infinity;
                for (let i = f.firstIndex; i < end; i += 1) {
                    const t = mst.indices[i] * 3;
                    const x = localPos[t];
                    const z = localPos[t + 2];
                    if (x < bMinX) bMinX = x;
                    if (x > bMaxX) bMaxX = x;
                    if (z < bMinZ) bMinZ = z;
                    if (z > bMaxZ) bMaxZ = z;
                }
                const cx = (bMinX + bMaxX) * 0.5;
                const cz = (bMinZ + bMaxZ) * 0.5;
                if (cx < 0 || cx >= frame.spanX || cz < 0 || cz >= frame.spanZ) continue;
            }
            seenIds.add(f.featureId);
            const firstIndex = collector.indices.length;
            const remap = new Map();
            for (let i = f.firstIndex; i < end; i += 1) {
                const srcIdx = mst.indices[i];
                let dstIdx = remap.get(srcIdx);
                if (dstIdx === undefined) {
                    const t = srcIdx * 3;
                    dstIdx = collector.pushVertex(
                        localPos[t], localPos[t + 1], localPos[t + 2],
                        localNorm[t], localNorm[t + 1], localNorm[t + 2],
                    );
                    remap.set(srcIdx, dstIdx);
                }
                collector.indices.push(dstIdx);
            }
            const count = collector.indices.length - firstIndex;
            if (count >= 3) {
                features.push({
                    featureId: f.featureId,
                    firstIndex,
                    indexCount: count,
                    statusCode: f.statusCode,
                    surveyed: f.statusCode === 1,
                    measuredRoof: f.statusCode === 1 || f.statusCode === 2 || f.statusCode === 5,
                });
            }
        }
    }
    if (collector.indices.length === 0) return { buildings: null, walls: [], coloredBuildings: 0 };
    let positions = Float32Array.from(collector.positions);
    let normals = Float32Array.from(collector.normals);
    let indices = Uint32Array.from(collector.indices);
    let finalFeatures = features;
    if (passages?.length) {
        const carved = carveTrianglesAgainstPassages(positions, normals, indices, features, passages);
        positions = carved.positions;
        normals = carved.normals;
        indices = carved.indices;
        finalFeatures = carved.features;
    }
    const { wall, style } = computeBuildingFacadeAttributes({ positions, indices, features: finalFeatures });
    const { colors: color, matchedFeatures: coloredBuildings } = assignMeasuredBuildingColors(
        positions, indices, finalFeatures, colorPolys,
    );
    const walls = [];
    extractWallSegmentsFromTriangles(positions, indices, walls);
    const grounded = appendMst1FoundationSkirts(positions, normals, indices, wall, style, color, finalFeatures, sampleLocal, walls);
    return { buildings: grounded, walls, coloredBuildings };
}

function estimateBuildingHeightM(props, areaM2) {
    const direct = Number(props?.height ?? props?.height_m ?? props?.eave_height_m);
    if (Number.isFinite(direct) && direct >= 2) return Math.min(240, direct);
    const levels = Number(props?.num_floors ?? props?.levels ?? props?.storeys);
    if (Number.isFinite(levels) && levels >= 1) return Math.min(240, levels * 3.1);
    if (areaM2 > 600) return 14;
    if (areaM2 > 180) return 10;
    return 7;
}

function emit3DMeshFeature(collector, feature, frame) {
    const polys = extractPolygons(feature.geometry);
    if (!polys.length) return false;

    // Determine tile ownership from footprint (preferred) or 3D vertex centroid so
    // neighbouring tiles never duplicate a building straddling a tile border.
    let cx = 0;
    let cz = 0;
    let cCount = 0;
    const fpPolys = feature?.properties?.footprint ? extractPolygons(feature.properties.footprint) : [];
    if (fpPolys.length && fpPolys[0][0]?.length >= 3) {
        const ring = geoRingToTileLocal(fpPolys[0][0], frame);
        for (const p of ring) { cx += p[0]; cz += p[1]; cCount += 1; }
    }
    if (cCount === 0) {
        for (const poly of polys) {
            const outer = poly[0];
            if (!Array.isArray(outer)) continue;
            for (const c of outer) {
                if (!Array.isArray(c) || c.length < 3) continue;
                const p = geoToTileLocal(c[0], c[1], frame);
                cx += p.x; cz += p.z; cCount += 1;
            }
        }
    }
    if (cCount === 0) return false;
    cx /= cCount;
    cz /= cCount;
    if (cx < 0 || cx >= frame.spanX || cz < 0 || cz >= frame.spanZ) return false;

    const toLocal3D = (ring) => {
        if (!Array.isArray(ring) || ring.length < 3) return [];
        const pts = [];
        for (const c of ring) {
            if (!Array.isArray(c) || c.length < 3) continue;
            const lon = Number(c[0]);
            const lat = Number(c[1]);
            const y = Number(c[2]);
            if (!Number.isFinite(lon) || !Number.isFinite(lat) || !Number.isFinite(y)) continue;
            const p = geoToTileLocal(lon, lat, frame);
            pts.push([p.x, y, p.z]);
        }
        if (pts.length > 1) {
            const f = pts[0];
            const l = pts[pts.length - 1];
            if (Math.hypot(f[0] - l[0], f[1] - l[1], f[2] - l[2]) < 1e-4) pts.pop();
        }
        return pts;
    };

    // Pre-convert all faces and filter out disconnected floating LiDAR sub-shells
    // (rooftop noise blobs / crane artifacts hovering in mid-air above a grounded building).
    const convertedFaces = [];
    let featMinY = Infinity;
    for (const poly of polys) {
        const outer = toLocal3D(poly[0]);
        if (outer.length < 3) continue;
        const holes = [];
        for (let h = 1; h < poly.length; h += 1) {
            const hr = toLocal3D(poly[h]);
            if (hr.length >= 3) holes.push(hr);
        }
        let fMinY = Infinity; let fMaxY = -Infinity;
        let fMinX = Infinity; let fMaxX = -Infinity;
        let fMinZ = Infinity; let fMaxZ = -Infinity;
        for (const p of outer) {
            if (p[0] < fMinX) fMinX = p[0]; if (p[0] > fMaxX) fMaxX = p[0];
            if (p[1] < fMinY) fMinY = p[1]; if (p[1] > fMaxY) fMaxY = p[1];
            if (p[2] < fMinZ) fMinZ = p[2]; if (p[2] > fMaxZ) fMaxZ = p[2];
        }
        if (fMinY < featMinY) featMinY = fMinY;
        convertedFaces.push({ outer, holes, fMinX, fMaxX, fMinY, fMaxY, fMinZ, fMaxZ });
    }
    if (!convertedFaces.length) return false;

    let activeFaces = convertedFaces;
    if (convertedFaces.length >= 6) {
        const nFaces = convertedFaces.length;
        const parent = new Int32Array(nFaces).fill(-1);
        const find = (idx) => {
            let r = idx;
            while (parent[r] >= 0) r = parent[r];
            while (idx !== r) { const nxt = parent[idx]; parent[idx] = r; idx = nxt; }
            return r;
        };
        const union = (a, b) => {
            const ra = find(a); const rb = find(b);
            if (ra !== rb) parent[ra] = rb;
        };
        const vertOwner = new Map();
        for (let i = 0; i < nFaces; i += 1) {
            for (const p of convertedFaces[i].outer) {
                const k = `${Math.round(p[0] * 5)},${Math.round(p[1] * 5)},${Math.round(p[2] * 5)}`;
                const prev = vertOwner.get(k);
                if (prev === undefined) vertOwner.set(k, i);
                else union(prev, i);
            }
        }
        const comps = new Map();
        for (let i = 0; i < nFaces; i += 1) {
            const r = find(i);
            const fc = convertedFaces[i];
            let c = comps.get(r);
            if (!c) {
                c = { minX: fc.fMinX, maxX: fc.fMaxX, minY: fc.fMinY, maxY: fc.fMaxY, minZ: fc.fMinZ, maxZ: fc.fMaxZ };
                comps.set(r, c);
            } else {
                if (fc.fMinX < c.minX) c.minX = fc.fMinX; if (fc.fMaxX > c.maxX) c.maxX = fc.fMaxX;
                if (fc.fMinY < c.minY) c.minY = fc.fMinY; if (fc.fMaxY > c.maxY) c.maxY = fc.fMaxY;
                if (fc.fMinZ < c.minZ) c.minZ = fc.fMinZ; if (fc.fMaxZ > c.maxZ) c.maxZ = fc.fMaxZ;
            }
        }
        if (comps.size > 1) {
            const groundedComps = [];
            for (const c of comps.values()) {
                if (c.minY <= featMinY + 2.5) groundedComps.push(c);
            }
            const keptRoots = new Set();
            for (const [r, c] of comps.entries()) {
                if (c.minY <= featMinY + 2.5) {
                    keptRoots.add(r);
                    continue;
                }
                // Only keep an elevated disconnected shell if it rests directly on a grounded
                // component's roof (e.g. a real rooftop elevator shaft), never floating mid-air.
                const midX = (c.minX + c.maxX) * 0.5;
                const midZ = (c.minZ + c.maxZ) * 0.5;
                const supported = groundedComps.some(g => (
                    midX >= g.minX - 0.5 && midX <= g.maxX + 0.5
                    && midZ >= g.minZ - 0.5 && midZ <= g.maxZ + 0.5
                    && c.minY <= g.maxY + 0.45
                ));
                if (supported) keptRoots.add(r);
            }
            activeFaces = convertedFaces.filter((_, i) => keptRoots.has(find(i)));
        }
    }

    // For dense LiDAR meshes (> 48 faces), lightly snap micro-tessellation noise and drop
    // sub-0.08 m^2 sliver triangles to keep GPU triangle counts lean while preserving roof forms.
    const isDense = activeFaces.length > 48;
    const minTriArea2 = isDense ? 0.16 : 1e-5; // 2 * area (0.08 m^2 when dense)
    const snapPt = (p) => (isDense
        ? [Math.round(p[0] * 6) / 6, Math.round(p[1] * 8) / 8, Math.round(p[2] * 6) / 6]
        : p);

    let emitted = false;
    for (const face of activeFaces) {
        const outer = isDense ? face.outer.map(snapPt) : face.outer;
        const holes = isDense ? face.holes.map(hr => hr.map(snapPt)) : face.holes;

        // Newell's method computes exact outward polygon normal in Three.js (X=east, Y=up, Z=south).
        let nx = 0;
        let ny = 0;
        let nz = 0;
        for (let i = 0; i < outer.length; i += 1) {
            const a = outer[i];
            const b = outer[(i + 1) % outer.length];
            nx += (a[1] - b[1]) * (a[2] + b[2]);
            ny += (a[2] - b[2]) * (a[0] + b[0]);
            nz += (a[0] - b[0]) * (a[1] + b[1]);
        }
        const nLen = Math.hypot(nx, ny, nz);
        if (nLen < minTriArea2) continue;
        nx /= nLen;
        ny /= nLen;
        nz /= nLen;

        // Skip invisible bottom foundation caps under solid buildings.
        if (ny < -0.85) continue;

        if (outer.length === 3 && holes.length === 0) {
            const [a, b, c] = outer;
            const v0 = collector.pushVertex(a[0], a[1], a[2], nx, ny, nz);
            const v1 = collector.pushVertex(b[0], b[1], b[2], nx, ny, nz);
            const v2 = collector.pushVertex(c[0], c[1], c[2], nx, ny, nz);
            collector.pushTri(v0, v1, v2);
            emitted = true;
            continue;
        }

        const allPts = [...outer];
        const holeOffsets = [];
        for (const hr of holes) {
            holeOffsets.push(allPts.length);
            for (const p of hr) allPts.push(p);
        }

        // Project onto dominant normal plane for robust 2D earcut triangulation.
        const ax = Math.abs(nx);
        const ay = Math.abs(ny);
        const az = Math.abs(nz);
        const flat2d = [];
        if (ay >= ax && ay >= az) {
            for (const p of allPts) flat2d.push(p[0], p[2]);
        } else if (ax >= az) {
            for (const p of allPts) flat2d.push(p[2], p[1]);
        } else {
            for (const p of allPts) flat2d.push(p[0], p[1]);
        }

        const tris = earcut(flat2d, holeOffsets.length ? holeOffsets : undefined, 2);
        if (!tris.length) continue;

        const baseVert = collector.positions.length / 3;
        for (const p of allPts) {
            collector.pushVertex(p[0], p[1], p[2], nx, ny, nz);
        }
        for (let i = 0; i < tris.length; i += 3) {
            const ia = tris[i];
            const ib = tris[i + 1];
            const ic = tris[i + 2];
            const a = allPts[ia];
            const b = allPts[ib];
            const c = allPts[ic];
            const e1x = b[0] - a[0]; const e1y = b[1] - a[1]; const e1z = b[2] - a[2];
            const e2x = c[0] - a[0]; const e2y = c[1] - a[1]; const e2z = c[2] - a[2];
            const cxN = e1y * e2z - e1z * e2y;
            const cyN = e1z * e2x - e1x * e2z;
            const czN = e1x * e2y - e1y * e2x;
            const dot = cxN * nx + cyN * ny + czN * nz;
            if (dot >= 0) collector.pushTri(baseVert + ia, baseVert + ib, baseVert + ic);
            else collector.pushTri(baseVert + ia, baseVert + ic, baseVert + ib);
        }
        emitted = true;
    }
    return emitted;
}

function buildBuildingsFromGeoJson(buildingFeatures, frame, sampleLocal, { colorPolys = null, passages = null } = {}) {
    const collector = createMeshCollector();
    const features = [];
    const seen = new Set();

    for (const feature of buildingFeatures || []) {
        const props = feature?.properties || {};
        // Stated-material landmarks are streamed as full PBR LMD1 custom 3D models.
        if (props.material || props.source === 'landmark') continue;
        if (String(props.use_class || '').trim().toLowerCase() === 'cesta') continue;
        const id = `${props.source || 'b'}:${props.object_id ?? feature?.id ?? features.length}`;
        if (seen.has(id)) continue;
        seen.add(id);

        const firstIndex = collector.indices.length;
        const is3DMesh = props.geometry_kind === 'mesh';
        if (is3DMesh) {
            if (!emit3DMeshFeature(collector, feature, frame)) continue;
            const count = collector.indices.length - firstIndex;
            if (count >= 3) {
                features.push({
                    featureId: id,
                    firstIndex,
                    indexCount: count,
                    surveyed: true,
                    measuredRoof: true,
                    measuredRgb: parseHexRgb(props.facade_color),
                });
            }
            continue;
        }

        const polys = extractPolygons(feature.geometry);
        if (!polys.length) continue;

        for (const poly of polys) {
            const outer = geoRingToTileLocal(poly[0], frame);
            if (outer.length < 3) continue;
            // Assign building to the tile that owns its centroid so neighbours never duplicate it.
            let cx = 0; let cz = 0;
            for (const p of outer) { cx += p[0]; cz += p[1]; }
            cx /= outer.length; cz /= outer.length;
            if (cx < 0 || cx >= frame.spanX || cz < 0 || cz >= frame.spanZ) continue;

            const holes = poly.slice(1).map(r => geoRingToTileLocal(r, frame)).filter(r => r.length >= 3);
            let minGround = Infinity;
            for (const p of outer) {
                const g = sampleLocal(p[0], p[1]);
                if (g < minGround) minGround = g;
            }
            const baseY = (Number.isFinite(minGround) ? minGround : 0) - 0.8;
            const area = Math.abs(ringSignedArea(outer));
            const heightM = estimateBuildingHeightM(feature.properties, area);
            const topY = baseY + heightM + 0.8;

            // Roof triangulation
            const flat = [];
            const holeOffsets = [];
            for (const p of outer) flat.push(p[0], p[1]);
            for (const h of holes) {
                holeOffsets.push(flat.length / 2);
                for (const p of h) flat.push(p[0], p[1]);
            }
            const roofTris = earcut(flat, holeOffsets.length ? holeOffsets : undefined, 2);
            const roofStart = collector.positions.length / 3;
            for (let i = 0; i < flat.length / 2; i += 1) {
                collector.pushVertex(flat[i * 2], topY, flat[i * 2 + 1], 0, 1, 0);
            }
            for (let i = 0; i < roofTris.length; i += 3) {
                const ia = roofTris[i]; const ib = roofTris[i + 1]; const ic = roofTris[i + 2];
                const ax = flat[ia * 2]; const az = flat[ia * 2 + 1];
                const bx = flat[ib * 2]; const bz = flat[ib * 2 + 1];
                const cx2 = flat[ic * 2]; const cz2 = flat[ic * 2 + 1];
                const ny = (bz - az) * (cx2 - ax) - (bx - ax) * (cz2 - az);
                if (ny >= 0) collector.pushTri(roofStart + ia, roofStart + ib, roofStart + ic);
                else collector.pushTri(roofStart + ia, roofStart + ic, roofStart + ib);
            }

            // Walls for outer ring (outward) and holes (inward)
            const emitWalls = (ring, wantOutward) => {
                const areaSign = ringSignedArea(ring) >= 0 ? 1 : -1;
                const flip = wantOutward ? (areaSign < 0) : (areaSign > 0);
                for (let i = 0; i < ring.length; i += 1) {
                    const a = ring[i];
                    const b = ring[(i + 1) % ring.length];
                    const p0 = flip ? b : a;
                    const p1 = flip ? a : b;
                    const dx = p1[0] - p0[0];
                    const dz = p1[1] - p0[1];
                    const len = Math.hypot(dx, dz);
                    if (len < 0.15) continue;
                    const nx = dz / len;
                    const nz = -dx / len;
                    const v0 = collector.pushVertex(p0[0], baseY, p0[1], nx, 0, nz);
                    const v1 = collector.pushVertex(p1[0], baseY, p1[1], nx, 0, nz);
                    const v2 = collector.pushVertex(p1[0], topY, p1[1], nx, 0, nz);
                    const v3 = collector.pushVertex(p0[0], topY, p0[1], nx, 0, nz);
                    collector.pushTri(v0, v2, v1);
                    collector.pushTri(v0, v3, v2);
                }
            };
            emitWalls(outer, true);
            for (const h of holes) emitWalls(h, false);
        }
        const count = collector.indices.length - firstIndex;
        if (count >= 3) {
            features.push({
                featureId: id,
                firstIndex,
                indexCount: count,
                surveyed: false,
                measuredRoof: Number.isFinite(Number(feature?.properties?.height ?? feature?.properties?.eave_height_m)),
                measuredRgb: parseHexRgb(feature?.properties?.facade_color),
            });
        }
    }
    if (collector.indices.length === 0) return { buildings: null, walls: [], coloredBuildings: 0 };
    let positions = Float32Array.from(collector.positions);
    let normals = Float32Array.from(collector.normals);
    let indices = Uint32Array.from(collector.indices);
    let finalFeatures = features;
    if (passages?.length) {
        const carved = carveTrianglesAgainstPassages(positions, normals, indices, features, passages);
        positions = carved.positions;
        normals = carved.normals;
        indices = carved.indices;
        finalFeatures = carved.features;
    }
    const { wall, style } = computeBuildingFacadeAttributes({ positions, indices, features: finalFeatures });
    const { colors: color, matchedFeatures: coloredBuildings } = assignMeasuredBuildingColors(
        positions, indices, finalFeatures, colorPolys,
    );
    const walls = [];
    extractWallSegmentsFromTriangles(positions, indices, walls);
    const grounded = appendMst1FoundationSkirts(positions, normals, indices, wall, style, color, finalFeatures, sampleLocal, walls);
    return { buildings: grounded, walls, coloredBuildings };
}

function packTrees(treeList, frame, sampleLocal) {
    const out = [];
    for (const t of treeList || []) {
        if (!finite(t.lon) || !finite(t.lat)) continue;
        const p = geoToTileLocal(t.lon, t.lat, frame);
        if (p.x < 0 || p.x >= frame.spanX || p.z < 0 || p.z >= frame.spanZ) continue;
        const y = sampleLocal(p.x, p.z);
        const heightM = finite(t.heightM) ? Math.max(3, Math.min(35, t.heightM)) : 8.5;
        const crownM = finite(t.crownRadiusM) ? Math.max(1.2, Math.min(12, t.crownRadiusM)) : heightM * 0.34;
        const tone = seedOfId(`${t.lon.toFixed(5)},${t.lat.toFixed(5)}`) % 4;
        const kindAndTone = (t.conifer ? 4 : 0) + tone;
        out.push(p.x, y, p.z, heightM, crownM, kindAndTone);
    }
    return Float32Array.from(out);
}

function extractCenterlines(feature, frame) {
    const geom = feature?.properties?.centerline_geometry || (
        feature?.geometry?.type === 'LineString' || feature?.geometry?.type === 'MultiLineString'
            ? feature.geometry
            : null
    );
    if (!geom) return [];
    const lines = geom.type === 'LineString'
        ? [geom.coordinates]
        : geom.type === 'MultiLineString'
            ? geom.coordinates
            : [];
    const out = [];
    for (const coords of lines) {
        if (!Array.isArray(coords) || coords.length < 2) continue;
        const pts = [];
        for (const c of coords) {
            if (!Array.isArray(c) || c.length < 2) continue;
            const p = geoToTileLocal(c[0], c[1], frame);
            pts.push([p.x, p.z]);
        }
        if (pts.length >= 2) out.push(pts);
    }
    return out;
}

function insideTile(x, z, frame, margin = 1) {
    return x >= -margin && x <= frame.spanX + margin && z >= -margin && z <= frame.spanZ + margin;
}

function emitRibbonQuad(collector, ax, az, bx, bz, halfW, heightAt, liftM, heightM = 0) {
    const dx = bx - ax;
    const dz = bz - az;
    const len = Math.hypot(dx, dz);
    if (len < 0.05) return;
    const nx = (-dz / len) * halfW;
    const nz = (dx / len) * halfW;
    const ya = heightAt(ax, az) + liftM;
    const yb = heightAt(bx, bz) + liftM;
    const topA = ya + heightM;
    const topB = yb + heightM;
    // Top face (+Y normal)
    const v0 = collector.pushVertex(ax - nx, topA, az - nz, 0, 1, 0);
    const v1 = collector.pushVertex(ax + nx, topA, az + nz, 0, 1, 0);
    const v2 = collector.pushVertex(bx + nx, topB, bz + nz, 0, 1, 0);
    const v3 = collector.pushVertex(bx - nx, topB, bz - nz, 0, 1, 0);
    // Ensure upward-facing winding
    const crossY = ((az + nz) - (az - nz)) * ((bx + nx) - (ax - nx))
        - ((ax + nx) - (ax - nx)) * ((bz + nz) - (az - nz));
    if (crossY >= 0) {
        collector.pushTri(v0, v1, v2);
        collector.pushTri(v0, v2, v3);
    } else {
        collector.pushTri(v0, v2, v1);
        collector.pushTri(v0, v3, v2);
    }
    if (heightM > 0.01) {
        // Vertical sides of raised steel rail
        collector.pushFlatTri(ax - nx, ya, az - nz, bx - nx, yb, bz - nz, bx - nx, topB, bz - nz);
        collector.pushFlatTri(ax - nx, ya, az - nz, bx - nx, topB, bz - nz, ax - nx, topA, az - nz);
        collector.pushFlatTri(bx + nx, yb, bz + nz, ax + nx, ya, az + nz, ax + nx, topA, az + nz);
        collector.pushFlatTri(bx + nx, yb, bz + nz, ax + nx, topA, az + nz, bx + nx, topB, bz + nz);
    }
}

function laneOffsetsForRoad(props) {
    const hw = String(props?.highway_type || props?.highway || '').toLowerCase();
    const tags = props?.tags || props || {};
    const lanes = Number(tags.lanes);
    const laneW = 3.1;
    if (Number.isFinite(lanes) && lanes >= 2 && lanes <= 8) {
        const count = Math.round(lanes);
        const offsets = [];
        for (let i = 1; i < count; i += 1) {
            offsets.push((i - count * 0.5) * laneW);
        }
        return offsets;
    }
    if (hw === 'primary' || hw === 'trunk' || hw === 'motorway') return [-laneW, 0, laneW];
    if (hw === 'secondary' || hw === 'tertiary' || hw === 'residential' || hw === 'unclassified') return [0];
    return [];
}

function roadHalfWidthM(props) {
    const tags = props?.tags || props || {};
    const w = Number(props?.width_meters ?? tags.width);
    if (Number.isFinite(w) && w >= 2 && w <= 40) return w * 0.5;
    const lanes = Number(tags.lanes);
    if (Number.isFinite(lanes) && lanes >= 1 && lanes <= 8) return Math.max(2.6, lanes * 1.65);
    const hw = String(props?.highway_type || props?.highway || '').toLowerCase();
    return DEFAULT_ROAD_HALF_WIDTH_M[hw] ?? 3.2;
}

function tracePolylineDirection(line, startIndex, step, targetDistM = 8, minDistM = 4.5) {
    const origin = line[startIndex];
    let total = 0;
    let prev = origin;
    let samplePt = null;
    for (let idx = startIndex + step; idx >= 0 && idx < line.length; idx += step) {
        const cur = line[idx];
        const seg = Math.hypot(cur[0] - prev[0], cur[1] - prev[1]);
        if (seg < 0.05) continue;
        if (!samplePt && total + seg >= targetDistM) {
            const t = (targetDistM - total) / seg;
            samplePt = [prev[0] + (cur[0] - prev[0]) * t, prev[1] + (cur[1] - prev[1]) * t];
        }
        total += seg;
        prev = cur;
        if (total >= targetDistM) break;
    }
    if (total < minDistM) return null;
    const end = samplePt || prev;
    const dx = end[0] - origin[0];
    const dz = end[1] - origin[1];
    const len = Math.hypot(dx, dz);
    if (len < 0.5) return null;
    return { dx: dx / len, dz: dz / len };
}

function addDashedLaneMarkings(collector, line, offsets, heightAt, frame, clearZones = null) {
    const dashLen = 3.0;
    const period = 6.0;
    const halfW = 0.075;
    for (const lateral of offsets) {
        let accum = 0;
        for (let i = 0; i < line.length - 1; i += 1) {
            const a = line[i];
            const b = line[i + 1];
            const dx = b[0] - a[0];
            const dz = b[1] - a[1];
            const segLen = Math.hypot(dx, dz);
            if (segLen < 0.2) continue;
            const ux = dx / segLen;
            const uz = dz / segLen;
            const rx = -uz;
            const rz = ux;
            let pos = 0;
            while (pos < segLen) {
                const phase = (accum + pos) % period;
                if (phase < dashLen) {
                    const take = Math.min(dashLen - phase, segLen - pos);
                    if (take >= 0.4) {
                        const sx = a[0] + ux * pos + rx * lateral;
                        const sz = a[1] + uz * pos + rz * lateral;
                        const ex = a[0] + ux * (pos + take) + rx * lateral;
                        const ez = a[1] + uz * (pos + take) + rz * lateral;
                        const mx = (sx + ex) * 0.5;
                        const mz = (sz + ez) * 0.5;
                        let blocked = false;
                        if (clearZones) {
                            for (const zc of clearZones) {
                                const ddx = mx - zc.x;
                                const ddz = mz - zc.z;
                                if (ddx * ddx + ddz * ddz < zc.r2) { blocked = true; break; }
                            }
                        }
                        if (!blocked && insideTile(mx, mz, frame, 0.5)) {
                            emitRibbonQuad(collector, sx, sz, ex, ez, halfW, heightAt, SURFACE_LIFT_M.roadMarking, 0);
                        }
                    }
                    pos += Math.max(0.1, dashLen - phase);
                } else {
                    pos += period - phase;
                }
            }
            accum += segLen;
        }
    }
}

function addParkingBayMarkings(collector, parkingPolys, heightAt, frame) {
    if (!parkingPolys || parkingPolys.length === 0) return;
    const lineHalfW = 0.055; // 11 cm crisp European parking stall line
    const liftM = 0.022;     // 2.2 cm lift clears 1 cm S3T1 Y-quantization cleanly above asphalt
    const inPoly = (x, z, outer, holes) => {
        if (!pointInRing(x, z, outer)) return false;
        for (let h = 0; h < holes.length; h += 1) {
            if (pointInRing(x, z, holes[h])) return false;
        }
        return true;
    };
    const emitLine = (x0, z0, x1, z1) => {
        const mx = (x0 + x1) * 0.5;
        const mz = (z0 + z1) * 0.5;
        if (!insideTile(mx, mz, frame, 0.5)) return;
        emitRibbonQuad(collector, x0, z0, x1, z1, lineHalfW, heightAt, liftM, 0);
    };

    for (const poly of parkingPolys) {
        const { outer, holes } = poly;
        if (!outer || outer.length < 3) continue;
        const area = Math.abs(ringSignedArea(outer));
        if (area < 24 || area > 28000) continue;

        let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
        for (const p of outer) {
            if (p[0] < minX) minX = p[0];
            if (p[0] > maxX) maxX = p[0];
            if (p[1] < minZ) minZ = p[1];
            if (p[1] > maxZ) maxZ = p[1];
        }
        if (maxX < -2 || minX > frame.spanX + 2 || maxZ < -2 || minZ > frame.spanZ + 2) continue;

        // Collect straight boundary edges with inward normals
        const edges = [];
        for (let i = 0; i < outer.length; i += 1) {
            const a = outer[i];
            const b = outer[(i + 1) % outer.length];
            const dx = b[0] - a[0];
            const dz = b[1] - a[1];
            const len = Math.hypot(dx, dz);
            if (len < 5.0) continue;
            const ex = dx / len;
            const ez = dz / len;
            // Pick whichever normal points inside the parking polygon
            const midX = (a[0] + b[0]) * 0.5;
            const midZ = (a[1] + b[1]) * 0.5;
            let nx = -ez;
            let nz = ex;
            if (!inPoly(midX + nx * 0.65, midZ + nz * 0.65, outer, holes)) {
                nx = ez;
                nz = -ex;
                if (!inPoly(midX + nx * 0.65, midZ + nz * 0.65, outer, holes)) continue;
            }
            edges.push({ a, ex, ez, nx, nz, len });
        }
        if (edges.length === 0) continue;
        edges.sort((u, v) => v.len - u.len);

        const occupied = []; // accepted stall center + half-span bounding circles to avoid crossing rows
        const stallFits = (ox, oz, ex, ez, nx, nz, s0, s1, d0, d1) => {
            const margin = 0.28;
            const pts = [
                [s0 + margin, d0 + margin],
                [s1 - margin, d0 + margin],
                [s0 + margin, d1 - margin],
                [s1 - margin, d1 - margin],
                [(s0 + s1) * 0.5, (d0 + d1) * 0.5],
            ];
            for (const [s, d] of pts) {
                const px = ox + ex * s + nx * d;
                const pz = oz + ez * s + nz * d;
                if (!inPoly(px, pz, outer, holes)) return false;
            }
            const cx = ox + ex * ((s0 + s1) * 0.5) + nx * ((d0 + d1) * 0.5);
            const cz = oz + ez * ((s0 + s1) * 0.5) + nz * ((d0 + d1) * 0.5);
            const minSep = Math.min(s1 - s0, d1 - d0) * 0.88;
            for (const prev of occupied) {
                if (Math.hypot(cx - prev[0], cz - prev[1]) < Math.min(minSep, prev[2])) return false;
            }
            return { cx, cz, r: minSep };
        };

        const placeRow = (ox, oz, ex, ez, nx, nz, rowLen, depthStart, { preferParallel = false } = {}) => {
            const variants = preferParallel
                ? [{ mode: 'parallel', span: 5.4, depth: 2.25 }, { mode: 'perp', span: 2.5, depth: 4.9 }]
                : [{ mode: 'perp', span: 2.5, depth: 4.9 }, { mode: 'parallel', span: 5.4, depth: 2.25 }];
            for (const v of variants) {
                const clearance = 0.45;
                const usable = rowLen - clearance * 2;
                const count = Math.floor(usable / v.span);
                if (count < 1) continue;
                const startS = clearance + (usable - count * v.span) * 0.5;
                const kept = [];
                for (let k = 0; k < count; k += 1) {
                    const s0 = startS + k * v.span;
                    const s1 = s0 + v.span;
                    const hit = stallFits(ox, oz, ex, ez, nx, nz, s0, s1, depthStart, depthStart + v.depth);
                    if (hit) kept.push({ s0, s1, hit });
                }
                if (kept.length === 0) continue;
                if (v.mode === 'perp' && kept.length < 2 && rowLen >= 6.0) continue;
                for (const st of kept) occupied.push([st.hit.cx, st.hit.cz, st.hit.r]);
                const dFront = depthStart + 0.24;
                const dBack = depthStart + v.depth - 0.16;
                const pt = (s, d) => [ox + ex * s + nx * d, oz + ez * s + nz * d];
                // Emit stall divider lines (deduped shared boundaries) + back curb/stop line
                const seenDiv = new Set();
                for (const st of kept) {
                    for (const s of [st.s0, st.s1]) {
                        const key = Math.round(s * 100);
                        if (seenDiv.has(key)) continue;
                        seenDiv.add(key);
                        const p0 = pt(s, dFront);
                        const p1 = pt(s, dBack);
                        emitLine(p0[0], p0[1], p1[0], p1[1]);
                    }
                    const b0 = pt(st.s0 + 0.08, dBack);
                    const b1 = pt(st.s1 - 0.08, dBack);
                    emitLine(b0[0], b0[1], b1[0], b1[1]);
                }
                return v.mode;
            }
            return null;
        };

        // 1. Perimeter rows along qualifying straight edges (perpendicular first, parallel fallback on narrow bays)
        for (const e of edges.slice(0, 6)) {
            placeRow(e.a[0], e.a[1], e.ex, e.ez, e.nx, e.nz, e.len, 0.12);
        }

        // 2. Interior double-loaded parking aisles for larger surface parking lots (4.9 m stall + 5.8 m drive aisle)
        if (area >= 420) {
            const main = edges[0];
            let maxDepth = 0;
            for (const p of outer) {
                const d = (p[0] - main.a[0]) * main.nx + (p[1] - main.a[1]) * main.nz;
                if (d > maxDepth) maxDepth = d;
            }
            // Start first interior row after outer row (5.0 m) + drive aisle (5.8 m) = 10.8 m
            for (let rowD = 10.8; rowD + 5.2 < maxDepth - 5.6; rowD += 15.6) {
                placeRow(main.a[0], main.a[1], main.ex, main.ez, main.nx, main.nz, main.len, rowD);
                if (rowD + 10.0 < maxDepth - 5.6) {
                    placeRow(main.a[0], main.a[1], main.ex, main.ez, main.nx, main.nz, main.len, rowD + 4.95);
                }
            }
        }
    }
}

function addZebraCrosswalk(collector, x, z, dirX, dirZ, roadHalfW, heightAt, frame) {
    if (!insideTile(x, z, frame, 0)) return;
    const rx = -dirZ;
    const rz = dirX;
    const stripeLen = 2.6;
    const stripeHalfW = 0.22;
    const pitch = 0.85;
    const usable = Math.max(1.2, roadHalfW - 0.55);
    const count = Math.floor(usable / pitch);
    for (let k = -count; k <= count; k += 1) {
        const off = k * pitch;
        const cx = x + rx * off;
        const cz = z + rz * off;
        emitRibbonQuad(
            collector,
            cx - dirX * (stripeLen * 0.5), cz - dirZ * (stripeLen * 0.5),
            cx + dirX * (stripeLen * 0.5), cz + dirZ * (stripeLen * 0.5),
            stripeHalfW, heightAt, SURFACE_LIFT_M.roadMarking, 0,
        );
    }
}

function railGaugeMeters(props, railType) {
    const raw = props?.gauge ?? props?.tags?.gauge;
    if (raw != null && raw !== '') {
        const parsed = Number.parseFloat(String(raw).trim());
        if (Number.isFinite(parsed) && parsed > 0) {
            const m = parsed >= 100 ? parsed / 1000 : parsed;
            if (m >= 0.6 && m <= 2.0) return m;
        }
    }
    return railType === 'tram' ? 1.0 : 1.435;
}

function tramNodeKey(pt) {
    return `${Math.round(pt[0] * 10)}:${Math.round(pt[1] * 10)}`;
}

function makeMiterJoin(nx1, nz1, nx2, nz2, maxMiter = 1.45) {
    const bx = nx1 + nx2;
    const bz = nz1 + nz2;
    const bLen = Math.hypot(bx, bz);
    if (bLen < 1e-4) return [nx1, nz1];
    const ux = bx / bLen;
    const uz = bz / bLen;
    const cosHalf = ux * nx1 + uz * nz1;
    const scale = cosHalf > 0.35 ? Math.min(maxMiter, 1 / cosHalf) : 1;
    return [ux * scale, uz * scale];
}

function computePolylineMiterJoins(line) {
    const n = line.length;
    const joins = new Array(n);
    const segNorms = [];
    for (let i = 0; i < n - 1; i += 1) {
        const dx = line[i + 1][0] - line[i][0];
        const dz = line[i + 1][1] - line[i][1];
        const len = Math.hypot(dx, dz);
        segNorms.push(len > 1e-5 ? [-dz / len, dx / len] : [0, 0]);
    }
    for (let i = 0; i < n; i += 1) {
        const prev = i > 0 ? segNorms[i - 1] : null;
        const next = i < n - 1 ? segNorms[i] : null;
        const hasPrev = prev && (prev[0] !== 0 || prev[1] !== 0);
        const hasNext = next && (next[0] !== 0 || next[1] !== 0);
        if (hasPrev && hasNext) {
            joins[i] = makeMiterJoin(prev[0], prev[1], next[0], next[1]);
        } else if (hasNext) {
            joins[i] = [next[0], next[1]];
        } else if (hasPrev) {
            joins[i] = [prev[0], prev[1]];
        } else {
            joins[i] = [1, 0];
        }
    }
    return joins;
}

function subdividePolyline(line, maxStepM = 1.8) {
    if (!line || line.length < 2) return line || [];
    const out = [line[0]];
    for (let i = 0; i < line.length - 1; i += 1) {
        const a = line[i];
        const b = line[i + 1];
        const dx = b[0] - a[0];
        const dz = b[1] - a[1];
        const len = Math.hypot(dx, dz);
        if (len < 0.05) continue;
        const steps = Math.max(1, Math.ceil(len / maxStepM));
        for (let s = 1; s <= steps; s += 1) {
            const t = s / steps;
            out.push([a[0] + dx * t, a[1] + dz * t]);
        }
    }
    return out;
}

// Direct port of classic Station3D track smoothing (core/track-smooth.js) plus
// degree-2 way stitching, mitered continuous joins, and 3+ way switch-throat
// junction detection so tram curves flow smoothly without V-openings or kinks.
function prepareSmoothedTramTracks(rawEntries) {
    if (!rawEntries || rawEntries.length === 0) {
        return { tracks: [], junctions: [] };
    }

    // 1. Clean duplicate consecutive points
    const cleaned = [];
    for (const entry of rawEntries) {
        const src = entry.line;
        if (!Array.isArray(src) || src.length < 2) continue;
        const pts = [src[0]];
        for (let i = 1; i < src.length; i += 1) {
            const prev = pts[pts.length - 1];
            if (Math.hypot(src[i][0] - prev[0], src[i][1] - prev[1]) >= 0.08) {
                pts.push(src[i]);
            }
        }
        if (pts.length >= 2) cleaned.push({ line: pts, gaugeM: entry.gaugeM });
    }

    // 2. Stitch degree-2 split OSM ways that meet smoothly at a shared endpoint
    //    so curves split across multiple OSM ways get a single continuous Bézier fillet.
    const endpointCount = new Map();
    for (const e of cleaned) {
        const k0 = tramNodeKey(e.line[0]);
        const k1 = tramNodeKey(e.line[e.line.length - 1]);
        endpointCount.set(k0, (endpointCount.get(k0) || 0) + 1);
        endpointCount.set(k1, (endpointCount.get(k1) || 0) + 1);
        for (let i = 1; i < e.line.length - 1; i += 1) {
            const ki = tramNodeKey(e.line[i]);
            endpointCount.set(ki, (endpointCount.get(ki) || 0) + 2);
        }
    }
    const merged = cleaned.map(e => ({ line: e.line.slice(), gaugeM: e.gaugeM, alive: true }));
    let didMerge = true;
    while (didMerge) {
        didMerge = false;
        for (let i = 0; i < merged.length; i += 1) {
            const a = merged[i];
            if (!a.alive) continue;
            const endKey = tramNodeKey(a.line[a.line.length - 1]);
            if (endpointCount.get(endKey) !== 2) continue;
            const aPrev = a.line[a.line.length - 2];
            const aEnd = a.line[a.line.length - 1];
            const adx = aEnd[0] - aPrev[0];
            const adz = aEnd[1] - aPrev[1];
            const aLen = Math.hypot(adx, adz) || 1;
            for (let j = 0; j < merged.length; j += 1) {
                if (i === j) continue;
                const b = merged[j];
                if (!b.alive || Math.abs(a.gaugeM - b.gaugeM) > 0.02) continue;
                const bStartKey = tramNodeKey(b.line[0]);
                const bEndKey = tramNodeKey(b.line[b.line.length - 1]);
                let cand = null;
                if (bStartKey === endKey) {
                    cand = b.line;
                } else if (bEndKey === endKey) {
                    cand = b.line.slice().reverse();
                }
                if (!cand) continue;
                const bdx = cand[1][0] - cand[0][0];
                const bdz = cand[1][1] - cand[0][1];
                const bLen = Math.hypot(bdx, bdz) || 1;
                const dot = (adx * bdx + adz * bdz) / (aLen * bLen);
                if (dot < 0.55) continue; // only stitch smooth continuations (<= ~56 deg)
                for (let k = 1; k < cand.length; k += 1) a.line.push(cand[k]);
                b.alive = false;
                didMerge = true;
                break;
            }
        }
    }
    const stitched = merged.filter(m => m.alive);

    // 3. Identify structural nodes (used more than once across stitched lines = switches/crossings)
    const nodeUseCount = new Map();
    const junctionAccum = new Map();
    for (const e of stitched) {
        const line = e.line;
        for (let i = 0; i < line.length; i += 1) {
            const k = tramNodeKey(line[i]);
            nodeUseCount.set(k, (nodeUseCount.get(k) || 0) + 1);
        }
    }
    for (const e of stitched) {
        const line = e.line;
        const halfW = e.gaugeM * 0.5 + 0.55;
        for (let i = 0; i < line.length; i += 1) {
            const k = tramNodeKey(line[i]);
            const deg = (i > 0 ? 1 : 0) + (i < line.length - 1 ? 1 : 0);
            let rec = junctionAccum.get(k);
            if (!rec) junctionAccum.set(k, rec = { x: line[i][0], z: line[i][1], arms: 0, halfW });
            rec.arms += deg;
            if (halfW > rec.halfW) rec.halfW = halfW;
        }
    }

    // 4. Quadratic Bézier corner fillets (exact classic parameters from core/track-smooth.js)
    const MIN_TURN_DEG = 4;
    const MAX_TURN_DEG = 55;
    const MAX_FILLET_M = 8.0;
    const ADJ_LEN_FRACTION = 0.48;
    const MIN_ADJ_LEN_M = 2.0;
    const CURVE_SAMPLE_SPACING_M = 0.75;

    const smoothedTracks = [];
    for (const e of stitched) {
        const pts = e.line;
        const isStruct = (idx) => idx <= 0 || idx >= pts.length - 1 || (nodeUseCount.get(tramNodeKey(pts[idx])) || 0) > 1;
        const out = [pts[0]];
        for (let i = 1; i < pts.length - 1; i += 1) {
            const b = pts[i];
            if (isStruct(i) || isStruct(i - 1) || isStruct(i + 1)) {
                out.push(b);
                continue;
            }
            const a = pts[i - 1];
            const c = pts[i + 1];
            const inx = b[0] - a[0];
            const inz = b[1] - a[1];
            const outx = c[0] - b[0];
            const outz = c[1] - b[1];
            const lin = Math.hypot(inx, inz);
            const lout = Math.hypot(outx, outz);
            if (lin < MIN_ADJ_LEN_M || lout < MIN_ADJ_LEN_M) {
                out.push(b);
                continue;
            }
            const dot = Math.max(-1, Math.min(1, (inx * outx + inz * outz) / (lin * lout)));
            const turnDeg = Math.acos(dot) * (180 / Math.PI);
            if (turnDeg < MIN_TURN_DEG || turnDeg > MAX_TURN_DEG) {
                out.push(b);
                continue;
            }
            const d = Math.min(MAX_FILLET_M, lin * ADJ_LEN_FRACTION, lout * ADJ_LEN_FRACTION);
            const px = b[0] - (inx / lin) * d;
            const pz = b[1] - (inz / lin) * d;
            const qx = b[0] + (outx / lout) * d;
            const qz = b[1] + (outz / lout) * d;
            const samples = Math.max(4, Math.ceil((d * 2) / CURVE_SAMPLE_SPACING_M));
            for (let s = 0; s <= samples; s += 1) {
                const t = s / samples;
                const omt = 1 - t;
                const fx = omt * omt * px + 2 * omt * t * b[0] + t * t * qx;
                const fz = omt * omt * pz + 2 * omt * t * b[1] + t * t * qz;
                const prev = out[out.length - 1];
                if (Math.hypot(fx - prev[0], fz - prev[1]) >= 0.05) {
                    out.push([fx, fz]);
                }
            }
        }
        const last = pts[pts.length - 1];
        const prev = out[out.length - 1];
        if (Math.hypot(last[0] - prev[0], last[1] - prev[1]) >= 0.05) out.push(last);

        // Subdivide remaining long chords to 1.8 m so trackbed conforms tightly to the 2.2 m terrain grid
        const dense = subdividePolyline(out, 1.8);
        const joins = computePolylineMiterJoins(dense);
        smoothedTracks.push({ line: dense, joins, gaugeM: e.gaugeM });
    }

    // 5. Align shared miter joins at any remaining degree-2 shared endpoints across tracks
    const endpointMap = new Map();
    for (let ti = 0; ti < smoothedTracks.length; ti += 1) {
        const tr = smoothedTracks[ti];
        const n = tr.line.length;
        if (n < 2) continue;
        const addEnd = (idx, isStart) => {
            const k = tramNodeKey(tr.line[idx]);
            let list = endpointMap.get(k);
            if (!list) endpointMap.set(k, list = []);
            list.push({ ti, idx, isStart });
        };
        addEnd(0, true);
        addEnd(n - 1, false);
    }
    for (const list of endpointMap.values()) {
        if (list.length !== 2) continue;
        const a = list[0];
        const b = list[1];
        const ja = smoothedTracks[a.ti].joins[a.idx];
        const jb = smoothedTracks[b.ti].joins[b.idx];
        // Flip jb if tracks run in opposite directions at the shared node
        const dot = ja[0] * jb[0] + ja[1] * jb[1];
        if (Math.abs(dot) < 0.35) continue;
        const sgn = dot < 0 ? -1 : 1;
        const shared = makeMiterJoin(ja[0], ja[1], jb[0] * sgn, jb[1] * sgn);
        smoothedTracks[a.ti].joins[a.idx] = shared;
        smoothedTracks[b.ti].joins[b.idx] = [shared[0] * sgn, shared[1] * sgn];
    }

    const junctions = [];
    for (const rec of junctionAccum.values()) {
        if (rec.arms >= 3) junctions.push(rec);
    }
    return { tracks: smoothedTracks, junctions };
}

function pushUpwardQuadUv(collector, a, b, c, d) {
    const v0 = collector.pushVertexUv(a[0], a[1], a[2], 0, 1, 0, a[3], a[4]);
    const v1 = collector.pushVertexUv(b[0], b[1], b[2], 0, 1, 0, b[3], b[4]);
    const v2 = collector.pushVertexUv(c[0], c[1], c[2], 0, 1, 0, c[3], c[4]);
    const v3 = collector.pushVertexUv(d[0], d[1], d[2], 0, 1, 0, d[3], d[4]);
    const crossY = (b[2] - a[2]) * (c[0] - a[0]) - (b[0] - a[0]) * (c[2] - a[2]);
    if (crossY >= 0) {
        collector.pushTri(v0, v1, v2);
        collector.pushTri(v0, v2, v3);
    } else {
        collector.pushTri(v0, v2, v1);
        collector.pushTri(v0, v3, v2);
    }
}

function addTramBedPavers(collector, line, joins, gaugeM, heightAt, terrainAt, frame) {
    if (!line || line.length < 2) return;
    const halfW = gaugeM * 0.5 + 0.55; // 1.05 m half-width (2.1 m total for 1.00 m gauge)
    // 2.5 cm lift clears 1 cm S3T1 Y-quantization cleanly above recessed asphalt with zero poke-through
    const liftM = 0.025;
    const sampleBedY = (cx, cz, yCenter, px, pz) => {
        const yEdge = heightAt(px, pz);
        if (Math.abs(yEdge - yCenter) <= 0.06) return yEdge + liftM;
        return yCenter + (terrainAt(px, pz) - terrainAt(cx, cz)) + liftM;
    };

    // Precompute mitered left / center / right 3D stations along the smoothed curve
    const n = line.length;
    const stations = new Array(n);
    let uAccum = 0;
    for (let i = 0; i < n; i += 1) {
        const [cx, cz] = line[i];
        if (i > 0) {
            uAccum += Math.hypot(cx - line[i - 1][0], cz - line[i - 1][1]);
        }
        const [jx, jz] = joins[i];
        const lx = cx - jx * halfW;
        const lz = cz - jz * halfW;
        const rx = cx + jx * halfW;
        const rz = cz + jz * halfW;
        const yC = heightAt(cx, cz);
        stations[i] = {
            cx, cz,
            yC: yC + liftM,
            lx, lz, yL: sampleBedY(cx, cz, yC, lx, lz),
            rx, rz, yR: sampleBedY(cx, cz, yC, rx, rz),
            u: uAccum,
        };
    }

    // Emit continuous 2-strip mitered ribbon (left [-halfW..0] and right [0..+halfW]):
    // shares exact mitered edges across every curve vertex (zero V-openings) and follows road crowns.
    for (let i = 0; i < n - 1; i += 1) {
        const s0 = stations[i];
        const s1 = stations[i + 1];
        const segLen = s1.u - s0.u;
        if (segLen < 0.02) continue;
        if (!insideTile((s0.cx + s1.cx) * 0.5, (s0.cz + s1.cz) * 0.5, frame, 1.5)) continue;
        // Wrap at 128 m = 80 * 1.6 m (exact integer multiple of both 1.6 m paver tile & 1.0 m curb)
        const u0 = s0.u % 128;
        const u1 = u0 + segLen;
        pushUpwardQuadUv(
            collector,
            [s0.lx, s0.yL, s0.lz, u0, -halfW],
            [s0.cx, s0.yC, s0.cz, u0, 0],
            [s1.cx, s1.yC, s1.cz, u1, 0],
            [s1.lx, s1.yL, s1.lz, u1, -halfW],
        );
        pushUpwardQuadUv(
            collector,
            [s0.cx, s0.yC, s0.cz, u0, 0],
            [s0.rx, s0.yR, s0.rz, u0, halfW],
            [s1.rx, s1.yR, s1.rz, u1, halfW],
            [s1.cx, s1.yC, s1.cz, u1, 0],
        );
    }
}

function addTramJunctionPatches(collector, junctions, heightAt, frame) {
    if (!junctions || junctions.length === 0) return;
    const liftM = 0.024;
    const segs = 16;
    for (const j of junctions) {
        if (!insideTile(j.x, j.z, frame, 1.5)) continue;
        const r = j.halfW;
        const yC = heightAt(j.x, j.z) + liftM;
        const cIdx = collector.pushVertexUv(j.x, yC, j.z, 0, 1, 0, 0, 0);
        const ring = [];
        for (let s = 0; s < segs; s += 1) {
            const ang = (s / segs) * Math.PI * 2;
            const dx = Math.cos(ang) * r;
            const dz = Math.sin(ang) * r;
            const px = j.x + dx;
            const pz = j.z + dz;
            // Clamp v inside [-0.78, 0.78] so junction throat patches keep pure 10 cm cobbles without a curb ring
            ring.push(collector.pushVertexUv(px, yC, pz, 0, 1, 0, dx, dz * 0.72));
        }
        for (let s = 0; s < segs; s += 1) {
            const a = ring[s];
            const b = ring[(s + 1) % segs];
            collector.pushTri(cIdx, b, a);
        }
    }
}

function addSteelRails(collector, line, gaugeM, heightAt, frame, railLiftM = 0.028, railHeightM = 0.032, joins = null) {
    if (!line || line.length < 2) return;
    const dense = joins ? line : subdividePolyline(line, 2.5);
    const miter = joins || computePolylineMiterJoins(dense);
    const halfGauge = gaugeM * 0.5;
    const railHalfW = 0.036;
    for (let i = 0; i < dense.length - 1; i += 1) {
        const a = dense[i];
        const b = dense[i + 1];
        if (!insideTile((a[0] + b[0]) * 0.5, (a[1] + b[1]) * 0.5, frame, 0.8)) continue;
        const [jaX, jaZ] = miter[i];
        const [jbX, jbZ] = miter[i + 1];
        for (const side of [-1, 1]) {
            const innerOff = side * halfGauge - railHalfW;
            const outerOff = side * halfGauge + railHalfW;
            const ax0 = a[0] + jaX * innerOff;
            const az0 = a[1] + jaZ * innerOff;
            const ax1 = a[0] + jaX * outerOff;
            const az1 = a[1] + jaZ * outerOff;
            const bx0 = b[0] + jbX * innerOff;
            const bz0 = b[1] + jbZ * innerOff;
            const bx1 = b[0] + jbX * outerOff;
            const bz1 = b[1] + jbZ * outerOff;
            const yA = heightAt(a[0] + jaX * side * halfGauge, a[1] + jaZ * side * halfGauge) + railLiftM;
            const yB = heightAt(b[0] + jbX * side * halfGauge, b[1] + jbZ * side * halfGauge) + railLiftM;
            const yATop = yA + railHeightM;
            const yBTop = yB + railHeightM;
            // Top head face (ensure upward normal)
            const crossY = (az1 - az0) * (bx1 - ax0) - (ax1 - ax0) * (bz1 - az0);
            if (crossY >= 0) {
                collector.pushFlatTri(ax0, yATop, az0, ax1, yATop, az1, bx1, yBTop, bz1);
                collector.pushFlatTri(ax0, yATop, az0, bx1, yBTop, bz1, bx0, yBTop, bz0);
            } else {
                collector.pushFlatTri(ax0, yATop, az0, bx1, yBTop, bz1, ax1, yATop, az1);
                collector.pushFlatTri(ax0, yATop, az0, bx0, yBTop, bz0, bx1, yBTop, bz1);
            }
            if (railHeightM > 0.005) {
                collector.pushFlatTri(ax0, yA, az0, bx0, yB, bz0, bx0, yBTop, bz0);
                collector.pushFlatTri(ax0, yA, az0, bx0, yBTop, bz0, ax0, yATop, az0);
                collector.pushFlatTri(ax1, yA, az1, ax1, yATop, az1, bx1, yBTop, bz1);
                collector.pushFlatTri(ax1, yA, az1, bx1, yBTop, bz1, bx1, yB, bz1);
            }
        }
    }
}

function placeStreetLampsForRoad(line, halfW, heightAt, frame, lampGrid, outLamps, maxLamps) {
    const spacingM = 28;
    const minDistM = 14;
    const cellM = 14;
    const offsetM = halfW + 0.45;
    let accum = spacingM * 0.5;
    let side = 1;
    for (let i = 0; i < line.length - 1 && outLamps.length < maxLamps * 4; i += 1) {
        const a = line[i];
        const b = line[i + 1];
        const dx = b[0] - a[0];
        const dz = b[1] - a[1];
        const segLen = Math.hypot(dx, dz);
        if (segLen < 0.5) continue;
        const ux = dx / segLen;
        const uz = dz / segLen;
        let pos = 0;
        while (pos < segLen && outLamps.length < maxLamps * 4) {
            const rem = spacingM - accum;
            if (pos + rem > segLen) {
                accum += segLen - pos;
                break;
            }
            pos += rem;
            accum = 0;
            side = -side;
            const rx = -uz * side;
            const rz = ux * side;
            const lx = a[0] + ux * pos + rx * offsetM;
            const lz = a[1] + uz * pos + rz * offsetM;
            if (lx < 1 || lx >= frame.spanX - 1 || lz < 1 || lz >= frame.spanZ - 1) continue;
            const cx = Math.floor(lx / cellM);
            const cz = Math.floor(lz / cellM);
            let tooClose = false;
            for (let gx = cx - 1; gx <= cx + 1 && !tooClose; gx += 1) {
                for (let gz = cz - 1; gz <= cz + 1 && !tooClose; gz += 1) {
                    const bucket = lampGrid.get(`${gx}:${gz}`);
                    if (!bucket) continue;
                    for (let k = 0; k < bucket.length; k += 2) {
                        if (Math.hypot(bucket[k] - lx, bucket[k + 1] - lz) < minDistM) {
                            tooClose = true;
                            break;
                        }
                    }
                }
            }
            if (tooClose) continue;
            const key = `${cx}:${cz}`;
            let bucket = lampGrid.get(key);
            if (!bucket) lampGrid.set(key, bucket = []);
            bucket.push(lx, lz);
            // Yaw rotates local +X arm to point inward toward the road centreline (-rx, -rz).
            const yaw = Math.atan2(rz, -rx);
            const ly = heightAt(lx, lz) + SURFACE_LIFT_M.sidewalk;
            outLamps.push(lx, ly, lz, yaw);
        }
    }
}

function addTramCatenaryWires(collector, line, heightAt, frame) {
    const contactH = 5.45;
    const messengerH = 6.15;
    const maxStep = 14.0;
    const contactHalfW = 0.028;
    const messengerHalfW = 0.02;
    let dropperAccum = 6.0;
    for (let i = 0; i < line.length - 1; i += 1) {
        const a = line[i];
        const b = line[i + 1];
        const dx = b[0] - a[0];
        const dz = b[1] - a[1];
        const segLen = Math.hypot(dx, dz);
        if (segLen < 0.2) continue;
        const steps = Math.max(1, Math.ceil(segLen / maxStep));
        for (let s = 0; s < steps; s += 1) {
            const t0 = s / steps;
            const t1 = (s + 1) / steps;
            const x0 = a[0] + dx * t0;
            const z0 = a[1] + dz * t0;
            const x1 = a[0] + dx * t1;
            const z1 = a[1] + dz * t1;
            if (!insideTile((x0 + x1) * 0.5, (z0 + z1) * 0.5, frame, 2.0)) continue;
            emitRibbonQuad(collector, x0, z0, x1, z1, contactHalfW, heightAt, contactH, 0.035);
            emitRibbonQuad(collector, x0, z0, x1, z1, messengerHalfW, heightAt, messengerH, 0.025);
        }
        // Subtle vertical dropper struts connecting messenger to contact wire every ~14 m
        let pos = 0;
        while (pos < segLen) {
            const need = 14.0 - dropperAccum;
            if (pos + need > segLen) {
                dropperAccum += segLen - pos;
                break;
            }
            pos += need;
            dropperAccum = 0;
            const px = a[0] + (dx / segLen) * pos;
            const pz = a[1] + (dz / segLen) * pos;
            if (!insideTile(px, pz, frame, 0.5)) continue;
            const gy = heightAt(px, pz);
            const hw = 0.018;
            collector.pushFlatTri(px - hw, gy + contactH, pz, px + hw, gy + contactH, pz, px + hw, gy + messengerH, pz);
            collector.pushFlatTri(px - hw, gy + contactH, pz, px + hw, gy + messengerH, pz, px - hw, gy + messengerH, pz);
        }
    }
}

function placeCatenaryMastsForTrack(line, heightAt, frame, mastGrid, outProps, maxMasts, indexedAsphalt = null) {
    const spacingM = 34;
    const minDistM = 20;
    const cellM = 20;
    const offsetM = 2.45;
    let accum = spacingM * 0.5;
    let placed = 0;
    for (let i = 0; i < line.length - 1 && placed < maxMasts; i += 1) {
        const a = line[i];
        const b = line[i + 1];
        const dx = b[0] - a[0];
        const dz = b[1] - a[1];
        const segLen = Math.hypot(dx, dz);
        if (segLen < 0.5) continue;
        const ux = dx / segLen;
        const uz = dz / segLen;
        const rx = -uz;
        const rz = ux;
        let pos = 0;
        while (pos < segLen && placed < maxMasts) {
            const rem = spacingM - accum;
            if (pos + rem > segLen) {
                accum += segLen - pos;
                break;
            }
            pos += rem;
            accum = 0;
            let mx = a[0] + ux * pos + rx * offsetM;
            let mz = a[1] + uz * pos + rz * offsetM;
            if (indexedAsphalt?.length && pointInIndexedPolygons(mx, mz, indexedAsphalt)) {
                // Push mast onto the nearest sidewalk edge outside asphalt so poles never stand in lanes
                let found = false;
                for (let d = offsetM + 0.8; d <= 9.5; d += 0.8) {
                    const tx = a[0] + ux * pos + rx * d;
                    const tz = a[1] + uz * pos + rz * d;
                    if (!pointInIndexedPolygons(tx, tz, indexedAsphalt)) {
                        mx = tx + rx * 0.35;
                        mz = tz + rz * 0.35;
                        found = true;
                        break;
                    }
                }
                if (!found) continue;
            }
            if (mx < 1.5 || mx >= frame.spanX - 1.5 || mz < 1.5 || mz >= frame.spanZ - 1.5) continue;
            const cx = Math.floor(mx / cellM);
            const cz = Math.floor(mz / cellM);
            let tooClose = false;
            for (let gx = cx - 1; gx <= cx + 1 && !tooClose; gx += 1) {
                for (let gz = cz - 1; gz <= cz + 1 && !tooClose; gz += 1) {
                    const bucket = mastGrid.get(`${gx}:${gz}`);
                    if (!bucket) continue;
                    for (let k = 0; k < bucket.length; k += 2) {
                        if (Math.hypot(bucket[k] - mx, bucket[k + 1] - mz) < minDistM) {
                            tooClose = true;
                            break;
                        }
                    }
                }
            }
            if (tooClose) continue;
            const key = `${cx}:${cz}`;
            let bucket = mastGrid.get(key);
            if (!bucket) mastGrid.set(key, bucket = []);
            bucket.push(mx, mz);
            // Cantilever arm along local +X reaches back over the track (-rx, -rz).
            const yaw = Math.atan2(rz, -rx);
            const my = heightAt(mx, mz) + SURFACE_LIFT_M.sidewalk;
            outProps.push(PROP_KINDS.CATENARY_MAST, mx, my, mz, yaw, 1);
            placed += 1;
        }
    }
}

function addHedgePolyline(collector, rawCoords, heightAt, frame) {
    if (!Array.isArray(rawCoords) || rawCoords.length < 2) return;
    const pts = [];
    for (const pt of rawCoords) {
        if (!Array.isArray(pt) || pt.length < 2) continue;
        const p = geoToTileLocal(pt[0], pt[1], frame);
        pts.push([p.x, p.z]);
    }
    const halfW = 0.36;
    const hedgeH = 1.05;
    for (let i = 0; i < pts.length - 1; i += 1) {
        const a = pts[i];
        const b = pts[i + 1];
        const segLen = Math.hypot(b[0] - a[0], b[1] - a[1]);
        if (segLen < 0.25) continue;
        const steps = Math.max(1, Math.ceil(segLen / 10));
        for (let s = 0; s < steps; s += 1) {
            const t0 = s / steps;
            const t1 = (s + 1) / steps;
            const x0 = a[0] + (b[0] - a[0]) * t0;
            const z0 = a[1] + (b[1] - a[1]) * t0;
            const x1 = a[0] + (b[0] - a[0]) * t1;
            const z1 = a[1] + (b[1] - a[1]) * t1;
            if (!insideTile((x0 + x1) * 0.5, (z0 + z1) * 0.5, frame, 1.0)) continue;
            emitRibbonQuad(collector, x0, z0, x1, z1, halfW, heightAt, SURFACE_LIFT_M.greenery, hedgeH);
        }
    }
}

function addFootpathSegment(collector, seg, heightAt, frame) {
    if (!Array.isArray(seg) || seg.length < 4) return;
    const p0 = geoToTileLocal(seg[0], seg[1], frame);
    const p1 = geoToTileLocal(seg[2], seg[3], frame);
    const widthM = finite(seg[4]) ? Math.max(0.8, Math.min(4.0, seg[4])) : 1.4;
    const segLen = Math.hypot(p1.x - p0.x, p1.z - p0.z);
    if (segLen < 0.25) return;
    const steps = Math.max(1, Math.ceil(segLen / 10));
    for (let s = 0; s < steps; s += 1) {
        const t0 = s / steps;
        const t1 = (s + 1) / steps;
        const x0 = p0.x + (p1.x - p0.x) * t0;
        const z0 = p0.z + (p1.z - p0.z) * t0;
        const x1 = p0.x + (p1.x - p0.x) * t1;
        const z1 = p0.z + (p1.z - p0.z) * t1;
        if (!insideTile((x0 + x1) * 0.5, (z0 + z1) * 0.5, frame, 1.5)) continue;
        emitRibbonQuad(collector, x0, z0, x1, z1, widthM * 0.5, heightAt, SURFACE_LIFT_M.footpath, 0);
    }
}

function nearestPointOnLines(x, z, lines, maxDistM = 18) {
    let bestDistSq = maxDistM * maxDistM;
    let best = null;
    for (const line of lines) {
        for (let i = 0; i < line.length - 1; i += 1) {
            const a = line[i];
            const b = line[i + 1];
            const dx = b[0] - a[0];
            const dz = b[1] - a[1];
            const lenSq = dx * dx + dz * dz;
            if (lenSq < 0.04) continue;
            const t = Math.max(0, Math.min(1, ((x - a[0]) * dx + (z - a[1]) * dz) / lenSq));
            const px = a[0] + dx * t;
            const pz = a[1] + dz * t;
            const dSq = (x - px) * (x - px) + (z - pz) * (z - pz);
            if (dSq < bestDistSq) {
                const len = Math.sqrt(lenSq);
                bestDistSq = dSq;
                best = { px, pz, tx: dx / len, tz: dz / len, dist: Math.sqrt(dSq) };
            }
        }
    }
    return best;
}

function addTransitStop(platformCollector, tactileCollector, stop, tramLines, roadLines, heightAt, frame, outProps) {
    if (!stop || !finite(stop.lon) || !finite(stop.lat)) return;
    const p = geoToTileLocal(stop.lon, stop.lat, frame);
    if (p.x < 1 || p.x >= frame.spanX - 1 || p.z < 1 || p.z >= frame.spanZ - 1) return;
    const isTram = stop.mode === 'tram' || stop.routeType === 0;
    const hit = (isTram ? nearestPointOnLines(p.x, p.z, tramLines, 20) : null)
        || nearestPointOnLines(p.x, p.z, roadLines, 18)
        || nearestPointOnLines(p.x, p.z, tramLines, 20);
    let tx = 1, tz = 0;
    let cx = p.x, cz = p.z;
    let lx = 0, lz = 1;
    if (hit) {
        tx = hit.tx;
        tz = hit.tz;
        if (hit.dist > 0.3) {
            lx = (p.x - hit.px) / hit.dist;
            lz = (p.z - hit.pz) / hit.dist;
        } else {
            lx = -tz;
            lz = tx;
        }
        // Ensure lateral vector is strictly orthogonal to tangent
        const dot = lx * tx + lz * tz;
        lx -= tx * dot;
        lz -= tz * dot;
        const lLen = Math.hypot(lx, lz);
        if (lLen > 0.01) { lx /= lLen; lz /= lLen; } else { lx = -tz; lz = tx; }
        const clearance = isTram ? 2.25 : 4.2;
        cx = hit.px + lx * clearance;
        cz = hit.pz + lz * clearance;
    }
    const platHalfLen = isTram ? 8.5 : 5.5;
    const platHalfW = isTram ? 1.15 : 1.0;
    const platH = isTram ? 0.22 : 0.18;
    const ax = cx - tx * platHalfLen;
    const az = cz - tz * platHalfLen;
    const bx = cx + tx * platHalfLen;
    const bz = cz + tz * platHalfLen;
    emitRibbonQuad(platformCollector, ax, az, bx, bz, platHalfW, heightAt, SURFACE_LIFT_M.platform, platH);
    // Yellow tactile safety strip along the boarding edge facing the track/road (-lx, -lz).
    const edgeOff = platHalfW - 0.24;
    emitRibbonQuad(
        tactileCollector,
        ax - lx * edgeOff, az - lz * edgeOff,
        bx - lx * edgeOff, bz - lz * edgeOff,
        0.16, heightAt, SURFACE_LIFT_M.platform + platH + 0.012, 0,
    );
    // Place waiting shelter toward the back of the platform facing the track/road (-lx, -lz).
    const sx = cx + lx * 0.35;
    const sz = cz + lz * 0.35;
    const sy = heightAt(sx, sz) + SURFACE_LIFT_M.platform + platH;
    const yaw = Math.atan2(lz, -lx);
    outProps.push(PROP_KINDS.SHELTER, sx, sy, sz, yaw, 1);
}

function compassDegToYaw(deg) {
    const rad = (Number(deg) || 0) * Math.PI / 180;
    // Compass bearing: 0° = north (0, -1), 90° = east (+1, 0) → local +X yaw = atan2(-fz, fx)
    return Math.atan2(Math.cos(rad), Math.sin(rad));
}

// Compiles one complete S3T1 binary tile from provider data.
function emitOrientedConcreteBox(collector, cx, baseY, cz, ux, uz, rx, rz, halfLenU, halfW, heightM) {
    const topY = baseY + heightM;
    const pt = (su, sr, y) => [
        cx + ux * su + rx * sr,
        y,
        cz + uz * su + rz * sr,
    ];
    const bFL = pt(-halfLenU, -halfW, baseY);
    const bFR = pt(-halfLenU, +halfW, baseY);
    const bBR = pt(+halfLenU, +halfW, baseY);
    const bBL = pt(+halfLenU, -halfW, baseY);
    const tFL = pt(-halfLenU, -halfW, topY);
    const tFR = pt(-halfLenU, +halfW, topY);
    const tBR = pt(+halfLenU, +halfW, topY);
    const tBL = pt(+halfLenU, -halfW, topY);
    const quad = (a, b, c, d) => {
        collector.pushFlatTri(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]);
        collector.pushFlatTri(a[0], a[1], a[2], c[0], c[1], c[2], d[0], d[1], d[2]);
    };
    // Outward right-handed quads (in XZ where r = (-uz, ux), r x u = +Y)
    quad(tFL, tFR, tBR, tBL); // top (+Y)
    quad(bFL, bFR, tFR, tFL); // front (-u)
    quad(bBR, bBL, tBL, tBR); // back (+u)
    quad(bBL, bFL, tFL, tBL); // left (-r)
    quad(bFR, bBR, tBR, tFR); // right (+r)
}

function resolveTunnelPortals(tunnelEntries, surfaceEndpoints, sampleLocal, frame, localCustomModels = []) {
    if (!tunnelEntries.length || !surfaceEndpoints.length) return [];
    const candidates = [];
    for (const tun of tunnelEntries) {
        const line = tun.line;
        if (line.length < 2) continue;
        const ends = [
            { pt: line[0], next: line[1] },
            { pt: line[line.length - 1], next: line[line.length - 2] },
        ];
        for (const end of ends) {
            const [px, pz] = end.pt;
            if (!insideTile(px, pz, frame, 0)) continue;
            let matchedSurface = false;
            for (const sp of surfaceEndpoints) {
                if (sp.category !== tun.category) continue;
                if (Math.hypot(sp.x - px, sp.z - pz) <= 9.0) {
                    matchedSurface = true;
                    break;
                }
            }
            if (!matchedSurface) continue;
            const dx = end.next[0] - px;
            const dz = end.next[1] - pz;
            const len = Math.hypot(dx, dz);
            if (len < 0.2) continue;
            candidates.push({
                x: px,
                z: pz,
                ux: dx / len, // points INTO the tunnel
                uz: dz / len,
                halfW: tun.halfW,
                category: tun.category,
            });
        }
    }
    if (!candidates.length) return [];

    // Merge parallel multi-track or dual-bore portals within 11 m pointing the same way.
    const mergedList = [];
    for (const c of candidates) {
        let merged = false;
        for (const p of mergedList) {
            if (p.category !== c.category) continue;
            const dist = Math.hypot(p.x - c.x, p.z - c.z);
            const dot = p.ux * c.ux + p.uz * c.uz;
            if (dist <= 11.0 && dot >= 0.7) {
                p.sumX += c.x;
                p.sumZ += c.z;
                p.count += 1;
                p.x = p.sumX / p.count;
                p.z = p.sumZ / p.count;
                p.halfW = Math.min(8.5, Math.max(p.halfW, c.halfW + dist * 0.5));
                merged = true;
                break;
            }
        }
        if (!merged) {
            mergedList.push({ ...c, sumX: c.x, sumZ: c.z, count: 1 });
        }
    }

    const portals = [];
    for (const p of mergedList) {
        let coveredByCustomModel = false;
        for (const cm of localCustomModels) {
            if (Math.hypot(cm.x - p.x, cm.z - p.z) <= Math.max(10, Math.min(22, cm.radiusM * 0.7))) {
                coveredByCustomModel = true;
                break;
            }
        }
        if (coveredByCustomModel) continue;

        const ux = p.ux;
        const uz = p.uz;
        const rx = -uz;
        const rz = ux;
        const approachY = Math.min(
            sampleLocal(p.x, p.z),
            sampleLocal(p.x - ux * 5.0, p.z - uz * 5.0),
        );
        const hillY = Math.max(
            sampleLocal(p.x, p.z),
            sampleLocal(p.x + ux * 3.5, p.z + uz * 3.5),
            sampleLocal(p.x + ux * 7.0, p.z + uz * 7.0),
            sampleLocal(p.x + ux * 11.0, p.z + uz * 11.0),
        );
        const clearHalfW = Math.max(2.7, Math.min(8.5, p.halfW + 0.6));
        const clearH = p.category === 'rail' ? 5.4 : 4.8;
        portals.push({
            ...p,
            rx,
            rz,
            floorY: approachY,
            hillY,
            clearHalfW,
            clearH,
        });
    }
    return portals;
}

function resampleTunnelLine(line, maxStepM = 8.0) {
    if (!line || line.length < 2) return line || [];
    const out = [line[0]];
    for (let i = 1; i < line.length; i += 1) {
        const a = line[i - 1];
        const b = line[i];
        const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
        if (len < 0.05) continue;
        const steps = Math.max(1, Math.ceil(len / maxStepM));
        for (let s = 1; s <= steps; s += 1) {
            const t = s / steps;
            out.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
        }
    }
    return out;
}

function addTunnelPortalsAndBores({
    structCollector,
    liningCollector,
    floorCollector,
    railCollector,
    lightCollector,
    portals,
    tunnelEntries,
    sampleLocal,
    frame,
    outWalls = null,
}) {
    let builtCount = 0;

    // 1. Concrete portal headwalls, deep hillside collars, cornice coping, and flared wing walls.
    //    No blocking wall across the mouth — the carved hillside opens straight into the hollow bore!
    for (const p of portals) {
        const { ux, uz, rx, rz, floorY, hillY, clearHalfW, clearH } = p;
        const pierW = 1.75;
        const headDepth = 4.6; // extends from u = -1.0 to +3.6 to overlap carved terrain cleanly
        const headCenterU = 1.3;
        const lintelH = Math.max(2.6, (hillY + 1.2) - (floorY + clearH));
        const baseY = floorY - 1.6;
        const totalPierH = clearH + lintelH + 1.6;

        for (const side of [-1, 1]) {
            const offsetR = side * (clearHalfW + pierW * 0.5);
            emitOrientedConcreteBox(
                structCollector,
                p.x + ux * headCenterU + rx * offsetR,
                baseY,
                p.z + uz * headCenterU + rz * offsetR,
                ux, uz, rx, rz,
                headDepth * 0.5,
                pierW * 0.5,
                totalPierH,
            );
        }
        const totalHalfW = clearHalfW + pierW;
        emitOrientedConcreteBox(
            structCollector,
            p.x + ux * headCenterU,
            floorY + clearH,
            p.z + uz * headCenterU,
            ux, uz, rx, rz,
            headDepth * 0.5,
            totalHalfW,
            lintelH,
        );
        emitOrientedConcreteBox(
            structCollector,
            p.x - ux * 0.15,
            floorY + clearH + lintelH,
            p.z - uz * 0.15,
            ux, uz, rx, rz,
            1.25,
            totalHalfW + 0.32,
            0.42,
        );

        // Two flared concrete wing retaining walls framing the open-air cut approach (3 tapered steps)
        const wingLen = 11.0;
        const wingAng = 0.32;
        for (const side of [-1, 1]) {
            const cosA = Math.cos(wingAng);
            const sinA = Math.sin(wingAng) * side;
            const wux = -ux * cosA + rx * sinA;
            const wuz = -uz * cosA + rz * sinA;
            const wrx = -wuz;
            const wrz = wux;
            const startX = p.x - ux * 1.0 + rx * (side * (clearHalfW + pierW * 0.55));
            const startZ = p.z - uz * 1.0 + rz * (side * (clearHalfW + pierW * 0.55));
            const stepFrac = [0.78, 0.52, 0.30];
            for (let s = 0; s < 3; s += 1) {
                const segLen = wingLen / 3;
                const dist = (s + 0.5) * segLen;
                const wx = startX + wux * dist;
                const wz = startZ + wuz * dist;
                const wH = (clearH + lintelH * 0.45) * stepFrac[s] + 1.4;
                emitOrientedConcreteBox(
                    structCollector,
                    wx,
                    baseY,
                    wz,
                    wux, wuz, wrx, wrz,
                    segLen * 0.52,
                    0.55,
                    wH,
                );
            }
        }
        builtCount += 1;
    }

    // 2. Continuous hollow arched 3D tunnel bores, drivable/walkable floors, twin steel rails,
    //    and spaced warm wall light strips along every underground rail/road tunnel polyline.
    const findPortalForPt = (pt, category) => {
        let best = null;
        let bestD = 14.0;
        for (const p of portals) {
            if (p.category !== category) continue;
            const d = Math.hypot(p.x - pt[0], p.z - pt[1]);
            if (d < bestD) { bestD = d; best = p; }
        }
        return best;
    };

    const emitInwardQuad = (col, a, b, c, d, cx, cy, cz) => {
        const e1x = b[0] - a[0]; const e1y = b[1] - a[1]; const e1z = b[2] - a[2];
        const e2x = c[0] - a[0]; const e2y = c[1] - a[1]; const e2z = c[2] - a[2];
        const nx = e1y * e2z - e1z * e2y;
        const ny = e1z * e2x - e1x * e2z;
        const nz = e1x * e2y - e1y * e2x;
        const mx = (a[0] + b[0] + c[0] + d[0]) * 0.25;
        const my = (a[1] + b[1] + c[1] + d[1]) * 0.25;
        const mz = (a[2] + b[2] + c[2] + d[2]) * 0.25;
        const dot = nx * (cx - mx) + ny * (cy - my) + nz * (cz - mz);
        if (dot >= 0) {
            col.pushFlatTri(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]);
            col.pushFlatTri(a[0], a[1], a[2], c[0], c[1], c[2], d[0], d[1], d[2]);
        } else {
            col.pushFlatTri(a[0], a[1], a[2], c[0], c[1], c[2], b[0], b[1], b[2]);
            col.pushFlatTri(a[0], a[1], a[2], d[0], d[1], d[2], c[0], c[1], c[2]);
        }
    };

    // First stitch end-to-end connected tunnel segments (e.g. a 178 m portal throat joining
    // a 1.7 km mainline bore) so floor elevation and vaulted lining stay 100% continuous!
    const lineLen = (line) => {
        let s = 0;
        for (let i = 1; i < line.length; i += 1) s += Math.hypot(line[i][0] - line[i - 1][0], line[i][1] - line[i - 1][1]);
        return s;
    };
    const stitchedTunnels = [];
    {
        const byCat = new Map();
        for (const tun of tunnelEntries) {
            if (!tun.line || tun.line.length < 2) continue;
            let list = byCat.get(tun.category);
            if (!list) byCat.set(tun.category, list = []);
            list.push({ ...tun, line: tun.line.slice() });
        }
        for (const [category, list] of byCat.entries()) {
            // Sort longest-first so mainline chains absorb continuations cleanly
            list.sort((a, b) => lineLen(b.line) - lineLen(a.line));
            const used = new Uint8Array(list.length);
            for (let i = 0; i < list.length; i += 1) {
                if (used[i]) continue;
                used[i] = 1;
                let chain = list[i].line.slice();
                let maxHalfW = list[i].halfW;
                let gaugeM = list[i].gaugeM || 0;
                let grew = true;
                while (grew) {
                    grew = false;
                    for (let j = 0; j < list.length; j += 1) {
                        if (used[j]) continue;
                        const c = list[j].line;
                        const head = chain[0];
                        const tail = chain[chain.length - 1];
                        const c0 = c[0];
                        const c1 = c[c.length - 1];
                        if (Math.hypot(tail[0] - c0[0], tail[1] - c0[1]) <= 1.2) {
                            chain = chain.concat(c.slice(1));
                        } else if (Math.hypot(tail[0] - c1[0], tail[1] - c1[1]) <= 1.2) {
                            chain = chain.concat(c.slice(0, -1).reverse());
                        } else if (Math.hypot(head[0] - c1[0], head[1] - c1[1]) <= 1.2) {
                            chain = c.slice(0, -1).concat(chain);
                        } else if (Math.hypot(head[0] - c0[0], head[1] - c0[1]) <= 1.2) {
                            chain = c.slice(1).reverse().concat(chain);
                        } else {
                            continue;
                        }
                        maxHalfW = Math.max(maxHalfW, list[j].halfW);
                        if (!gaugeM && list[j].gaugeM) gaugeM = list[j].gaugeM;
                        used[j] = 1;
                        grew = true;
                        break;
                    }
                }
                stitchedTunnels.push({ category, line: chain, halfW: maxHalfW, gaugeM, lenM: lineLen(chain) });
            }
        }
    }
    // Longest-first guarantees the full mainline tunnel is always group.primary (never a 28 m crossover stub!)
    stitchedTunnels.sort((a, b) => b.lenM - a.lenM);

    // Deduplicate parallel tracks sharing the same tunnel bore so a double-track tunnel gets
    // ONE clean wide arched vault, while every individual rail track still gets its own steel rails!
    const boreGroups = [];
    for (const tun of stitchedTunnels) {
        const rawLine = tun.line;
        const startPortal = findPortalForPt(rawLine[0], tun.category);
        const endPortal = findPortalForPt(rawLine[rawLine.length - 1], tun.category);
        let group = null;
        if (startPortal || endPortal) {
            group = boreGroups.find(g => (
                g.category === tun.category
                && ((startPortal && (g.startPortal === startPortal || g.endPortal === startPortal))
                    || (endPortal && (g.startPortal === endPortal || g.endPortal === endPortal)))
            ));
        }
        if (!group) {
            const mid = rawLine[Math.floor(rawLine.length / 2)];
            group = boreGroups.find(g => (
                g.category === tun.category
                && pointToPolylineDistM(mid[0], mid[1], g.primary.line) <= 11.0
            ));
        }
        if (group) {
            group.tracks.push(tun);
            group.maxHalfW = Math.max(group.maxHalfW, tun.halfW);
            if (!group.startPortal && startPortal) group.startPortal = startPortal;
            if (!group.endPortal && endPortal) group.endPortal = endPortal;
        } else {
            boreGroups.push({
                category: tun.category,
                primary: tun,
                tracks: [tun],
                startPortal,
                endPortal,
                maxHalfW: tun.halfW,
            });
        }
    }

    const ARCH_STEPS = 8;
    for (const grp of boreGroups) {
        const tun = grp.primary;
        const rawLine = tun.line;
        const startPortal = grp.startPortal;
        const endPortal = grp.endPortal;
        const pts = resampleTunnelLine(rawLine, 8.0);
        if (pts.length < 2) continue;

        // Extend 6.5 m out at portal ends so the walkable/drivable tunnel floor overlaps
        // the open-air approach seamlessly with zero handoff gap for walkers or trains.
        const PORTAL_SKIRT_M = 6.5;
        if (startPortal) {
            const dx = pts[1][0] - pts[0][0];
            const dz = pts[1][1] - pts[0][1];
            const l = Math.hypot(dx, dz) || 1;
            pts.unshift([pts[0][0] - (dx / l) * PORTAL_SKIRT_M, pts[0][1] - (dz / l) * PORTAL_SKIRT_M]);
        }
        if (endPortal) {
            const n = pts.length;
            const dx = pts[n - 1][0] - pts[n - 2][0];
            const dz = pts[n - 1][1] - pts[n - 2][1];
            const l = Math.hypot(dx, dz) || 1;
            pts.push([pts[n - 1][0] + (dx / l) * PORTAL_SKIRT_M, pts[n - 1][1] + (dz / l) * PORTAL_SKIRT_M]);
        }

        // Size bore wide enough to cover all parallel tracks in this merged group, and
        // raise the rectangular-to-arch vault crown above clearH so the concrete lintel
        // cleanly masks the arch spandrels with zero sky leaking above the curve.
        const clearHalfW = Math.max(
            3.2,
            Math.min(9.5, Math.max(grp.maxHalfW + 0.8, (startPortal?.clearHalfW || 0) + 0.6, (endPortal?.clearHalfW || 0) + 0.6)),
        );
        const clearH = tun.category === 'rail' ? 5.4 : 4.8;
        const vaultSpringH = clearH * 0.68;
        const vaultArchRise = clearH * 0.32;

        const cumDist = new Float64Array(pts.length);
        for (let i = 1; i < pts.length; i += 1) {
            cumDist[i] = cumDist[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
        }
        const totalLen = Math.max(1e-3, cumDist[pts.length - 1]);

        // Smooth underground floor elevation profile anchored to portal approach heights:
        // keep a realistic flat/gentle rail grade instead of plunging under shallow portal cover!
        const floorYs = new Float64Array(pts.length);
        for (let i = 0; i < pts.length; i += 1) {
            const surfY = sampleLocal(pts[i][0], pts[i][1]);
            const frac = cumDist[i] / totalLen;
            if (startPortal && endPortal) {
                floorYs[i] = startPortal.floorY + (endPortal.floorY - startPortal.floorY) * frac;
            } else if (startPortal) {
                const distFromPortal = cumDist[i];
                const target = startPortal.floorY + Math.min(3.0, distFromPortal * 0.004);
                floorYs[i] = Math.min(target, Math.max(startPortal.floorY - 0.35, surfY - clearH - 0.35));
            } else if (endPortal) {
                const distFromPortal = totalLen - cumDist[i];
                const target = endPortal.floorY + Math.min(3.0, distFromPortal * 0.004);
                floorYs[i] = Math.min(target, Math.max(endPortal.floorY - 0.35, surfY - clearH - 0.35));
            } else {
                floorYs[i] = surfY - clearH - 1.5;
            }
        }
        // Smooth out any abrupt steps on interior buried segments (preserve exact portal heights)
        for (let pass = 0; pass < 3; pass += 1) {
            const copy = Float64Array.from(floorYs);
            for (let i = 1; i < pts.length - 1; i += 1) {
                if (startPortal && cumDist[i] < 16) continue;
                if (endPortal && (totalLen - cumDist[i]) < 16) continue;
                floorYs[i] = copy[i - 1] * 0.25 + copy[i] * 0.5 + copy[i + 1] * 0.25;
            }
        }

        // Compute the true lateral envelope across ALL parallel tracks in this merged bore group
        // so a double/triple-track tunnel cleanly wraps EVERY track with zero internal dividing wall
        // and meets the merged portal headwall flush on both left and right piers!
        const allTrackPts = [];
        for (const tr of grp.tracks) {
            if (tr === tun) continue;
            for (const p of tr.line) allTrackPts.push(p);
        }
        const halfWidths = new Float64Array(pts.length);
        const defaultHalfW = Math.max(3.2, grp.maxHalfW + 0.8);
        for (let i = 0; i < pts.length; i += 1) {
            const prev = pts[Math.max(0, i - 1)];
            const next = pts[Math.min(pts.length - 1, i + 1)];
            const tx = next[0] - prev[0];
            const tz = next[1] - prev[1];
            const tLen = Math.hypot(tx, tz) || 1;
            const ux = tx / tLen;
            const uz = tz / tLen;
            const rx = -uz;
            const rz = ux;
            let minR = -defaultHalfW;
            let maxR = defaultHalfW;
            for (const tp of allTrackPts) {
                const dx = tp[0] - pts[i][0];
                const dz = tp[1] - pts[i][1];
                const along = dx * ux + dz * uz;
                if (Math.abs(along) > 14.0) continue;
                const lat = dx * rx + dz * rz;
                if (Math.abs(lat) > 14.0) continue;
                if (lat - 2.9 < minR) minR = lat - 2.9;
                if (lat + 2.9 > maxR) maxR = lat + 2.9;
            }
            // Snap portal throat smoothly to exact portal headwall piers!
            if (startPortal && cumDist[i] < 28.0) {
                const w = 1.0 - cumDist[i] / 28.0;
                const pdx = startPortal.x - pts[i][0];
                const pdz = startPortal.z - pts[i][1];
                const pLat = pdx * rx + pdz * rz;
                minR = Math.min(minR, pLat - startPortal.clearHalfW * w);
                maxR = Math.max(maxR, pLat + startPortal.clearHalfW * w);
            }
            if (endPortal && (totalLen - cumDist[i]) < 28.0) {
                const w = 1.0 - (totalLen - cumDist[i]) / 28.0;
                const pdx = endPortal.x - pts[i][0];
                const pdz = endPortal.z - pts[i][1];
                const pLat = pdx * rx + pdz * rz;
                minR = Math.min(minR, pLat - endPortal.clearHalfW * w);
                maxR = Math.max(maxR, pLat + endPortal.clearHalfW * w);
            }
            const centerShift = 0.5 * (minR + maxR);
            pts[i] = [pts[i][0] + rx * centerShift, pts[i][1] + rz * centerShift];
            halfWidths[i] = Math.min(11.0, Math.max(defaultHalfW, 0.5 * (maxR - minR)));
        }
        // Smooth centerline & half-widths so portal-to-bore transitions are silky smooth
        for (let pass = 0; pass < 2; pass += 1) {
            const pCopy = pts.map(p => [p[0], p[1]]);
            const wCopy = Float64Array.from(halfWidths);
            for (let i = 1; i < pts.length - 1; i += 1) {
                pts[i][0] = pCopy[i - 1][0] * 0.25 + pCopy[i][0] * 0.5 + pCopy[i + 1][0] * 0.25;
                pts[i][1] = pCopy[i - 1][1] * 0.25 + pCopy[i][1] * 0.5 + pCopy[i + 1][1] * 0.25;
                halfWidths[i] = wCopy[i - 1] * 0.25 + wCopy[i] * 0.5 + wCopy[i + 1] * 0.25;
            }
        }

        // Precompute station right-vectors and arch rings using exact per-station halfWidths
        const rings = [];
        const rights = [];
        for (let i = 0; i < pts.length; i += 1) {
            const prev = pts[Math.max(0, i - 1)];
            const next = pts[Math.min(pts.length - 1, i + 1)];
            const tx = next[0] - prev[0];
            const tz = next[1] - prev[1];
            const tLen = Math.hypot(tx, tz) || 1;
            const rx = -tz / tLen;
            const rz = tx / tLen;
            rights.push([rx, rz]);
            const fy = floorYs[i];
            const hw = halfWidths[i];
            const ring = [];
            ring.push([pts[i][0] - rx * hw, fy, pts[i][1] - rz * hw]);
            for (let a = 0; a <= ARCH_STEPS; a += 1) {
                const ang = (a / ARCH_STEPS) * Math.PI;
                const rOff = -Math.cos(ang) * hw;
                const yOff = vaultSpringH + Math.sin(ang) * vaultArchRise;
                ring.push([pts[i][0] + rx * rOff, fy + yOff, pts[i][1] + rz * rOff]);
            }
            ring.push([pts[i][0] + rx * hw, fy, pts[i][1] + rz * hw]);
            rings.push(ring);
        }

        let nextLightDist = 10.0;
        const margin = 12;
        for (let i = 0; i < pts.length - 1; i += 1) {
            const mx = (pts[i][0] + pts[i + 1][0]) * 0.5;
            const mz = (pts[i][1] + pts[i + 1][1]) * 0.5;
            if (!insideTile(mx, mz, frame, margin)) continue;

            const r0 = rings[i];
            const r1 = rings[i + 1];
            const f0L = r0[0];
            const f0R = r0[r0.length - 1];
            const f1L = r1[0];
            const f1R = r1[r1.length - 1];
            const my = (floorYs[i] + floorYs[i + 1]) * 0.5;

            // Walkable / drivable tunnel floor slab (+Y upward normal)
            const flA = f0L; const flB = f1L; const flC = f1R; const flD = f0R;
            const fNy = (flB[2] - flA[2]) * (flC[0] - flA[0]) - (flB[0] - flA[0]) * (flC[2] - flA[2]);
            if (fNy >= 0) {
                floorCollector.pushFlatTri(flA[0], flA[1], flA[2], flB[0], flB[1], flB[2], flC[0], flC[1], flC[2]);
                floorCollector.pushFlatTri(flA[0], flA[1], flA[2], flC[0], flC[1], flC[2], flD[0], flD[1], flD[2]);
            } else {
                floorCollector.pushFlatTri(flA[0], flA[1], flA[2], flC[0], flC[1], flC[2], flB[0], flB[1], flB[2]);
                floorCollector.pushFlatTri(flA[0], flA[1], flA[2], flD[0], flD[1], flD[2], flC[0], flC[1], flC[2]);
            }

            // Start the arched vault strictly BEHIND the concrete portal face (u >= 0.1) so
            // no dark bore arch ever protrudes in front of the headwall!
            const startU = startPortal ? ((mx - startPortal.x) * startPortal.ux + (mz - startPortal.z) * startPortal.uz) : 999;
            const endU = endPortal ? ((mx - endPortal.x) * endPortal.ux + (mz - endPortal.z) * endPortal.uz) : 999;
            if (startU < 0.1 || endU < 0.1) continue;

            const centerY = my + clearH * 0.45;
            for (let k = 0; k < r0.length - 1; k += 1) {
                emitInwardQuad(liningCollector, r0[k], r0[k + 1], r1[k + 1], r1[k], mx, centerY, mz);
            }
            // Add physical collision segments along left & right tunnel walls (strictly below hill surface)
            // so walkers & vehicles stay guided inside curving bores without clipping into surrounding rock.
            if (outWalls) {
                const rxW = (rights[i][0] + rights[i + 1][0]) * 0.5;
                const rzW = (rights[i][1] + rights[i + 1][1]) * 0.5;
                const rLen = Math.hypot(rxW, rzW) || 1;
                const wTopY = my + clearH - 0.3;
                const wBaseY = my - 0.5;
                // Left wall (inward normal = +r)
                outWalls.push(f0L[0], f0L[2], f1L[0], f1L[2], wBaseY, wTopY, rxW / rLen, rzW / rLen);
                // Right wall (inward normal = -r)
                outWalls.push(f0R[0], f0R[2], f1R[0], f1R[2], wBaseY, wTopY, -rxW / rLen, -rzW / rLen);
            }

            // Spaced interior tunnel wall light strips for crisp 3D depth perception
            if (lightCollector && cumDist[i + 1] >= nextLightDist) {
                const segDx = pts[i + 1][0] - pts[i][0];
                const segDz = pts[i + 1][1] - pts[i][1];
                const segLen = Math.hypot(segDx, segDz) || 1;
                const uxL = segDx / segLen;
                const uzL = segDz / segLen;
                const rxL = (rights[i][0] + rights[i + 1][0]) * 0.5;
                const rzL = (rights[i][1] + rights[i + 1][1]) * 0.5;
                const ly = my + vaultSpringH - 0.15;
                const halfL = Math.min(0.95, segLen * 0.35);
                const segHalfW = (halfWidths[i] + halfWidths[i + 1]) * 0.5;
                for (const side of [-1, 1]) {
                    const insetR = side * (segHalfW - 0.14);
                    const lx = mx + rxL * insetR;
                    const lz = mz + rzL * insetR;
                    const a = [lx - uxL * halfL, ly - 0.09, lz - uzL * halfL];
                    const b = [lx + uxL * halfL, ly - 0.09, lz + uzL * halfL];
                    const c = [lx + uxL * halfL, ly + 0.09, lz + uzL * halfL];
                    const d = [lx - uxL * halfL, ly + 0.09, lz - uzL * halfL];
                    emitInwardQuad(lightCollector, a, b, c, d, mx, ly, mz);
                }
                nextLightDist = cumDist[i + 1] + 24.0;
            }
        }

        // Emit gleaming twin steel rails for EVERY track sharing this tunnel bore!
        if (grp.category === 'rail' && railCollector) {
            const tunnelElevAt = (x, z) => {
                let bestIdx = 0;
                let bestD2 = Infinity;
                for (let i = 0; i < pts.length; i += 1) {
                    const dx = pts[i][0] - x;
                    const dz = pts[i][1] - z;
                    const d2 = dx * dx + dz * dz;
                    if (d2 < bestD2) { bestD2 = d2; bestIdx = i; }
                }
                return floorYs[bestIdx];
            };
            for (const track of grp.tracks) {
                const trackPts = resampleTunnelLine(track.line, 8.0);
                addSteelRails(railCollector, trackPts, track.gaugeM || 1.435, tunnelElevAt, frame, 0.025, 0.042);
            }
        }
    }

    return builtCount;
}

export function compileBakedCityTile({
    tile,
    elevationGrid,
    roads = [],
    decor = [],
    water = [],
    footpaths = [],
    hedges = [],
    crossings = [],
    benches = [],
    trafficLights = [],
    fountains = [],
    stops = [],
    customModels = [],
    facadeColorPolygons = [],
    mst1Buildings = [],
    geojsonBuildings = [],
    hiddenFeatureIds = null,
    trees = [],
    gridSize = DEFAULT_GRID_SIZE,
}) {
    const frame = tileLocalFrame(tile.z, tile.x, tile.y);

    // 1. Pre-scan ground-level road & rail corridors for civil LiDAR conditioning
    const gradingCorridors = [];
    const preSeenIds = new Set();
    for (const f of roads) {
        const props = f?.properties || {};
        const tags = props.tags || {};
        const railType = String(props.railway_type || props.railway || '').toLowerCase();
        const hwType = String(props.highway_type || props.highway || '').toLowerCase();
        const brTag = String(props.bridge || tags.bridge || '').toLowerCase();
        const tunTag = String(props.tunnel || tags.tunnel || '').toLowerCase();
        const layerNum = Number(props.layer ?? tags.layer);
        const isBridge = (brTag && brTag !== 'no' && brTag !== 'false') || (Number.isFinite(layerNum) && layerNum >= 1);
        const isUnderground = ((tunTag && tunTag !== 'no' && tunTag !== 'false' && tunTag !== 'building_passage')
            || (Number.isFinite(layerNum) && layerNum <= -1)) && !isBridge;
        if (isBridge || isUnderground) continue;
        const isRail = railType === 'rail' || railType === 'tram' || railType === 'light_rail';
        if (!isRail && !DRIVABLE_HIGHWAYS.has(hwType)) continue;
        const key = `${props.osm_id ?? ''}:${railType || hwType}`;
        if (props.osm_id != null && preSeenIds.has(key)) continue;
        if (props.osm_id != null) preSeenIds.add(key);
        const lines = extractCenterlines(f, frame);
        const halfW = isRail ? (railType === 'rail' ? 2.4 : 1.8) : roadHalfWidthM(props);
        for (const line of lines) gradingCorridors.push({ line, halfW, isRail });
    }

    // 2. Condition high-res LiDAR heightfield + build watertight 2:1 adaptive terrain triangulation
    const terrain = conditionTerrainGrid(frame, elevationGrid, gradingCorridors, { gridSize });
    const { baseY, heightGrid } = terrain;
    const terrainField = buildAdaptiveTerrainField(terrain, frame.spanX, frame.spanZ, {
        flatErrorM: 0.22,
        slopeErrorM: 0.16,
        slopeDropM: 1.6,
        maxLeafCells: 16,
    });
    const sampleLocal = (x, z) => terrainField.heightAt(x, z);

    const collectors = {
        terrain: createMeshCollector(),
        asphalt: createMeshCollector(),
        sidewalk: createMeshCollector(),
        footpath: createMeshCollector(),
        cycleway: createMeshCollector(),
        greenery: createMeshCollector(),
        hedge: createMeshCollector(),
        water: createMeshCollector(),
        rail: createMeshCollector(),
        tramBed: createMeshCollector(),
        curb: createMeshCollector(),
        platform: createMeshCollector(),
        tactileStrip: createMeshCollector(),
        roadMarking: createMeshCollector(),
        railSteel: createMeshCollector(),
        catenaryWire: createMeshCollector(),
        passage: createMeshCollector(),
        bridgeDeck: createMeshCollector(),
        bridgeStructure: createMeshCollector(),
    };

    // 3. Gather all ground surface polygons for exact 2D planar partitioning (zero overlaps!)
    const rawGroundLayers = {
        rail: [],
        asphalt: [],
        cycleway: [],
        footpath: [],
        sidewalk: [],
        greenery: [],
        water: [],
    };
    const pushFeatureToLayer = (feature, kind) => {
        const bucket = rawGroundLayers[kind];
        if (!bucket) return;
        for (const poly of extractPolygons(feature.geometry)) {
            const outer = geoRingToTileLocal(poly[0], frame);
            if (outer.length < 3) continue;
            const holes = poly.slice(1).map(r => geoRingToTileLocal(r, frame)).filter(r => r.length >= 3);
            bucket.push({ outer, holes });
        }
    };

    const parkingPolys = [];
    for (const f of decor) {
        const kind = classifyDecorSurface(f);
        if (kind) pushFeatureToLayer(f, kind);
        if (String(f?.properties?.t || '').toLowerCase() === 'parking') {
            for (const poly of extractPolygons(f.geometry)) {
                const outer = geoRingToTileLocal(poly[0], frame);
                if (outer.length < 3) continue;
                const holes = poly.slice(1).map(r => geoRingToTileLocal(r, frame)).filter(r => r.length >= 3);
                parkingPolys.push({ outer, holes });
            }
        }
    }
    for (const f of water) {
        pushFeatureToLayer(f, 'water');
    }
    for (const seg of footpaths) {
        if (!Array.isArray(seg) || seg.length < 4) continue;
        const p0 = geoToTileLocal(seg[0], seg[1], frame);
        const p1 = geoToTileLocal(seg[2], seg[3], frame);
        const widthM = finite(seg[4]) ? Math.max(0.8, Math.min(4.0, seg[4])) : 1.4;
        const polys = bufferPolylineToPolygons([[p0.x, p0.z], [p1.x, p1.z]], widthM * 0.5);
        for (const p of polys) rawGroundLayers.footpath.push(p);
    }

    const lampGrid = new Map();
    const mastGrid = new Map();
    const packedLampCoords = [];
    const packedProps = [];
    const junctionNodes = new Map();
    const drivableRoads = [];
    const tramLines = [];
    const heavyRailLines = [];
    const tramTrackEntries = [];
    const bridgeEntries = [];
    const tunnelEntries = [];
    const surfaceEndpoints = [];
    const roadCenterlines = [];
    const seenCenterlineIds = new Set();

    let bridgeCount = 0;
    for (const f of roads) {
        const props = f?.properties || {};
        const tags = props.tags || {};
        const railType = String(props.railway_type || props.railway || '').toLowerCase();
        const hwType = String(props.highway_type || props.highway || '').toLowerCase();
        const brTag = String(props.bridge || tags.bridge || '').toLowerCase();
        const tunTag = String(props.tunnel || tags.tunnel || '').toLowerCase();
        const layerNum = Number(props.layer ?? tags.layer);
        const isBridge = (brTag && brTag !== 'no' && brTag !== 'false') || (Number.isFinite(layerNum) && layerNum >= 1);
        const isUnderground = ((tunTag && tunTag !== 'no' && tunTag !== 'false' && tunTag !== 'building_passage' && tunTag !== 'covered')
            || (Number.isFinite(layerNum) && layerNum <= -1)) && !isBridge;

        // Collect underground rail/road tunnels so we can cut open portals and build
        // continuous hollow arched bores with tracks/flooring without draping underground ways onto surface streets.
        if (isUnderground) {
            const isRailTun = railType === 'rail' || railType === 'tram' || railType === 'light_rail';
            const isRoadTun = DRIVABLE_HIGHWAYS.has(hwType) && !railType;
            if (isRailTun || isRoadTun) {
                const tLines = extractCenterlines(f, frame);
                const halfW = isRailTun ? (railType === 'tram' ? 1.8 : 2.6) : roadHalfWidthM(props);
                const category = isRailTun ? 'rail' : 'road';
                const gaugeM = isRailTun ? railGaugeMeters(props, railType) : 0;
                for (const line of tLines) {
                    tunnelEntries.push({ line, halfW, category, gaugeM });
                }
            }
            continue;
        }

        const kind = classifyRoadSurface(f);
        if (!isBridge && kind && kind !== 'rail') {
            pushFeatureToLayer(f, kind);
        }

        const osmKey = `${props.osm_id ?? ''}:${props.railway_type || props.highway_type || ''}:${isBridge ? 'b' : 'g'}`;
        if (props.osm_id != null && seenCenterlineIds.has(osmKey)) continue;
        if (props.osm_id != null) seenCenterlineIds.add(osmKey);

        const lines = extractCenterlines(f, frame);
        if (!lines.length) continue;

        if (isBridge) {
            bridgeCount += 1;
            const level = Number.isFinite(layerNum) && layerNum >= 1 ? Math.min(3, Math.round(layerNum)) : 1;
            const isPed = hwType === 'footway' || hwType === 'pedestrian' || hwType === 'steps' || hwType === 'path' || hwType === 'cycleway';
            const deckLiftM = (isPed ? 3.8 : 5.0) * level;
            const halfW = railType ? (railType === 'tram' ? 1.8 : 2.6) : (isPed ? 1.6 : roadHalfWidthM(props));
            const gaugeM = (railType === 'tram' || railType === 'rail' || railType === 'light_rail')
                ? railGaugeMeters(props, railType) : 0;
            for (const line of lines) {
                bridgeEntries.push({ line, halfW, deckLiftM, railType, gaugeM });
            }
            continue;
        }

        if (railType === 'tram' || railType === 'rail' || railType === 'light_rail') {
            const gaugeM = railGaugeMeters(props, railType);
            for (const line of lines) {
                if (railType === 'rail') {
                    // Heavy-rail owns a gravel ballast bed in the planar ground partition.
                    const ballastPolys = bufferPolylineToPolygons(line, 2.25);
                    for (const bp of ballastPolys) rawGroundLayers.rail.push(bp);
                    heavyRailLines.push({ line, gaugeM });
                    surfaceEndpoints.push(
                        { x: line[0][0], z: line[0][1], category: 'rail' },
                        { x: line[line.length - 1][0], z: line[line.length - 1][1], category: 'rail' },
                    );
                } else {
                    tramLines.push(line);
                    tramTrackEntries.push({ line, gaugeM });
                    surfaceEndpoints.push(
                        { x: line[0][0], z: line[0][1], category: 'rail' },
                        { x: line[line.length - 1][0], z: line[line.length - 1][1], category: 'rail' },
                    );
                }
            }
        }

        if (DRIVABLE_HIGHWAYS.has(hwType) && !railType) {
            const offsets = laneOffsetsForRoad(props);
            const halfW = roadHalfWidthM(props);
            for (const line of lines) {
                roadCenterlines.push(line);
                surfaceEndpoints.push(
                    { x: line[0][0], z: line[0][1], category: 'road' },
                    { x: line[line.length - 1][0], z: line[line.length - 1][1], category: 'road' },
                );
                if (offsets.length) drivableRoads.push({ line, offsets });
                // Track road vertices to find 3+ way intersections for zebra crosswalks.
                for (let i = 0; i < line.length; i += 1) {
                    const p = line[i];
                    if (!insideTile(p[0], p[1], frame, 2)) continue;
                    const qk = `${Math.round(p[0] * 2)}:${Math.round(p[1] * 2)}`;
                    let entry = junctionNodes.get(qk);
                    if (!entry) junctionNodes.set(qk, entry = { x: p[0], z: p[1], arms: [] });
                    const pushArm = (dir) => {
                        if (!dir) return;
                        for (const existing of entry.arms) {
                            if (existing.dx * dir.dx + existing.dz * dir.dz > 0.88) {
                                existing.halfW = Math.max(existing.halfW, halfW);
                                return;
                            }
                        }
                        entry.arms.push({ dx: dir.dx, dz: dir.dz, halfW });
                    };
                    if (i > 0) pushArm(tracePolylineDirection(line, i, -1));
                    if (i + 1 < line.length) pushArm(tracePolylineDirection(line, i, 1));
                }
            }
        }

        if (LAMP_HIGHWAYS.has(hwType) && !railType) {
            const halfW = roadHalfWidthM(props);
            for (const line of lines) {
                placeStreetLampsForRoad(line, halfW, sampleLocal, frame, lampGrid, packedLampCoords, 160);
            }
        }
    }

    // 3b. Resolve local custom models & tunnel portals before ground emission so rising
    //     terrain faces blocking tunnel mouths are carved open cleanly while hills above stay intact.
    const localCustomModels = (customModels || []).map((m) => {
        const pt = geoToTileLocal(m.lon, m.lat, frame);
        return { x: pt.x, z: pt.z, radiusM: Number(m.radiusM) || 25 };
    });
    const tunnelPortals = resolveTunnelPortals(
        tunnelEntries,
        surfaceEndpoints,
        sampleLocal,
        frame,
        localCustomModels,
    );
    const excludePortalMouth = tunnelPortals.length
        ? (cx, cy, cz) => {
            for (const p of tunnelPortals) {
                const dx = cx - p.x;
                const dz = cz - p.z;
                const u = dx * p.ux + dz * p.uz;
                if (u < -0.25 || u > 18.0) continue;
                const r = Math.abs(dx * p.rx + dz * p.rz);
                if (r > p.clearHalfW + 1.55) continue;
                // Carve rising hillside triangles blocking the mouth; keep approach floor and hilltop above lintel!
                if (u >= -1.2 && u <= 11.0 && cy < p.floorY + p.clearH + 2.4) return true;
                if (cy > p.floorY + 0.25 && cy < p.floorY + p.clearH + 1.6) return true;
            }
            return false;
        }
        : null;

    // 4. Resolve ONE disjoint planar partition covering [0, spanX] x [0, spanZ]
    const partitioned = partitionGroundLayers(frame, rawGroundLayers, GROUND_PRIORITY_ORDER);

    // 5. Emit every ground surface conformed to the adaptive terrain triangulation
    emitConformingGroundSurface(collectors.terrain, partitioned.terrain, terrainField, { verticalOffsetM: 0, excludePolygon: excludePortalMouth });
    emitConformingGroundSurface(collectors.greenery, partitioned.greenery, terrainField, { verticalOffsetM: 0, excludePolygon: excludePortalMouth });
    emitConformingGroundSurface(collectors.sidewalk, partitioned.sidewalk, terrainField, { verticalOffsetM: 0, excludePolygon: excludePortalMouth });
    emitConformingGroundSurface(collectors.footpath, partitioned.footpath, terrainField, { verticalOffsetM: 0, excludePolygon: excludePortalMouth });
    emitConformingGroundSurface(collectors.cycleway, partitioned.cycleway, terrainField, { verticalOffsetM: 0, excludePolygon: excludePortalMouth });
    emitConformingGroundSurface(collectors.rail, partitioned.rail, terrainField, { verticalOffsetM: 0, excludePolygon: excludePortalMouth });
    emitConformingGroundSurface(collectors.asphalt, partitioned.asphalt, terrainField, { verticalOffsetM: CARRIAGEWAY_RECESS_M, excludePolygon: excludePortalMouth });
    emitConformingGroundSurface(collectors.water, partitioned.water, terrainField, { verticalOffsetM: WATER_RECESS_M, flatUpNormal: true });

    // 6. Emit watertight physical 12 cm stone curbs on fused asphalt edges + 35 cm stone water banks
    emitConformingBoundaryWall(collectors.curb, partitioned.asphalt, terrainField, frame, {
        bottomOffsetM: CARRIAGEWAY_RECESS_M,
        topOffsetM: 0,
        bevelWidthM: CURB_WIDTH_M,
        bevelLiftM: 0.008,
    });
    emitConformingBoundaryWall(collectors.curb, partitioned.water, terrainField, frame, {
        bottomOffsetM: WATER_RECESS_M,
        topOffsetM: 0,
        bevelWidthM: 0,
    });

    // 7. Smooth tram curves (quadratic Bézier fillets + mitered joins), emit rail-aligned
    //    classic 10 cm cobblestone/panel pavers, junction throat patches, and continuous steel rails
    const indexedAsphalt = buildIndexedPolygons(partitioned.asphalt);
    const tramSurfaceHeightAt = (x, z) => (
        sampleLocal(x, z) + (pointInIndexedPolygons(x, z, indexedAsphalt) ? CARRIAGEWAY_RECESS_M : 0)
    );
    for (const { line, gaugeM } of heavyRailLines) {
        addSteelRails(collectors.railSteel, line, gaugeM, sampleLocal, frame, 0.020, 0.042);
    }
    const { tracks: smoothedTramTracks, junctions: tramJunctions } = prepareSmoothedTramTracks(tramTrackEntries);
    for (const { line, joins, gaugeM } of smoothedTramTracks) {
        addTramBedPavers(collectors.tramBed, line, joins, gaugeM, tramSurfaceHeightAt, sampleLocal, frame);
        addSteelRails(collectors.railSteel, line, gaugeM, tramSurfaceHeightAt, frame, 0.028, 0.032, joins);
        addTramCatenaryWires(collectors.catenaryWire, line, sampleLocal, frame);
        placeCatenaryMastsForTrack(line, sampleLocal, frame, mastGrid, packedProps, 80, indexedAsphalt);
    }
    addTramJunctionPatches(collectors.tramBed, tramJunctions, tramSurfaceHeightAt, frame);

    // 8. Emit overpasses with embankment-matched decks, asphalt-clear piers, and custom-model deduplication
    for (const br of bridgeEntries) {
        let coveredByCustomModel = false;
        for (const cm of localCustomModels) {
            const threshold = Math.max(10, Math.min(24, cm.radiusM * 0.78));
            if (pointToPolylineDistM(cm.x, cm.z, br.line) <= threshold) {
                coveredByCustomModel = true;
                break;
            }
        }
        const bridgeElevAt = addBridgeStructure(
            collectors.bridgeDeck,
            collectors.bridgeStructure,
            br.line,
            br.halfW,
            br.deckLiftM,
            sampleLocal,
            frame,
            { indexedAsphalt, skipStructure: coveredByCustomModel },
        );
        if (bridgeElevAt && br.gaugeM > 0) {
            addSteelRails(collectors.railSteel, br.line, br.gaugeM, bridgeElevAt, frame, 0.025, 0.035);
        }
    }

    // 8b. Emit concrete tunnel portals, flared wing walls, hollow arched tunnel bores,
    //     walkable/drivable tunnel floors, interior wall lights, collision side walls, and continuous steel rails.
    const tunnelWalls = [];
    addTunnelPortalsAndBores({
        structCollector: collectors.bridgeStructure,
        liningCollector: collectors.passage,
        floorCollector: collectors.bridgeDeck,
        railCollector: collectors.railSteel,
        lightCollector: collectors.roadMarking,
        portals: tunnelPortals,
        tunnelEntries,
        sampleLocal,
        frame,
        outWalls: tunnelWalls,
    });

    // Emit zebra crosswalks on approaches to 3+ way drivable road junctions, and record clear zones
    // so dashed lane markings stop cleanly before entering intersections.
    const clearZones = [];
    const placedZebras = [];
    for (const node of junctionNodes.values()) {
        if (node.arms.length < 3) continue;
        let maxHalfW = 3.5;
        for (const arm of node.arms) {
            if (arm.halfW > maxHalfW) maxHalfW = arm.halfW;
        }
        const crossRadius = Math.min(10, maxHalfW + 3.2);
        clearZones.push({ x: node.x, z: node.z, r2: crossRadius * crossRadius });
        for (const arm of node.arms) {
            const setback = Math.min(9.5, Math.max(5.2, maxHalfW + 1.8));
            const zx = node.x + arm.dx * setback;
            const zz = node.z + arm.dz * setback;
            if (!insideTile(zx, zz, frame, 0)) continue;
            let dup = false;
            for (const prev of placedZebras) {
                if (Math.hypot(prev[0] - zx, prev[1] - zz) < 4.5) { dup = true; break; }
            }
            if (dup) continue;
            placedZebras.push([zx, zz]);
            addZebraCrosswalk(
                collectors.roadMarking,
                zx,
                zz,
                arm.dx,
                arm.dz,
                arm.halfW,
                sampleLocal,
                frame,
            );
        }
    }

    for (const road of drivableRoads) {
        addDashedLaneMarkings(collectors.roadMarking, road.line, road.offsets, sampleLocal, frame, clearZones);
    }

    // Procedural European parking stall lines on OSM parking bays & surface lots
    addParkingBayMarkings(collectors.roadMarking, parkingPolys, tramSurfaceHeightAt, frame);

    // Add real OSM pedestrian crossings (deduped against junction zebras).
    for (const item of crossings) {
        if (!Array.isArray(item) || item.length < 2) continue;
        const p = geoToTileLocal(item[1], item[0], frame);
        if (!insideTile(p.x, p.z, frame, 0)) continue;
        let dup = false;
        for (const prev of placedZebras) {
            if (Math.hypot(prev[0] - p.x, prev[1] - p.z) < 5.0) { dup = true; break; }
        }
        if (dup) continue;
        placedZebras.push([p.x, p.z]);
        const rad = (Number(item[2]) || 0) * Math.PI / 180;
        addZebraCrosswalk(collectors.roadMarking, p.x, p.z, Math.sin(rad), -Math.cos(rad), 3.6, sampleLocal, frame);
    }

    // Bake 3D hedges (park footpaths are already part of the exact planar ground partition above).
    for (const hedge of hedges) addHedgePolyline(collectors.hedge, hedge, sampleLocal, frame);

    // Bake transit stop platforms, tactile strips, and shelters.
    for (const stop of stops) {
        addTransitStop(collectors.platform, collectors.tactileStrip, stop, tramLines, roadCenterlines, sampleLocal, frame, packedProps);
    }

    // Bake instanced street furniture props (benches, traffic lights, fountains).
    for (const item of benches) {
        if (!Array.isArray(item) || item.length < 2) continue;
        const p = geoToTileLocal(item[1], item[0], frame);
        if (p.x < 0.5 || p.x >= frame.spanX - 0.5 || p.z < 0.5 || p.z >= frame.spanZ - 0.5) continue;
        const y = sampleLocal(p.x, p.z) + SURFACE_LIFT_M.sidewalk;
        packedProps.push(PROP_KINDS.BENCH, p.x, y, p.z, compassDegToYaw(item[2]), 1);
    }
    // Snap traffic signals laterally off the asphalt carriageway onto the nearest sidewalk/curb edge
    // (OSM maps highway=traffic_signals on road centerlines; poles must never stand in traffic lanes).
    const placedTrafficLights = [];
    for (const item of trafficLights) {
        if (!Array.isArray(item) || item.length < 2) continue;
        const p = geoToTileLocal(item[1], item[0], frame);
        if (p.x < -6 || p.x >= frame.spanX + 6 || p.z < -6 || p.z >= frame.spanZ + 6) continue;
        let sx = p.x;
        let sz = p.z;
        let yaw = compassDegToYaw(item[2]);
        if (pointInIndexedPolygons(sx, sz, indexedAsphalt)) {
            const roadHit = nearestPointOnLines(sx, sz, roadCenterlines, 18);
            let fx, fz;
            if (roadHit) {
                fx = roadHit.tx;
                fz = roadHit.tz;
            } else {
                const rad = (Number(item[2]) || 0) * Math.PI / 180;
                fx = Math.sin(rad);
                fz = -Math.cos(rad);
            }
            // Right-hand curb normal (-fz, fx), fallback left-hand (fz, -fx)
            let snapped = null;
            for (const side of [1, -1]) {
                const rx = -fz * side;
                const rz = fx * side;
                for (let d = 2.0; d <= 12.0; d += 0.75) {
                    const cx = sx + rx * d;
                    const cz = sz + rz * d;
                    if (!pointInIndexedPolygons(cx, cz, indexedAsphalt)) {
                        snapped = {
                            x: cx + rx * 0.45,
                            z: cz + rz * 0.45,
                            yaw: Math.atan2(rz, -rx),
                        };
                        break;
                    }
                }
                if (snapped) break;
            }
            if (!snapped) continue;
            sx = snapped.x;
            sz = snapped.z;
            yaw = snapped.yaw;
        }
        if (sx < 0.5 || sx >= frame.spanX - 0.5 || sz < 0.5 || sz >= frame.spanZ - 0.5) continue;
        if (pointInIndexedPolygons(sx, sz, indexedAsphalt)) continue;
        let dup = false;
        for (const prev of placedTrafficLights) {
            if (Math.hypot(prev[0] - sx, prev[1] - sz) < 4.5) { dup = true; break; }
        }
        if (dup) continue;
        placedTrafficLights.push([sx, sz]);
        const y = sampleLocal(sx, sz) + SURFACE_LIFT_M.sidewalk;
        packedProps.push(PROP_KINDS.TRAFFIC_LIGHT, sx, y, sz, yaw, 1);
    }
    for (const item of fountains) {
        if (!Array.isArray(item) || item.length < 2) continue;
        const p = geoToTileLocal(item[1], item[0], frame);
        if (p.x < 1 || p.x >= frame.spanX - 1 || p.z < 1 || p.z >= frame.spanZ - 1) continue;
        const radius = finite(item[2]) ? Math.max(1.1, Math.min(5.5, item[2])) : 1.8;
        const y = sampleLocal(p.x, p.z) + SURFACE_LIFT_M.sidewalk;
        packedProps.push(PROP_KINDS.FOUNTAIN, p.x, y, p.z, 0, radius);
    }

    const passages = buildPassageCorridors(roads, frame, sampleLocal);
    const colorPolys = buildIndexedColorPolygons(facadeColorPolygons, frame);

    const builtBuildings = mst1Buildings.length > 0
        ? buildBuildingsFromMst1(mst1Buildings, frame, hiddenFeatureIds, { colorPolys, passages, sampleLocal })
        : buildBuildingsFromGeoJson(geojsonBuildings, frame, sampleLocal, { colorPolys, passages });

    emitPassageLinings(collectors.passage, passages);
    const carvedPassages = passages.filter(c => c.carvedCount > 0).length;

    const surfaces = [];
    for (const kind of [
        'terrain', 'water', 'greenery', 'sidewalk', 'footpath', 'asphalt', 'cycleway',
        'rail', 'tramBed', 'curb', 'platform', 'tactileStrip', 'roadMarking', 'railSteel',
        'hedge', 'catenaryWire', 'passage', 'bridgeDeck', 'bridgeStructure',
    ]) {
        const mesh = collectors[kind].finish(kind, {
            sharedTileBounds: SHARED_BOUNDS_SURFACE_KINDS.has(kind),
        });
        if (mesh) surfaces.push(mesh);
    }

    const packedTrees = packTrees(trees, frame, sampleLocal);
    const packedLamps = Float32Array.from(packedLampCoords);
    const packedPropsArr = Float32Array.from(packedProps);
    const packedWalls = Float32Array.from([...(builtBuildings.walls || []), ...tunnelWalls]);

    const bytes = encodeBakedCityTile({
        tile,
        frame,
        baseY,
        heightGridSize: gridSize,
        heightGrid,
        surfaces,
        buildings: builtBuildings.buildings,
        trees: packedTrees,
        lamps: packedLamps,
        props: packedPropsArr,
        walls: packedWalls,
    });

    const triangleCount = surfaces.reduce((sum, s) => sum + s.indices.length / 3, 0)
        + (builtBuildings.buildings ? builtBuildings.buildings.indices.length / 3 : 0);

    return {
        bytes,
        stats: {
            byteLength: bytes.byteLength,
            triangles: Math.round(triangleCount),
            surfaces: surfaces.length,
            buildingTriangles: builtBuildings.buildings ? Math.round(builtBuildings.buildings.indices.length / 3) : 0,
            coloredBuildings: builtBuildings.coloredBuildings || 0,
            passages: carvedPassages,
            bridges: bridgeCount,
            trees: Math.floor(packedTrees.length / 6),
            lamps: Math.floor(packedLamps.length / 4),
            props: Math.floor(packedPropsArr.length / 6),
            walls: Math.floor(packedWalls.length / 8),
        },
    };
}
