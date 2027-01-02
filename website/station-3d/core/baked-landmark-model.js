// Pure decoder, placement math, LOD planner, and collision builder for LMD1
// custom 3D building models. Zero DOM or Three.js dependencies so it runs
// cleanly in Node tests, the offline baker, and the Web Worker.

import { geoToLocal } from './math.js';
import { buildBakedTileSpatialIndex, createBakedTileCollision, seedOfId } from './baked-city-tile.js';

export const LMD1_MAGIC = 0x31444d4c; // 'LMD1' little-endian
// The levels every model has, lightest first: what the tile baker makes and its model route serves.
export const MODEL_LEVELS = Object.freeze(['far', 'coarse', 'fine']);
// Every level that can be drawn, lightest first. The building API stores all six (simplified to within 1.2, 0.8,
// 0.25, 0.09, 0.035 and 0 m); a model has the lighter ones and 'near' only where the server's list counts them.
export const DRAWN_MODEL_LEVELS = Object.freeze(['horizon', 'distant', 'far', 'coarse', 'near', 'fine']);
export const DEFAULT_MODEL_TRIANGLE_BUDGET = 1_200_000;
export const MODEL_SHADOW_RANGE_M = 200;
export const DEFAULT_SHELL_SUBSTITUTE_MAX_HEIGHT_M = 30;

// Synchronizes per-landmark stand-in shell index ranges in-place so any range
// whose owner model(s) are currently drawn as a full LMD1 mesh collapses to
// degenerate triangles [v0, v0, v0] on the same frame, and restores cleanly
// when the LMD1 model steps out of budget/range.
export function foldShellIndexRanges(originalIndices, targetIndices, ranges, isModelDrawn) {
    if (!originalIndices?.length || !targetIndices?.length || !Array.isArray(ranges) || ranges.length === 0) {
        return { changed: false, visibleTriangles: 0, hiddenRanges: 0 };
    }
    let changed = false;
    let visibleTriangles = 0;
    let hiddenRanges = 0;
    for (let r = 0; r < ranges.length; r += 1) {
        const range = ranges[r];
        if (!range) continue;
        const start = Math.max(0, Number(range.firstIndex) || 0);
        const end = Math.min(originalIndices.length, start + (Number(range.indexCount) || 0));
        if (end - start < 3) continue;
        const modelIds = Array.isArray(range.modelIds) ? range.modelIds : [];
        let hide = false;
        for (let m = 0; m < modelIds.length; m += 1) {
            if (isModelDrawn(modelIds[m])) {
                hide = true;
                break;
            }
        }
        if (hide) {
            hiddenRanges += 1;
            for (let i = start; i + 2 < end; i += 3) {
                const v0 = originalIndices[i];
                if (targetIndices[i] !== v0) { targetIndices[i] = v0; changed = true; }
                if (targetIndices[i + 1] !== v0) { targetIndices[i + 1] = v0; changed = true; }
                if (targetIndices[i + 2] !== v0) { targetIndices[i + 2] = v0; changed = true; }
            }
        } else {
            visibleTriangles += Math.floor((end - start) / 3);
            for (let i = start; i < end; i += 1) {
                const orig = originalIndices[i];
                if (targetIndices[i] !== orig) {
                    targetIndices[i] = orig;
                    changed = true;
                }
            }
        }
    }
    return { changed, visibleTriangles, hiddenRanges };
}

// Decides how a tile's stand-in shell affects LMD1 streaming for one model:
// - 'wait'          : beyond coarseRangeM while the model's tile is still loading
// - 'skip'          : beyond coarseRangeM with a resident shell <= maxShellHeightM
// - 'direct-coarse' : within coarseRangeM with a resident shell (skip intermediate 'far')
// - null            : stream LMD1 normally (tall monuments > 30 m, bespoke civil, shell-less)
export function resolveModelShellPolicy({
    model,
    edgeDist,
    coarseRangeM = 380,
    shellState = null,
    maxShellHeightM = DEFAULT_SHELL_SUBSTITUTE_MAX_HEIGHT_M,
}) {
    if (!shellState || model?.civil?.role) return null;
    if (edgeDist > coarseRangeM) {
        if (shellState.status === 'loading') return 'wait';
        if (shellState.status === 'resident' && Number(shellState.maxHeightM) <= maxShellHeightM) {
            return 'skip';
        }
        return null;
    }
    if (shellState.status === 'resident') return 'direct-coarse';
    return null;
}

