// Pure decoder, placement math, LOD planner, and collision builder for LMD1
// custom 3D building models. Zero DOM or Three.js dependencies so it runs
// cleanly in Node tests, the offline baker, and the Web Worker.

import { geoToLocal } from './math.js';
import { buildBakedTileSpatialIndex, createBakedTileCollision, seedOfId } from './baked-city-tile.js';

export const LMD1_MAGIC = 0x31444d4c; // 'LMD1' little-endian
export const MODEL_LEVELS = Object.freeze(['far', 'coarse', 'fine']);
export const DEFAULT_MODEL_TRIANGLE_BUDGET = 1_200_000;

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
        const pts = [[ax, az], [bx, bz], [cx, cz]];
        let best = null;
        let bestLenSq = 0;
        for (const [p, q] of [[pts[0], pts[1]], [pts[1], pts[2]], [pts[2], pts[0]]]) {
            const lsq = (q[0] - p[0]) ** 2 + (q[1] - p[1]) ** 2;
            if (lsq > bestLenSq) { bestLenSq = lsq; best = [p, q]; }
        }
        if (!best || bestLenSq < 0.25) continue;
        const [p, q] = best;
        const qx0 = Math.round(p[0] * 2); const qz0 = Math.round(p[1] * 2);
        const qx1 = Math.round(q[0] * 2); const qz1 = Math.round(q[1] * 2);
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
                    ax: p[0], az: p[1], bx: q[0], bz: q[1],
                    baseY, topY, nx: Number.NaN, nz: Number.NaN,
                });
            }
        } else {
            // DoubleSide landmark shells can have inward normals; omit normal so walker slides from either side.
            // Keep disjoint vertical intervals separate so an under-deck bridge pier and an
            // overhead portal tie beam never fuse into a wall across the carriageway.
            edgeMap.set(key, [{
                ax: p[0], az: p[1], bx: q[0], bz: q[1],
                baseY, topY, nx: Number.NaN, nz: Number.NaN,
            }]);
        }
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

function estimateLevelTriangles(model, level, fallbackRatio) {
    const known = model?.levels?.[level]?.triangles ?? model?.levelTriangles?.[level];
    if (Number.isFinite(known) && known > 0) return known;
    return Math.max(50, Math.round((model?.triangles || 1000) * fallbackRatio));
}

// Plans which custom 3D models should be drawn and at which LOD level (far/coarse/fine)
// around the player's local (x, z) position within a hard triangle budget.
// Reserves budget for foreground 'fine' buildings so dense city centers (hundreds of
// distant landmarks) can never starve buildings right in front of the player into 'far'.
export function planBakedModels({
    models,
    playerX,
    playerZ,
    camFwdX = null,
    camFwdZ = null,
    maxRangeM = 1100,
    fineRangeM = 135,
    coarseRangeM = 380,
    budgetTriangles = DEFAULT_MODEL_TRIANGLE_BUDGET,
}) {
    const hasView = Number.isFinite(camFwdX) && Number.isFinite(camFwdZ);
    const candidates = [];
    for (const m of models || []) {
        const dx = m.sceneX - playerX;
        const dz = m.sceneZ - playerZ;
        const centerDist = Math.hypot(dx, dz);
        const edgeDist = Math.max(0, centerDist - (m.radiusM || 0));
        if (edgeDist > maxRangeM) continue;
        // Gently prioritize models in the camera's forward cone when competing for budget.
        let sortDist = edgeDist;
        if (hasView && centerDist > 1) {
            const dot = (dx * camFwdX + dz * camFwdZ) / centerDist;
            if (dot > 0.25) sortDist = Math.max(0, edgeDist - 22 * dot);
            else if (dot < -0.25) sortDist = edgeDist + 22 * (-dot);
        }
        candidates.push({ model: m, edgeDist, centerDist, sortDist });
    }
    candidates.sort((a, b) => a.sortDist - b.sortDist || a.edgeDist - b.edgeDist);

    // Phase 1: grant lightweight 'far' silhouettes up to a capped base share (28% of budget)
    // while always admitting immediate foreground models so distant landmarks never eat the
    // whole triangle budget before close-up upgrades run.
    const farBaseCap = Math.round(budgetTriangles * 0.28);
    const planned = [];
    const deferred = [];
    let usedTris = 0;
    for (const c of candidates) {
        const farTris = estimateLevelTriangles(c.model, 'far', 0.14);
        const mustAdmit = planned.length === 0 || c.edgeDist <= fineRangeM;
        if (mustAdmit ? (usedTris + farTris <= budgetTriangles || planned.length === 0) : (usedTris + farTris <= farBaseCap)) {
            usedTris += farTris;
            planned.push({ model: c.model, edgeDist: c.edgeDist, sortDist: c.sortDist, level: 'far', tris: farTris });
        } else {
            deferred.push(c);
        }
    }

    // Phase 2: prioritize crisp 'fine' detail for buildings immediately around the walker
    // before spending triangle budget on mid-distance 'coarse' upgrades.
    for (const [targetLevel, rangeLimit, fallbackRatio] of [
        ['fine', fineRangeM, 1.0],
        ['coarse', coarseRangeM, 0.24],
    ]) {
        for (const item of planned) {
            if (item.level === 'fine' || item.edgeDist > rangeLimit) continue;
            const targetTris = Math.max(item.tris, estimateLevelTriangles(item.model, targetLevel, fallbackRatio));
            const delta = Math.max(0, targetTris - item.tris);
            if (usedTris + delta > budgetTriangles) continue;
            usedTris += delta;
            item.level = targetLevel;
            item.tris = targetTris;
        }
    }

    // Phase 3: fill any leftover budget with additional distant 'far' silhouettes.
    for (const c of deferred) {
        const farTris = estimateLevelTriangles(c.model, 'far', 0.14);
        if (usedTris + farTris > budgetTriangles) continue;
        usedTris += farTris;
        planned.push({ model: c.model, edgeDist: c.edgeDist, sortDist: c.sortDist, level: 'far', tris: farTris });
    }

    return planned;
}