// Resolves the download URL for a custom 3D model LOD. Ordinary models with a
// version stamp use directModelUrlTemplate when advertised (serving pre-encoded
// immutable LMD1 files directly without duplicating them through the tile baker),
// while bespoke-civil models (which need terrain-conformed baking) and older
// manifests remain on modelUrlTemplate.
export function resolveBakedModelUrl({
    modelUrlTemplate,
    directModelUrlTemplate = null,
    manifestBaseUrl,
    record,
    level,
}) {
    const id = String(record?.id || '');
    const version = String(record?.version || '');
    const isBespokeCivil = Boolean(record?.civil?.role);
    const chosen = (!isBespokeCivil && directModelUrlTemplate && version)
        ? directModelUrlTemplate
        : modelUrlTemplate;
    if (!chosen) return null;
    const filled = chosen
        .replace(/\{id\}/g, encodeURIComponent(id))
        .replace(/\{level\}/g, encodeURIComponent(level))
        .replace(/\{detail\}/g, encodeURIComponent(level))
        .replace(/\{version\}/g, encodeURIComponent(version));
    return manifestBaseUrl ? new URL(filled, manifestBaseUrl).href : filled;
}

// Decides whether the Web Worker must pre-build landmark wall/roof collision
// data during decode so publishDecodedModel never falls back to synchronous
// collision building on the main thread (even when an LMD1 header omits `detail`).
export function shouldPrepareModelCollisionInWorker(level, hasCollision, explicitNeed = false) {
    return Boolean(explicitNeed || level === 'coarse' || !hasCollision);
}

// Whether an arrived level should give a model its walls and roofs to collide with: 'coarse' always, being light and
// within 9 cm; otherwise the first to arrive, until something better than a silhouette more than 25 cm off comes.
export function isBetterCollisionLevel(level, currentLevel) {
    if (!currentLevel || level === 'coarse') return true;
    return (currentLevel === 'horizon' || currentLevel === 'distant')
        && DRAWN_MODEL_LEVELS.indexOf(level) > DRAWN_MODEL_LEVELS.indexOf(currentLevel);
}

const FALLBACK_GREY = 128;

export function linearByte(srgbByte) {
    const value = srgbByte / 255;
    return Math.round((value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4) * 255);
}

function paneLightCode(bounds, frame, seed) {
    const east = frame.sizeX / 65535;
    const up = frame.sizeZ / 65535;
    const south = frame.sizeY / 65535;
    const height = (bounds.maxY - bounds.minY) * up;
    const width = Math.hypot((bounds.maxX - bounds.minX) * east, (bounds.maxZ - bounds.minZ) * south);
    // Broad glass curtain walls (> 4 m) use shader room grids; individual window panes light whole.
    if (height > 4 || width > 4) return seed;
    const cx = Math.floor((bounds.minX + bounds.maxX) * 0.5 * east / 2.8);
    const cy = Math.floor((bounds.minY + bounds.maxY) * 0.5 * up / 3.15);
    const cz = Math.floor((bounds.minZ + bounds.maxZ) * 0.5 * south / 2.8);
    return seedOfId(`${seed}/${cx}/${cy}/${cz}`) < 107 ? 255 : 0;
}

function markWindowPanes(glass, part, frame, positions, indices, seed) {
    const { vertexStart, vertexCount, indexStart, indexCount } = part;
    const parent = new Int32Array(vertexCount).fill(-1);
    const root = (v) => {
        let cur = v;
        while (parent[cur] >= 0) {
            if (parent[parent[cur]] >= 0) parent[cur] = parent[parent[cur]];
            cur = parent[cur];
        }
        return cur;
    };
    for (let i = indexStart; i < indexStart + indexCount; i += 3) {
        const a = root(indices[i] - vertexStart);
        const b = root(indices[i + 1] - vertexStart);
        const c = root(indices[i + 2] - vertexStart);
        if (b !== a) parent[b] = a;
        if (c !== a) parent[c] = a;
    }
    const panes = new Array(vertexCount);
    for (let v = 0; v < vertexCount; v += 1) {
        const i = (v + vertexStart) * 3;
        const x = positions[i];
        const y = positions[i + 1];
        const z = positions[i + 2];
        let p = panes[root(v)];
        if (!p) {
            p = { minX: x, minY: y, minZ: z, maxX: x, maxY: y, maxZ: z, code: null };
            panes[root(v)] = p;
        } else {
            if (x < p.minX) p.minX = x;
            if (y < p.minY) p.minY = y;
            if (z < p.minZ) p.minZ = z;
            if (x > p.maxX) p.maxX = x;
            if (y > p.maxY) p.maxY = y;
            if (z > p.maxZ) p.maxZ = z;
        }
    }
    for (let v = 0; v < vertexCount; v += 1) {
        const pane = panes[root(v)];
        if (pane.code === null) pane.code = paneLightCode(pane, frame, seed);
        glass[vertexStart + v] = pane.code;
    }
}

// Decodes an LMD1 binary file into scene-local Float32 positions, linear RGB vertex
// colours, triangle indices, and optional per-vertex glass mask.
export function decodeBakedLandmarkModel(input, { anchorLat = null, anchorLon = null } = {}) {
    const bytes = input instanceof Uint8Array
        ? input
        : input instanceof ArrayBuffer
            ? new Uint8Array(input)
            : ArrayBuffer.isView(input)
                ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength)
                : null;
    if (!bytes || bytes.byteLength < 8) throw new Error('Truncated LMD1 model file');
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (view.getUint32(0, true) !== LMD1_MAGIC) throw new Error('Invalid LMD1 magic');
    const headerLength = view.getUint32(4, true);
    if (8 + headerLength > bytes.byteLength) throw new Error('Truncated LMD1 header');
    const header = JSON.parse(new TextDecoder().decode(bytes.subarray(8, 8 + headerLength)));
    if (header.version !== 1) throw new Error(`Unsupported LMD1 version ${header.version}`);

    const positionStart = 8 + headerLength;
    const indexStart = positionStart + Math.ceil((header.vertexCount * 6) / 4) * 4;
    const indexCount = header.triangleCount * 3;
    const expectedLen = indexStart + indexCount * header.indexBytes;
    if (expectedLen !== bytes.byteLength) throw new Error('LMD1 byte length mismatch');

    const rawPos = new Uint16Array(header.vertexCount * 3);
    const posView = new DataView(bytes.buffer, bytes.byteOffset + positionStart, header.vertexCount * 6);
    for (let i = 0; i < rawPos.length; i += 1) {
        rawPos[i] = posView.getUint16(i * 2, true);
    }

    const indices = header.indexBytes === 4 ? new Uint32Array(indexCount) : new Uint16Array(indexCount);
    const idxView = new DataView(bytes.buffer, bytes.byteOffset + indexStart, indexCount * header.indexBytes);
    if (header.indexBytes === 4) {
        for (let i = 0; i < indexCount; i += 1) indices[i] = idxView.getUint32(i * 4, true);
    } else {
        for (let i = 0; i < indexCount; i += 1) indices[i] = idxView.getUint16(i * 2, true);
    }

    const colors = new Uint8Array(header.vertexCount * 3);
    const parts = Array.isArray(header.parts) ? header.parts : [];
    const authored = parts.some(part => part.kind === 'litGlass');
    const windowKind = authored ? 'litGlass' : 'glass';
    const windowCode = 1 + (seedOfId(header.id) % 254);
    let glass = null;

    for (const part of parts) {
        const hex = String(part.color || '');
        const r = linearByte(Number.isFinite(parseInt(hex.slice(0, 2), 16)) ? parseInt(hex.slice(0, 2), 16) : FALLBACK_GREY);
        const g = linearByte(Number.isFinite(parseInt(hex.slice(2, 4), 16)) ? parseInt(hex.slice(2, 4), 16) : FALLBACK_GREY);
        const b = linearByte(Number.isFinite(parseInt(hex.slice(4, 6), 16)) ? parseInt(hex.slice(4, 6), 16) : FALLBACK_GREY);
        const end = part.vertexStart + part.vertexCount;
        for (let v = part.vertexStart; v < end; v += 1) {
            const off = v * 3;
            colors[off] = r;
            colors[off + 1] = g;
            colors[off + 2] = b;
        }
        if (part.kind === windowKind && part.vertexCount > 0) {
            if (!glass) glass = new Uint8Array(header.vertexCount);
            if (authored) glass.fill(255, part.vertexStart, end);
            else markWindowPanes(glass, part, header.frame, rawPos, indices, windowCode);
        }
    }

    // Place model vertices in local metres relative to the model's anchor origin.
    const anchor = header.anchor;
    if (!anchor?.origin || !anchor.east || !anchor.south) {
        throw new Error('LMD1 model missing geographic anchor');
    }
    const [oLon, oLat] = anchor.origin;
    const [eLon, eLat] = anchor.east;
    const [sLon, sLat] = anchor.south;
    const eastVec = geoToLocal(eLon, eLat, oLon, oLat);
    const southVec = geoToLocal(sLon, sLat, oLon, oLat);
    const baseY = Number(header.frame.minZ) || 0;
    const sizeY = Number(header.frame.sizeZ) || 0;

    const positions = new Float32Array(header.vertexCount * 3);
    const inv = 1 / 65535;
    for (let v = 0; v < header.vertexCount; v += 1) {
        const off = v * 3;
        const uEast = rawPos[off] * inv;
        const uUp = rawPos[off + 1] * inv;
        const uSouth = rawPos[off + 2] * inv;
        positions[off] = uEast * eastVec.x + uSouth * southVec.x;
        positions[off + 1] = baseY + uUp * sizeY;
        positions[off + 2] = uEast * eastVec.z + uSouth * southVec.z;
    }

    const offset = (Number.isFinite(anchorLat) && Number.isFinite(anchorLon))
        ? geoToLocal(oLon, oLat, anchorLon, anchorLat)
        : { x: 0, z: 0 };

    return {
        id: String(header.id || ''),
        detail: String(header.detail || ''),
        triangleCount: header.triangleCount,
        originLon: oLon,
        originLat: oLat,
        offsetX: offset.x,
        offsetZ: offset.z,
        positions,
        colors,
        indices,
        glass,
    };
}

// Worker-safe landmark wall + spatial-index extractor so mounting a custom 3D
// model on the main thread does zero triangle scanning.
export function buildLandmarkCollisionData(decoded) {
    const positions = decoded.positions;
    const indices = decoded.indices;
    const edgeMap = new Map();
    const pushWallSegment = (px, pz, qx, qz, baseY, topY) => {
        if (topY - baseY < 0.8) return;
        const qx0 = Math.round(px * 2); const qz0 = Math.round(pz * 2);
        const qx1 = Math.round(qx * 2); const qz1 = Math.round(qz * 2);
        const key = (qx0 < qx1 || (qx0 === qx1 && qz0 <= qz1))
            ? `${qx0},${qz0}|${qx1},${qz1}`
            : `${qx1},${qz1}|${qx0},${qz0}`;
        const existingList = edgeMap.get(key);
        if (existingList) {
            let merged = false;
            for (let k = 0; k < existingList.length; k += 1) {
                const seg = existingList[k];
                if (baseY <= seg.topY + 0.4 && topY >= seg.baseY - 0.4) {
                    if (baseY < seg.baseY) seg.baseY = baseY;
                    if (topY > seg.topY) seg.topY = topY;
                    merged = true;
                    break;
                }
            }
            if (!merged) {
                existingList.push({
                    ax: px, az: pz, bx: qx, bz: qz,
                    baseY, topY, nx: Number.NaN, nz: Number.NaN,
                });
            }
        } else {
            // DoubleSide landmark shells can have inward normals; omit normal so walker slides from either side.
            // Keep disjoint vertical intervals separate so an under-deck bridge pier and an
            // overhead portal tie beam never fuse into a wall across the carriageway.
            edgeMap.set(key, [{
                ax: px, az: pz, bx: qx, bz: qz,
                baseY, topY, nx: Number.NaN, nz: Number.NaN,
            }]);
        }
    };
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
        if (topY - baseY < 1.0) continue;
        const verts = [
            [ax, ay, az],
            [bx, by, bz],
            [cx, cy, cz],
        ];
        let best = null;
        let bestLenSq = 0;
        let bestSlopeDy = Infinity;
        for (const [pi, qi, ri] of [[0, 1, 2], [1, 2, 0], [2, 0, 1]]) {
            const p = verts[pi];
            const q = verts[qi];
            const lsq = (q[0] - p[0]) ** 2 + (q[2] - p[2]) ** 2;
            const dy = Math.abs(q[1] - p[1]);
            if (lsq > bestLenSq + 1e-3 || (Math.abs(lsq - bestLenSq) <= 1e-3 && dy < bestSlopeDy)) {
                bestLenSq = lsq;
                bestSlopeDy = dy;
                best = [p, q, verts[ri]];
            }
        }
        if (!best || bestLenSq < 0.25) continue;
        const [p, q, r] = best;
        const segLen = Math.sqrt(bestLenSq);
        const edgeSlopeDy = Math.abs(q[1] - p[1]);
        if (segLen > 2.5 && edgeSlopeDy > 0.15) {
            // Sloped wall/girder triangle: compute true wall height relative to the
            // sloped edge (p->q) so both triangles of a sloped quad share the exact
            // same vertical interval on each slice and never protrude above a sloped deck.
            const ux = (q[0] - p[0]) / segLen;
            const uz = (q[2] - p[2]) / segLen;
            const tR = Math.max(0, Math.min(1, ((r[0] - p[0]) * ux + (r[2] - p[2]) * uz) / segLen));
            const edgeYAtR = p[1] + (q[1] - p[1]) * tR;
            const wallDy = r[1] - edgeYAtR;
            const slices = Math.max(2, Math.ceil(segLen / 2.0));
            for (let k = 0; k < slices; k += 1) {
                const t0 = k / slices;
                const t1 = (k + 1) / slices;
                const y0 = p[1] + (q[1] - p[1]) * t0;
                const y1 = p[1] + (q[1] - p[1]) * t1;
                const lo = Math.min(y0, y1, y0 + wallDy, y1 + wallDy);
                const hi = Math.max(y0, y1, y0 + wallDy, y1 + wallDy);
                pushWallSegment(
                    p[0] + (q[0] - p[0]) * t0,
                    p[2] + (q[2] - p[2]) * t0,
                    p[0] + (q[0] - p[0]) * t1,
                    p[2] + (q[2] - p[2]) * t1,
                    lo,
                    hi,
                );
            }
            continue;
        }
        pushWallSegment(p[0], p[2], q[0], q[2], baseY, topY);
    }
    let totalSegments = 0;
    for (const list of edgeMap.values()) totalSegments += list.length;
    const walls = new Float32Array(totalSegments * 8);
    let wPtr = 0;
    for (const list of edgeMap.values()) {
        for (const w of list) {
            walls[wPtr++] = w.ax;
            walls[wPtr++] = w.az;
            walls[wPtr++] = w.bx;
            walls[wPtr++] = w.bz;
            walls[wPtr++] = w.baseY;
            walls[wPtr++] = w.topY;
            walls[wPtr++] = w.nx;
            walls[wPtr++] = w.nz;
        }
    }
    const spatialIndex = buildBakedTileSpatialIndex(
        { buildings: { positions, indices }, walls },
        { cellSizeM: 24 },
    );
    return { walls, spatialIndex };
}

// Wraps prebuilt (or on-demand) landmark wall + roof collision data for O(1) queries.
export function buildLandmarkCollision(decoded) {
    const data = decoded.collisionData || buildLandmarkCollisionData(decoded);
    return createBakedTileCollision(
        { buildings: { positions: decoded.positions, indices: decoded.indices }, walls: data.walls, spatialIndex: data.spatialIndex },
        decoded.offsetX,
        decoded.offsetZ,
        { cellSizeM: 24 },
    );
}

// Extracts true 3D Rapier trimesh collision buckets from a bespoke-civil landmark
// (bridges, interchanges, viaducts):
// - support: upward/flat deck, sidewalk, shoulder and ramp surfaces (|ny| >= 0.45)
//   so vehicles driving onto bridge sidewalks or aprons have solid floor support
// - barriers: steep railings, concrete parapets, piers and under-deck girders
//   (|ny| < 0.45, height >= 0.12 m) preserved as exact 3D sloped triangles instead
//   of axis-aligned flat-topped boxes that would protrude through sloped decks.
export function extractCivilLandmarkCollisionParts(decoded, id) {
    const srcPos = decoded?.positions;
    const srcIdx = decoded?.indices;
    if (!srcPos?.length || !srcIdx?.length) return { support: null, barriers: null };
    const ox = Number(decoded.offsetX) || 0;
    const oz = Number(decoded.offsetZ) || 0;

    const buildBucket = (kind, collisionRole, predicate) => {
        const remap = new Int32Array(srcPos.length / 3);
        remap.fill(-1);
        const verts = [];
        const idxs = [];
        let minX = Infinity;
        let maxX = -Infinity;
        let minZ = Infinity;
        let maxZ = -Infinity;
        const emitVert = (vi) => {
            let mapped = remap[vi];
            if (mapped === -1) {
                const off = vi * 3;
                const wx = srcPos[off] + ox;
                const wy = srcPos[off + 1];
                const wz = srcPos[off + 2] + oz;
                mapped = verts.length / 3;
                remap[vi] = mapped;
                verts.push(wx, wy, wz);
                if (wx < minX) minX = wx;
                if (wx > maxX) maxX = wx;
                if (wz < minZ) minZ = wz;
                if (wz > maxZ) maxZ = wz;
            }
            return mapped;
        };
        for (let i = 0; i + 2 < srcIdx.length; i += 3) {
            const vi0 = srcIdx[i];
            const vi1 = srcIdx[i + 1];
            const vi2 = srcIdx[i + 2];
            const ia = vi0 * 3;
            const ib = vi1 * 3;
            const ic = vi2 * 3;
            const ax = srcPos[ia]; const ay = srcPos[ia + 1]; const az = srcPos[ia + 2];
            const bx = srcPos[ib]; const by = srcPos[ib + 1]; const bz = srcPos[ib + 2];
            const cx = srcPos[ic]; const cy = srcPos[ic + 1]; const cz = srcPos[ic + 2];
            const nx = (by - ay) * (cz - az) - (bz - az) * (cy - ay);
            const ny = (bz - az) * (cx - ax) - (bx - ax) * (cz - az);
            const nz = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
            const len = Math.hypot(nx, ny, nz);
            if (!(len > 1e-6)) continue;
            const absNy = Math.abs(ny) / len;
            const dy = Math.max(ay, by, cy) - Math.min(ay, by, cy);
            if (!predicate(absNy, dy)) continue;
            idxs.push(emitVert(vi0), emitVert(vi1), emitVert(vi2));
        }
        if (idxs.length === 0 || !Number.isFinite(minX)) return null;
        return Object.freeze({
            id: `baked-civil:${id}:${kind}`,
            osmId: `model:${id}:${kind}`,
            kind,
            collisionRole,
            bounds: Object.freeze({ minX, minZ, maxX, maxZ }),
            positions: new Float32Array(verts),
            indices: new Uint32Array(idxs),
        });
    };

    const support = buildBucket('civilDeck', 'support', (absNy) => absNy >= 0.45);
    const barriers = buildBucket('civilBarrier', 'obstacle', (absNy, dy) => absNy < 0.45 && dy >= 0.12);
    return { support, barriers };
}

// Whether a model can be fetched at a level. A bespoke civil structure comes through the tile baker, which conforms it
// to the solved ground and makes MODEL_LEVELS only.
function hasModelLevel(model, level) {
    if (MODEL_LEVELS.includes(level)) return true;
    return !model?.civil?.role && Number(model?.levelTriangles?.[level]) > 0;
}

// The lightest level a model can be fetched at: what stands first, and what stands when the budget allows no more.
export function lightestModelLevel(model) {
    return DRAWN_MODEL_LEVELS.find(level => hasModelLevel(model, level));
}

function estimateLevelTriangles(model, level, fallbackRatio) {
    const known = model?.levels?.[level]?.triangles ?? model?.levelTriangles?.[level];
    if (Number.isFinite(known) && known > 0) return known;
    return Math.max(50, Math.round((model?.triangles || 1000) * fallbackRatio));
}

// Picks the best already-loaded LOD mesh for a target level without ever
// blanking out a loaded landmark. Prefers the highest loaded level <= target,
// then falls back upward to the nearest loaded higher-detail mesh until the
// lighter level finishes downloading. A heavier mesh that is on screen stays there until the target arrives, so a
// building does not turn into its silhouette for a moment as the player walks away from it.
export function selectBestLoadedModelLevel(levels, targetLevel, drawnLevel = null) {
    if (!levels || !targetLevel) return null;
    const targetRank = DRAWN_MODEL_LEVELS.indexOf(targetLevel);
    if (targetRank < 0) return null;
    if (levels[targetLevel]) return targetLevel;
    if (drawnLevel && levels[drawnLevel] && DRAWN_MODEL_LEVELS.indexOf(drawnLevel) > targetRank) return drawnLevel;
    for (let r = targetRank - 1; r >= 0; r -= 1) {
        if (levels[DRAWN_MODEL_LEVELS[r]]) return DRAWN_MODEL_LEVELS[r];
    }
    for (let r = targetRank + 1; r < DRAWN_MODEL_LEVELS.length; r += 1) {
        if (levels[DRAWN_MODEL_LEVELS[r]]) return DRAWN_MODEL_LEVELS[r];
    }
    return null;
}

// Decides whether a freshly decoded LOD level should immediately replace the
// currently drawn mesh: upgrades toward wanted, or steps down cleanly from an
// upward-fallback mesh once the requested lighter LOD arrives.
export function shouldAdoptArrivedModelLevel(wantedLevel, drawnLevel, arrivedLevel) {
    const wantedIdx = wantedLevel ? DRAWN_MODEL_LEVELS.indexOf(wantedLevel) : -1;
    const arrivedIdx = arrivedLevel ? DRAWN_MODEL_LEVELS.indexOf(arrivedLevel) : -1;
    if (wantedIdx < 0 || arrivedIdx < 0) return false;
    const drawnIdx = drawnLevel ? DRAWN_MODEL_LEVELS.indexOf(drawnLevel) : -1;
    if (drawnIdx < 0) return true;
    if (arrivedIdx <= wantedIdx && arrivedIdx > drawnIdx) return true;
    if (drawnIdx > wantedIdx && arrivedIdx === wantedIdx) return true;
    return false;
}

// Chooses unused cached LOD geometries to dispose when total kept triangles
// exceed maxKeptTriangles. Frees heavy unused 'fine' and 'near' meshes first, then
// 'coarse', keeping the lightweight silhouettes resident longest (LRU within
// each tier). Never evicts a model's currently drawn level.
export function selectModelLevelsToEvict(models, maxKeptTriangles) {
    const cap = Math.max(0, Number(maxKeptTriangles) || 0);
    let total = 0;
    const evictable = [];
    for (const m of models || []) {
        for (const level of DRAWN_MODEL_LEVELS) {
            const slot = m?.levels?.[level];
            if (!slot) continue;
            const tris = Number(slot.triangles) || 0;
            total += tris;
            if (m.drawn !== level) {
                const tierPriority = level === 'fine' || level === 'near' ? 0 : level === 'coarse' ? 1 : 2;
                evictable.push({
                    record: m,
                    level,
                    tierPriority,
                    used: Number(m.used) || 0,
                    triangles: tris,
                });
            }
        }
    }
    if (total <= cap) return [];
    evictable.sort((a, b) => a.tierPriority - b.tierPriority || a.used - b.used || b.triangles - a.triangles);
    const chosen = [];
    for (const item of evictable) {
        if (total <= cap) break;
        chosen.push(item);
        total -= item.triangles;
    }
    return chosen;
}

// Plans which custom 3D models should be drawn and at which LOD level (DRAWN_MODEL_LEVELS)
// around the player's local (x, z, optional y) position within a hard triangle budget.
// Reserves budget for foreground 'fine' buildings so dense city centers (hundreds of
// distant landmarks) can never starve buildings right in front of the player into 'far',
// and accounts for 3D altitude so airborne views do not burn 'fine' budget on roofs
// 200+ m directly beneath the aircraft while starving the visible skyline.
export function planBakedModels({
    models,
    playerX,
    playerZ,
    playerY = null,
    camFwdX = null,
    camFwdZ = null,
    maxRangeM = 1100,
    closeRangeM = 45,
    fineRangeM = 135,
    coarseRangeM = 380,
    farRangeM = 700,
    shadowRangeM = MODEL_SHADOW_RANGE_M,
    budgetTriangles = DEFAULT_MODEL_TRIANGLE_BUDGET,
    shellPolicyForModel = null,
}) {
    const hasView = Number.isFinite(camFwdX) && Number.isFinite(camFwdZ);
    const hasPlayerY = Number.isFinite(playerY);
    let minAgl = Infinity;
    const candidates = [];
    for (const m of models || []) {
        const dx = m.sceneX - playerX;
        const dz = m.sceneZ - playerZ;
        const groundM = Number.isFinite(m.groundM) ? m.groundM : null;
        const dy = (hasPlayerY && groundM != null) ? Math.max(0, playerY - groundM) : 0;
        const horizDist = Math.hypot(dx, dz);
        if (hasPlayerY && groundM != null && horizDist < 300 && dy < minAgl) minAgl = dy;
        const centerDist = Math.hypot(horizDist, dy);
        const radiusM = Number(m.radiusM) || 0;
        const edgeDist = Math.max(0, centerDist - radiusM);
        const effectiveMaxRange = dy > 100 ? Math.max(maxRangeM, 1400) : maxRangeM;
        if (edgeDist > effectiveMaxRange) continue;
        const shellPolicy = shellPolicyForModel ? shellPolicyForModel(m, edgeDist) : null;
        if (shellPolicy === 'skip' || (shellPolicy === 'wait' && !m.drawn)) continue;
        // Gently prioritize models in the camera's forward cone, keep major wide
        // or high-detail monuments (cathedrals, towers, complexes) admitted, and
        // apply retention hysteresis so orbiting an area does not blink models out.
        let sortDist = edgeDist;
        if (hasView && horizDist > 1) {
            const dot = (dx * camFwdX + dz * camFwdZ) / horizDist;
            if (dot > 0.25) sortDist = Math.max(0, sortDist - (dy > 100 ? 110 : 22) * dot);
            else if (dot < -0.25) sortDist += (dy > 100 ? 110 : 22) * (-dot);
        }
        const tris = Number(m.triangles) || 0;
        const prominenceBonus = (radiusM > 32 ? Math.min(180, (radiusM - 32) * 3.5) : 0)
            + (tris >= 60_000 ? Math.min(140, (tris - 60_000) / 800) : 0);
        if (prominenceBonus > 0) {
            sortDist = Math.max(0, sortDist - Math.min(240, prominenceBonus));
        }
        if (m.drawn) {
            sortDist = Math.max(0, sortDist - 45);
        } else if (m.levels && DRAWN_MODEL_LEVELS.some(level => m.levels[level])) {
            sortDist = Math.max(0, sortDist - 20);
        }
        candidates.push({ model: m, edgeDist, centerDist, sortDist, shellPolicy });
    }
    candidates.sort((a, b) => a.sortDist - b.sortDist || a.edgeDist - b.edgeDist);

    const airborne = Number.isFinite(minAgl) && minAgl > 90;
    // 1. Every model stands at its lightest level before any gets detail: one left out leaves its lot bare. A model whose
    // own stand-in block is on screen costs nothing yet, so it waits for its real detail below. The share is capped, so
    // that a dense horizon cannot take what the buildings in front of the walker need: half of the budget where the
    // silhouettes are light, 28 % for a list whose buildings have nothing lighter than 'far', more for either from the air.
    const planned = [];
    const deferred = [];
    let usedTris = 0;
    for (const c of candidates) {
        const near = planned.length === 0 || c.edgeDist <= fineRangeM;
        if (c.shellPolicy === 'direct-coarse' && !near) {
            planned.push({ model: c.model, edgeDist: c.edgeDist, sortDist: c.sortDist, level: null, tris: 0, shellPolicy: c.shellPolicy });
            continue;
        }
        const level = lightestModelLevel(c.model);
        const tris = estimateLevelTriangles(c.model, level, 0.14);
        const cap = Math.round(budgetTriangles * (near ? 1 : airborne ? 0.58 : level === 'far' && !c.model.civil ? 0.28 : 0.5));
        if (usedTris + tris <= cap || planned.length === 0) {
            usedTris += tris;
            planned.push({ model: c.model, edgeDist: c.edgeDist, sortDist: c.sortDist, level, tris, shellPolicy: c.shellPolicy });
        } else {
            deferred.push({ ...c, level, tris });
        }
    }

    // 2. Detail, nearest first, each level only as far as it can be told from the next lighter one: full detail right
    // around the walker, 'far' as far as models cast shadows (lighter ones cast none), 'near' (3.5 cm off) for the rest
    // of the foreground or full detail where a model has no 'near', 'coarse' to the middle distance. What is left
    // sharpens the foreground to full detail, then the silhouettes.
    for (const [passLevel, rangeM, passRatio] of [
        ['fine', closeRangeM, 1.0],
        ['far', shadowRangeM, 0.14],
        ['near', fineRangeM, 0.6],
        ['coarse', coarseRangeM, 0.24],
        ['fine', fineRangeM, 1.0],
        ['far', farRangeM, 0.14],
        ['distant', Infinity, 0.14],
    ]) {
        for (const item of planned) {
            if (item.edgeDist > rangeM) continue;
            const level = passLevel === 'near' && !hasModelLevel(item.model, 'near') ? 'fine' : passLevel;
            const fallbackRatio = level === passLevel ? passRatio : 1.0;
            const rank = DRAWN_MODEL_LEVELS.indexOf(level);
            if (!item.level && rank < DRAWN_MODEL_LEVELS.indexOf('coarse')) continue; // its block does as well
            if (DRAWN_MODEL_LEVELS.indexOf(item.level) >= rank || !hasModelLevel(item.model, level)) continue;
            const tris = Math.max(item.tris, estimateLevelTriangles(item.model, level, fallbackRatio));
            if (usedTris + tris - item.tris > budgetTriangles) continue;
            usedTris += tris - item.tris;
            item.level = level;
            item.tris = tris;
        }
    }

    // 3. The silhouettes the capped share had no room for, while the budget lasts.
    for (const c of deferred) {
        if (usedTris + c.tris > budgetTriangles) continue;
        usedTris += c.tris;
        planned.push({ model: c.model, edgeDist: c.edgeDist, sortDist: c.sortDist, level: c.level, tris: c.tris, shellPolicy: c.shellPolicy });
    }

    // A model still without a level leaves its place to its block.
    return planned.filter(item => item.level);
}
