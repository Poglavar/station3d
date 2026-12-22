// Streaming runtime layer for pre-baked S3T1 city tiles. Decodes quantized binary
// tiles in a Web Worker, renders all buildings with one shared GPU facade shader,
// and serves O(1) terrain support plus building roof/wall collision to Station3D.

import * as THREE from 'three';
import { getWorldProvider } from '../core/api.js';
import {
    createBakedTileCollision,
    lonLatToTile,
    sampleTileHeightGrid,
    tileBoundsGeo,
} from '../core/baked-city-tile.js';
import {
    buildLandmarkCollision,
    DEFAULT_MODEL_TRIANGLE_BUDGET,
    MODEL_LEVELS,
    planBakedModels,
} from '../core/baked-landmark-model.js';
import { createBakedCityMaterials } from '../core/baked-facade-material.js';
import { geoToLocal, localToGeo } from '../core/math.js';
import { markInspectionLayer } from '../core/scene-inspection.js';
import { scene } from '../scene/setup.js';
import { getCurrentHour, getSunDirection, isSceneNight } from '../scene/sky.js';

const DEFAULT_STREAM_RADIUS = 2; // 5x5 z16 tiles (~2.1 km x 2.1 km)
const DEFAULT_KEEP_RADIUS = 3;
const MAX_CONCURRENT_FETCHES = 6;
const MAX_CONCURRENT_MODEL_FETCHES = 6;
const MAX_UPLOADS_PER_FRAME = 2;
const MAX_MODEL_UPLOADS_PER_FRAME = 2;
const MODEL_KEEP_MULTIPLIER = 4;
const TREE_TONE_COLORS = [
    new THREE.Color(0x4b7740),
    new THREE.Color(0x5a8849),
    new THREE.Color(0x3f6938),
    new THREE.Color(0x699453),
];
const CONIFER_TONE_COLORS = [
    new THREE.Color(0x2f5436),
    new THREE.Color(0x386140),
    new THREE.Color(0x27472d),
    new THREE.Color(0x406c47),
];

let active = null;

function tileKey(z, x, y) {
    return `${z}/${x}/${y}`;
}

export function getBakedTilesConfig() {
    const cfg = getWorldProvider()?.worldProfile?.bakedTiles || null;
    if (!cfg || typeof cfg !== 'object' || !cfg.manifestUrl) return null;
    return cfg;
}

export function isBakedCityActive() {
    return active !== null;
}

function createWorkerDecoder() {
    let worker = null;
    let sequence = 0;
    const jobs = new Map();
    const stop = (error) => {
        worker?.terminate();
        worker = null;
        for (const pending of jobs.values()) pending.reject(error);
        jobs.clear();
    };
    const decode = (buffer, signal, extra = {}) => {
        if (!worker) {
            const url = globalThis.__station3DAssetConfig?.bakedCityWorkerUrl
                || new URL('../workers/baked-city-worker.js', import.meta.url);
            worker = new Worker(url, { type: 'module' });
            worker.onmessage = ({ data: { job, decoded, error } }) => {
                const pending = jobs.get(job);
                if (!pending) return;
                jobs.delete(job);
                if (error) pending.reject(new Error(error));
                else pending.resolve(decoded);
            };
            worker.onerror = worker.onmessageerror = () => stop(new Error('Baked city worker failed'));
        }
        const job = ++sequence;
        return new Promise((resolve, reject) => {
            const onAbort = () => {
                jobs.delete(job);
                reject(signal?.reason || new Error('Aborted'));
            };
            if (signal?.aborted) { onAbort(); return; }
            signal?.addEventListener('abort', onAbort, { once: true });
            jobs.set(job, {
                resolve: (value) => { signal?.removeEventListener('abort', onAbort); resolve(value); },
                reject: (err) => { signal?.removeEventListener('abort', onAbort); reject(err); },
            });
            worker.postMessage({ job, buffer, ...extra }, [buffer]);
        });
    };
    return { decode, stop };
}

function createSharedPropGeometries() {
    const trunkGeo = new THREE.CylinderGeometry(0.14, 0.22, 1, 6);
    trunkGeo.translate(0, 0.5, 0);
    const crownGeo = new THREE.IcosahedronGeometry(1, 1);
    const coniferGeo = new THREE.ConeGeometry(1, 1, 7);
    coniferGeo.translate(0, 0.5, 0);

    // Sleek 6.4 m streetlamp post + 1.3 m arm pointing along +X (over the carriageway).
    const post = new THREE.CylinderGeometry(0.06, 0.11, 6.4, 6);
    post.translate(0, 3.2, 0);
    const arm = new THREE.BoxGeometry(1.35, 0.08, 0.08);
    arm.translate(0.65, 6.32, 0);
    const poleGeo = mergeSimpleGeometries([post, arm]);
    post.dispose();
    arm.dispose();

    const bulbGeo = new THREE.BoxGeometry(0.42, 0.12, 0.22);
    bulbGeo.translate(1.25, 6.24, 0);

    const haloGeo = new THREE.PlaneGeometry(11, 11);
    haloGeo.rotateX(-Math.PI / 2);
    haloGeo.translate(1.25, 0.18, 0);

    return {
        trunkGeo,
        crownGeo,
        coniferGeo,
        poleGeo,
        bulbGeo,
        haloGeo,
        dispose() {
            trunkGeo.dispose();
            crownGeo.dispose();
            coniferGeo.dispose();
            poleGeo.dispose();
            bulbGeo.dispose();
            haloGeo.dispose();
        },
    };
}

function mergeSimpleGeometries(geos) {
    let totalVerts = 0;
    let totalIdx = 0;
    for (const g of geos) {
        totalVerts += g.attributes.position.count;
        totalIdx += g.index ? g.index.count : g.attributes.position.count;
    }
    const pos = new Float32Array(totalVerts * 3);
    const norm = new Float32Array(totalVerts * 3);
    const idx = new Uint16Array(totalIdx);
    let vOff = 0;
    let iOff = 0;
    for (const g of geos) {
        const p = g.attributes.position.array;
        const n = g.attributes.normal.array;
        pos.set(p, vOff * 3);
        norm.set(n, vOff * 3);
        if (g.index) {
            const gi = g.index.array;
            for (let i = 0; i < gi.length; i += 1) idx[iOff + i] = gi[i] + vOff;
            iOff += gi.length;
        } else {
            const c = g.attributes.position.count;
            for (let i = 0; i < c; i += 1) idx[iOff + i] = i + vOff;
            iOff += c;
        }
        vOff += g.attributes.position.count;
    }
    const merged = new THREE.BufferGeometry();
    merged.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    merged.setAttribute('normal', new THREE.BufferAttribute(norm, 3));
    merged.setIndex(new THREE.BufferAttribute(idx, 1));
    return merged;
}

function buildTileGroup(decoded, offsetX, offsetZ, materials, propGeos) {
    const group = new THREE.Group();
    group.name = `BakedTile:${tileKey(decoded.tile.z, decoded.tile.x, decoded.tile.y)}`;
    group.position.set(offsetX, 0, offsetZ);
    group.matrixAutoUpdate = false;
    group.updateMatrix();
    const ownedGeometries = [];
    let lampHaloMesh = null;

    for (const surface of decoded.surfaces || []) {
        const mat = materials.surfaces[surface.kind] || materials.surfaces.terrain;
        const geo = new THREE.BufferGeometry();
        geo.setAttribute('position', new THREE.BufferAttribute(surface.positions, 3));
        geo.setAttribute('normal', new THREE.BufferAttribute(surface.normals, 3));
        geo.setIndex(new THREE.BufferAttribute(surface.indices, 1));
        geo.computeBoundingSphere();
        ownedGeometries.push(geo);

        const mesh = new THREE.Mesh(geo, mat);
        mesh.name = `BakedSurface:${surface.kind}`;
        mesh.receiveShadow = true;
        mesh.castShadow = false;
        mesh.matrixAutoUpdate = false;
        mesh.updateMatrix();
        group.add(mesh);
    }

    if (decoded.buildings) {
        const b = decoded.buildings;
        const geo = new THREE.BufferGeometry();
        geo.setAttribute('position', new THREE.BufferAttribute(b.positions, 3));
        geo.setAttribute('normal', new THREE.BufferAttribute(b.normals, 3));
        geo.setAttribute('aBakedWall', new THREE.BufferAttribute(b.wall, 4));
        geo.setAttribute('aBakedStyle', new THREE.BufferAttribute(b.style, 4));
        geo.setIndex(new THREE.BufferAttribute(b.indices, 1));
        geo.computeBoundingSphere();
        ownedGeometries.push(geo);

        const mesh = new THREE.Mesh(geo, materials.building);
        mesh.name = 'BakedBuildings';
        mesh.castShadow = true;
        mesh.receiveShadow = true;
        mesh.matrixAutoUpdate = false;
        mesh.updateMatrix();
        group.add(mesh);
    }

    const trees = decoded.trees;
    const treeCount = trees ? Math.floor(trees.length / 6) : 0;
    if (treeCount > 0) {
        const broadleaf = [];
        const conifers = [];
        for (let i = 0; i < treeCount; i += 1) {
            const kindAndTone = Math.round(trees[i * 6 + 5]);
            if (kindAndTone >= 4) conifers.push(i);
            else broadleaf.push(i);
        }
        const dummy = new THREE.Matrix4();
        const pos = new THREE.Vector3();
        const quat = new THREE.Quaternion();
        const scale = new THREE.Vector3();

        const trunks = new THREE.InstancedMesh(propGeos.trunkGeo, materials.treeTrunk, treeCount);
        trunks.name = 'BakedTreeTrunks';
        trunks.castShadow = false;
        trunks.receiveShadow = true;
        trunks.matrixAutoUpdate = false;
        for (let i = 0; i < treeCount; i += 1) {
            const off = i * 6;
            const h = trees[off + 3];
            const trunkH = h * 0.42;
            const trunkR = Math.max(0.45, Math.min(2.2, h * 0.08));
            pos.set(trees[off], trees[off + 1], trees[off + 2]);
            scale.set(trunkR, trunkH, trunkR);
            dummy.compose(pos, quat, scale);
            trunks.setMatrixAt(i, dummy);
        }
        trunks.instanceMatrix.needsUpdate = true;
        trunks.computeBoundingSphere();
        trunks.updateMatrix();
        group.add(trunks);

        if (broadleaf.length > 0) {
            const crowns = new THREE.InstancedMesh(propGeos.crownGeo, materials.treeCrown, broadleaf.length);
            crowns.name = 'BakedTreeCrowns';
            crowns.castShadow = true;
            crowns.receiveShadow = true;
            crowns.matrixAutoUpdate = false;
            for (let k = 0; k < broadleaf.length; k += 1) {
                const off = broadleaf[k] * 6;
                const h = trees[off + 3];
                const r = trees[off + 4];
                const tone = Math.round(trees[off + 5]) % TREE_TONE_COLORS.length;
                pos.set(trees[off], trees[off + 1] + h * 0.64, trees[off + 2]);
                scale.set(r, h * 0.38, r);
                dummy.compose(pos, quat, scale);
                crowns.setMatrixAt(k, dummy);
                crowns.setColorAt(k, TREE_TONE_COLORS[tone]);
            }
            crowns.instanceMatrix.needsUpdate = true;
            if (crowns.instanceColor) crowns.instanceColor.needsUpdate = true;
            crowns.computeBoundingSphere();
            crowns.updateMatrix();
            group.add(crowns);
        }

        if (conifers.length > 0) {
            const cones = new THREE.InstancedMesh(propGeos.coniferGeo, materials.treeCrown, conifers.length);
            cones.name = 'BakedConiferCrowns';
            cones.castShadow = true;
            cones.receiveShadow = true;
            cones.matrixAutoUpdate = false;
            for (let k = 0; k < conifers.length; k += 1) {
                const off = conifers[k] * 6;
                const h = trees[off + 3];
                const r = trees[off + 4] * 0.85;
                const tone = (Math.round(trees[off + 5]) - 4) % CONIFER_TONE_COLORS.length;
                pos.set(trees[off], trees[off + 1] + h * 0.22, trees[off + 2]);
                scale.set(r, h * 0.78, r);
                dummy.compose(pos, quat, scale);
                cones.setMatrixAt(k, dummy);
                cones.setColorAt(k, CONIFER_TONE_COLORS[Math.max(0, tone)]);
            }
            cones.instanceMatrix.needsUpdate = true;
            if (cones.instanceColor) cones.instanceColor.needsUpdate = true;
            cones.computeBoundingSphere();
            cones.updateMatrix();
            group.add(cones);
        }
    }

    const lamps = decoded.lamps;
    const lampCount = lamps ? Math.floor(lamps.length / 4) : 0;
    if (lampCount > 0) {
        const dummy = new THREE.Matrix4();
        const pos = new THREE.Vector3();
        const quat = new THREE.Quaternion();
        const upAxis = new THREE.Vector3(0, 1, 0);
        const scale = new THREE.Vector3(1, 1, 1);

        const poles = new THREE.InstancedMesh(propGeos.poleGeo, materials.lampPole, lampCount);
        poles.name = 'BakedLampPoles';
        poles.castShadow = false;
        poles.receiveShadow = true;
        poles.matrixAutoUpdate = false;

        const bulbs = new THREE.InstancedMesh(propGeos.bulbGeo, materials.lampBulb, lampCount);
        bulbs.name = 'BakedLampBulbs';
        bulbs.castShadow = false;
        bulbs.receiveShadow = false;
        bulbs.matrixAutoUpdate = false;

        const halos = new THREE.InstancedMesh(propGeos.haloGeo, materials.lampHalo, lampCount);
        halos.name = 'BakedLampHalos';
        halos.castShadow = false;
        halos.receiveShadow = false;
        halos.visible = materials.facadeUniforms.uBakedNight.value > 0.01;
        halos.matrixAutoUpdate = false;

        for (let i = 0; i < lampCount; i += 1) {
            const off = i * 4;
            pos.set(lamps[off], lamps[off + 1], lamps[off + 2]);
            quat.setFromAxisAngle(upAxis, lamps[off + 3]);
            dummy.compose(pos, quat, scale);
            poles.setMatrixAt(i, dummy);
            bulbs.setMatrixAt(i, dummy);
            halos.setMatrixAt(i, dummy);
        }
        poles.instanceMatrix.needsUpdate = true;
        bulbs.instanceMatrix.needsUpdate = true;
        halos.instanceMatrix.needsUpdate = true;
        poles.computeBoundingSphere();
        bulbs.computeBoundingSphere();
        halos.computeBoundingSphere();
        poles.updateMatrix();
        bulbs.updateMatrix();
        halos.updateMatrix();
        group.add(poles, bulbs, halos);
        lampHaloMesh = halos;
    }

    return { group, ownedGeometries, lampHaloMesh };
}

function disposeTileEntry(entry) {
    entry.group.parent?.remove(entry.group);
    for (const geo of entry.ownedGeometries) geo.dispose();
}

function resolveTileUrl(state, z, x, y) {
    const template = state.tileUrlTemplate
        .replace('{z}', String(z))
        .replace('{x}', String(x))
        .replace('{y}', String(y));
    return new URL(template, state.manifestBaseUrl).href;
}

function findEntryAtLocal(state, x, z) {
    if (!state) return null;
    for (const entry of state.resident.values()) {
        const lx = x - entry.offsetX;
        const lz = z - entry.offsetZ;
        if (lx >= -0.5 && lx <= entry.decoded.spanX + 0.5
            && lz >= -0.5 && lz <= entry.decoded.spanZ + 0.5) {
            return { entry, lx, lz };
        }
    }
    return null;
}

export function bakedCityTerrainHeightAtLocal(x, z) {
    const hit = findEntryAtLocal(active, x, z);
    if (!hit) return null;
    return sampleTileHeightGrid(hit.entry.decoded, hit.lx, hit.lz);
}

export function bakedCitySupportYAtLocal(x, z, { maxY = Infinity, drivableOnly = false } = {}) {
    const hit = findEntryAtLocal(active, x, z);
    const groundY = hit ? sampleTileHeightGrid(hit.entry.decoded, hit.lx, hit.lz) : null;
    // Surface roads sit slightly above the terrain grid (0.13 m lift).
    let best = Number.isFinite(groundY) ? groundY + 0.13 : -Infinity;
    if (!drivableOnly) {
        if (hit) {
            const roofY = hit.entry.collision.roofYAt(x, z, maxY);
            if (Number.isFinite(roofY) && roofY > best && roofY <= maxY) best = roofY;
        }
        if (active?.models?.length) {
            for (const m of active.models) {
                if (!m.collision) continue;
                const r = (m.radiusM || 60) + 12;
                if (Math.abs(x - m.sceneX) > r || Math.abs(z - m.sceneZ) > r) continue;
                const lmRoofY = m.collision.roofYAt(x, z, maxY);
                if (Number.isFinite(lmRoofY) && lmRoofY > best && lmRoofY <= maxY) best = lmRoofY;
            }
        }
    }
    return best > -Infinity ? best : null;
}

export function bakedCitySpawnYAtLocal(x, z) {
    const y = bakedCityTerrainHeightAtLocal(x, z);
    return Number.isFinite(y) ? y + 0.14 : null;
}

export function bakedCityBuildingFootprintsNear(x, z, radiusM, verticalRange = null) {
    if (!active) return [];
    const out = [];
    for (const entry of active.resident.values()) {
        if (x + radiusM < entry.offsetX - 30 || x - radiusM > entry.offsetX + entry.decoded.spanX + 30) continue;
        if (z + radiusM < entry.offsetZ - 30 || z - radiusM > entry.offsetZ + entry.decoded.spanZ + 30) continue;
        const res = entry.collision.wallsNear(x, z, radiusM, verticalRange, entry.key);
        if (res.length) out.push(...res);
    }
    for (const m of active.models || []) {
        if (!m.collision) continue;
        const reach = (m.radiusM || 60) + radiusM + 10;
        if (Math.abs(x - m.sceneX) > reach || Math.abs(z - m.sceneZ) > reach) continue;
        const res = m.collision.wallsNear(x, z, radiusM, verticalRange, `model:${m.id}`);
        if (res.length) out.push(...res);
    }
    return out;
}

export function bakedCityBuildingColliderSpecsNear(x, z, radiusM, maxColliders = 64, options = {}) {
    const footprints = bakedCityBuildingFootprintsNear(x, z, radiusM, {
        minY: options.minY ?? -Infinity,
        maxY: options.maxY ?? Infinity,
    });
    const specs = [];
    const halfThick = Math.max(0.05, Number(options.wallThicknessM) || 0.45) * 0.5;
    for (const fp of footprints) {
        for (const s of fp.segments) {
            const mx = (s.ax + s.bx) * 0.5;
            const mz = (s.az + s.bz) * 0.5;
            const distSq = (mx - x) ** 2 + (mz - z) ** 2;
            const len = Math.hypot(s.bx - s.ax, s.bz - s.az);
            const h = Math.max(0.5, s.topY - s.baseY);
            specs.push({
                id: `baked:${fp.objectId}:${specs.length}`,
                kind: 'building',
                x: mx,
                y: s.baseY + h * 0.5,
                z: mz,
                halfX: len * 0.5,
                halfY: h * 0.5,
                halfZ: halfThick,
                yaw: -Math.atan2(s.bz - s.az, s.bx - s.ax),
                distanceSq: distSq,
                destructive: false,
            });
        }
    }
    specs.sort((a, b) => a.distanceSq - b.distanceSq);
    return specs.slice(0, maxColliders);
}

export function bakedCityStats() {
    if (!active) return null;
    let modelsDrawn = 0;
    let modelsFine = 0;
    let modelsCoarse = 0;
    let modelsFar = 0;
    let modelTriangles = 0;
    for (const m of active.models || []) {
        if (!m.drawn) continue;
        modelsDrawn += 1;
        if (m.drawn === 'fine') modelsFine += 1;
        else if (m.drawn === 'coarse') modelsCoarse += 1;
        else modelsFar += 1;
        modelTriangles += m.levels[m.drawn]?.triangles || 0;
    }
    return {
        residentTiles: active.resident.size,
        inFlight: active.inFlight.size,
        queuedUploads: active.uploadQueue.length,
        manifestTiles: active.availableKeys ? active.availableKeys.size : null,
        manifestModels: active.models?.length || 0,
        modelsDrawn,
        modelsFine,
        modelsCoarse,
        modelsFar,
        modelTriangles,
        modelsInFlight: active.modelInFlight?.size || 0,
        totalBytesDownloaded: active.totalBytesDownloaded,
        initialRevealMs: active.initialRevealMs,
    };
}

function createTerrainReferenceAdapter() {
    return Object.freeze({
        sceneYAtLocal: (x, z) => bakedCityTerrainHeightAtLocal(x, z),
        evidenceSceneYAtLocal: (x, z) => bakedCityTerrainHeightAtLocal(x, z),
        heightAtLocal: (x, z) => bakedCityTerrainHeightAtLocal(x, z),
    });
}

function publishDecodedTile(state, key, decoded) {
    if (active !== state) return;
    const offset = geoToLocal(decoded.originLon, decoded.originLat, state.anchorLon, state.anchorLat);
    const { group, ownedGeometries, lampHaloMesh } = buildTileGroup(
        decoded, offset.x, offset.z, state.materials, state.propGeos,
    );
    state.root.add(group);
    const collision = createBakedTileCollision(decoded, offset.x, offset.z);
    state.resident.set(key, {
        key,
        tile: decoded.tile,
        offsetX: offset.x,
        offsetZ: offset.z,
        decoded,
        group,
        ownedGeometries,
        lampHaloMesh,
        collision,
    });
}

async function fetchAndDecodeTile(state, tile, { immediate = false } = {}) {
    const key = tileKey(tile.z, tile.x, tile.y);
    if (state.resident.has(key) || state.inFlight.has(key) || state.missing.has(key)) return;
    if (state.availableKeys && !state.availableKeys.has(key)) {
        state.missing.add(key);
        return;
    }
    const controller = new AbortController();
    state.inFlight.set(key, controller);
    try {
        const url = resolveTileUrl(state, tile.z, tile.x, tile.y);
        const res = await fetch(url, { signal: controller.signal });
        if (res.status === 404) {
            state.missing.add(key);
            return;
        }
        if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
        const buffer = await res.arrayBuffer();
        state.totalBytesDownloaded += buffer.byteLength;
        const decoded = await state.decoder.decode(buffer, controller.signal);
        if (active !== state || controller.signal.aborted) return;
        if (immediate) {
            publishDecodedTile(state, key, decoded);
        } else {
            state.uploadQueue.push({ key, decoded });
        }
    } catch (error) {
        if (error?.name !== 'AbortError') {
            console.warn(`[baked-city] failed tile ${key}:`, error?.message || error);
        }
    } finally {
        state.inFlight.delete(key);
    }
}

function resolveModelUrl(state, id, level) {
    const template = state.modelUrlTemplate
        .replace('{id}', encodeURIComponent(id))
        .replace('{level}', encodeURIComponent(level));
    return new URL(template, state.manifestBaseUrl).href;
}

function setModelDrawnLevel(record, level) {
    if (record.drawn === level) return;
    if (record.drawn && record.levels[record.drawn]?.mesh) {
        record.levels[record.drawn].mesh.visible = false;
    }
    record.drawn = level;
    if (level && record.levels[level]?.mesh) {
        record.levels[level].mesh.visible = true;
    }
}

function publishDecodedModel(state, record, level, decoded) {
    if (active !== state) return;
    if (record.levels[level]?.mesh) return;
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(decoded.positions, 3));
    geo.setAttribute('color', new THREE.BufferAttribute(decoded.colors, 3, true));
    if (decoded.glass) geo.setAttribute('aBakedGlass', new THREE.BufferAttribute(decoded.glass, 1));
    geo.setIndex(new THREE.BufferAttribute(decoded.indices, 1));
    geo.computeBoundingSphere();

    const material = decoded.glass ? state.materials.landmarkGlazed : state.materials.landmarkOpaque;
    const mesh = new THREE.Mesh(geo, material);
    mesh.name = `BakedModel:${record.id}:${level}`;
    mesh.position.set(decoded.offsetX, 0, decoded.offsetZ);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    mesh.visible = false;
    mesh.matrixAutoUpdate = false;
    mesh.updateMatrix();
    state.modelGroup.add(mesh);

    record.levels[level] = { mesh, geometry: geo, triangles: decoded.triangleCount };
    // Prefer 'coarse' for solid wall/roof collision; fall back to 'far' until 'coarse' arrives.
    if (level === 'coarse' || (!record.collision && level === 'far')) {
        record.collision = buildLandmarkCollision(decoded);
        record.collisionLevel = level;
    }
    const wantedIdx = record.wanted ? MODEL_LEVELS.indexOf(record.wanted) : -1;
    const drawnIdx = record.drawn ? MODEL_LEVELS.indexOf(record.drawn) : -1;
    const arrivedIdx = MODEL_LEVELS.indexOf(level);
    if (wantedIdx >= 0 && arrivedIdx <= wantedIdx && arrivedIdx > drawnIdx) {
        setModelDrawnLevel(record, level);
    }
}

async function fetchAndDecodeModel(state, record, level, { immediate = false } = {}) {
    const reqKey = `${record.id}:${level}`;
    if (record.levels[level] || state.modelInFlight.has(reqKey) || state.modelMissing.has(reqKey)) return;
    const controller = new AbortController();
    state.modelInFlight.set(reqKey, controller);
    try {
        const url = resolveModelUrl(state, record.id, level);
        const res = await fetch(url, { signal: controller.signal });
        if (res.status === 404) {
            state.modelMissing.add(reqKey);
            return;
        }
        if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
        const buffer = await res.arrayBuffer();
        state.totalBytesDownloaded += buffer.byteLength;
        const decoded = await state.decoder.decode(buffer, controller.signal, {
            type: 'model',
            anchorLat: state.anchorLat,
            anchorLon: state.anchorLon,
        });
        if (active !== state || controller.signal.aborted) return;
        if (immediate) {
            publishDecodedModel(state, record, level, decoded);
        } else {
            state.modelUploadQueue.push({ record, level, decoded });
        }
    } catch (error) {
        if (error?.name !== 'AbortError') {
            console.warn(`[baked-city] failed model ${reqKey}:`, error?.message || error);
        }
    } finally {
        state.modelInFlight.delete(reqKey);
    }
}

function trimKeptModels(state) {
    const cap = state.modelBudgetTriangles * MODEL_KEEP_MULTIPLIER;
    let total = 0;
    const evictable = [];
    for (const m of state.models) {
        for (const level of MODEL_LEVELS) {
            const slot = m.levels[level];
            if (!slot) continue;
            total += slot.triangles;
            if (m.drawn !== level) evictable.push({ record: m, level, used: m.used, triangles: slot.triangles });
        }
    }
    if (total <= cap) return;
    evictable.sort((a, b) => a.used - b.used);
    for (const item of evictable) {
        if (total <= cap) break;
        const slot = item.record.levels[item.level];
        if (!slot) continue;
        slot.mesh.parent?.remove(slot.mesh);
        slot.geometry.dispose();
        item.record.levels[item.level] = null;
        total -= item.triangles;
    }
}

function pumpModels(state, playerX, playerZ) {
    if (!state.models.length || !state.modelUrlTemplate) return;
    state.modelClock += 1;
    const planned = planBakedModels({
        models: state.models,
        playerX,
        playerZ,
        budgetTriangles: state.modelBudgetTriangles,
    });
    const wantedIds = new Set();
    const fetchBuckets = [[], [], []]; // far, coarse, fine

    for (const entry of planned) {
        const record = entry.model;
        wantedIds.add(record.id);
        record.used = state.modelClock;
        record.wanted = entry.level;
        const targetRank = MODEL_LEVELS.indexOf(entry.level);
        // Display the highest already-loaded level up to targetRank
        let bestLoaded = null;
        for (let r = targetRank; r >= 0; r -= 1) {
            if (record.levels[MODEL_LEVELS[r]]) {
                bestLoaded = MODEL_LEVELS[r];
                break;
            }
        }
        setModelDrawnLevel(record, bestLoaded);
        // Queue missing levels (far first across all models, then coarse, then fine)
        for (let r = 0; r <= targetRank; r += 1) {
            const lvl = MODEL_LEVELS[r];
            const reqKey = `${record.id}:${lvl}`;
            if (!record.levels[lvl] && !state.modelInFlight.has(reqKey) && !state.modelMissing.has(reqKey)) {
                fetchBuckets[r].push({ record, level: lvl });
            }
        }
    }

    for (const record of state.models) {
        if (!wantedIds.has(record.id)) {
            record.wanted = null;
            setModelDrawnLevel(record, null);
        }
    }

    const queue = fetchBuckets.flat();
    const slots = Math.max(0, MAX_CONCURRENT_MODEL_FETCHES - state.modelInFlight.size);
    for (let i = 0; i < Math.min(slots, queue.length); i += 1) {
        fetchAndDecodeModel(state, queue[i].record, queue[i].level, { immediate: false });
    }
    trimKeptModels(state);
}

function pumpStreaming(state, lon, lat) {
    const center = lonLatToTile(lon, lat, state.zoom);
    const radius = state.streamRadius;
    const keepRadius = state.keepRadius;

    // Evict tiles outside keepRadius
    for (const [key, entry] of state.resident.entries()) {
        const dx = Math.abs(entry.tile.x - center.x);
        const dy = Math.abs(entry.tile.y - center.y);
        if (dx > keepRadius || dy > keepRadius) {
            disposeTileEntry(entry);
            state.resident.delete(key);
        }
    }

    // Build sorted wanted list (nearest first)
    const wanted = [];
    for (let dy = -radius; dy <= radius; dy += 1) {
        for (let dx = -radius; dx <= radius; dx += 1) {
            const x = center.x + dx;
            const y = center.y + dy;
            const key = tileKey(state.zoom, x, y);
            if (state.resident.has(key) || state.inFlight.has(key) || state.missing.has(key)) continue;
            if (state.availableKeys && !state.availableKeys.has(key)) continue;
            wanted.push({ z: state.zoom, x, y, distSq: dx * dx + dy * dy });
        }
    }
    wanted.sort((a, b) => a.distSq - b.distSq);

    const slots = Math.max(0, MAX_CONCURRENT_FETCHES - state.inFlight.size);
    for (let i = 0; i < Math.min(slots, wanted.length); i += 1) {
        fetchAndDecodeTile(state, wanted[i], { immediate: false });
    }
}

function syncAtmosphere(state) {
    const u = state.materials.facadeUniforms;
    const sunDir = getSunDirection?.();
    if (sunDir) u.uBakedSunDir.value.copy(sunDir).normalize();
    const hour = typeof getCurrentHour === 'function' ? getCurrentHour() : 12;
    const night = isSceneNight?.() === true
        ? 1
        : (hour < 6.5 ? Math.max(0, (6.5 - hour) / 1.5)
            : hour > 19.5 ? Math.min(1, (hour - 19.5) / 1.5) : 0);
    u.uBakedNight.value = night;
    u.uBakedPhase.value = (Math.floor(hour * 60) % 60) * Math.PI / 30;
    const showHalos = night > 0.01;
    if (state.halosVisible !== showHalos) {
        state.halosVisible = showHalos;
        for (const entry of state.resident.values()) {
            if (entry.lampHaloMesh) entry.lampHaloMesh.visible = showHalos;
        }
    }
}

export const bakedCityLayer = {
    async beginSession(ctx) {
        const cfg = getBakedTilesConfig();
        if (!cfg) return;
        this.endSession();
        const startedAt = performance.now();

        const manifestUrl = new URL(cfg.manifestUrl, document.baseURI).href;
        const manifestRes = await fetch(manifestUrl, { signal: ctx.fetchController?.signal });
        if (!manifestRes.ok) throw new Error(`Baked city manifest HTTP ${manifestRes.status}: ${manifestUrl}`);
        const manifest = await manifestRes.json();

        const materials = createBakedCityMaterials();
        const propGeos = createSharedPropGeometries();
        const root = new THREE.Group();
        root.name = 'BakedCityWorld';
        markInspectionLayer(root, {
            id: 'baked-city',
            label: 'Baked city tiles',
            category: 'Baked world',
            source: manifestUrl,
        });
        const modelGroup = new THREE.Group();
        modelGroup.name = 'BakedCityModels';
        root.add(modelGroup);
        scene.add(root);

        const models = (Array.isArray(manifest.models) ? manifest.models : []).map((m) => {
            const pos = geoToLocal(m.lon, m.lat, ctx.anchorLon, ctx.anchorLat);
            return {
                id: String(m.id),
                version: m.version || '',
                lon: m.lon,
                lat: m.lat,
                sceneX: pos.x,
                sceneZ: pos.z,
                radiusM: Number(m.radiusM) || 30,
                triangles: Number(m.triangles) || 1000,
                levelTriangles: m.levelTriangles || {},
                levels: { far: null, coarse: null, fine: null },
                drawn: null,
                wanted: null,
                collision: null,
                collisionLevel: null,
                used: 0,
            };
        });

        const state = {
            anchorLat: ctx.anchorLat,
            anchorLon: ctx.anchorLon,
            zoom: Number(cfg.zoom || manifest.zoom || 16),
            streamRadius: Number(cfg.radius ?? DEFAULT_STREAM_RADIUS),
            keepRadius: Number(cfg.keepRadius ?? DEFAULT_KEEP_RADIUS),
            manifestBaseUrl: new URL('./', manifestUrl).href,
            tileUrlTemplate: cfg.tileUrlTemplate || manifest.tileUrlTemplate || 'tiles/{z}/{x}/{y}.s3t1',
            modelUrlTemplate: cfg.modelUrlTemplate || manifest.modelUrlTemplate || null,
            availableKeys: Array.isArray(manifest.tiles) ? new Set(manifest.tiles) : null,
            root,
            modelGroup,
            materials,
            propGeos,
            halosVisible: null,
            decoder: createWorkerDecoder(),
            resident: new Map(),
            inFlight: new Map(),
            missing: new Set(),
            uploadQueue: [],
            models,
            modelBudgetTriangles: Number(cfg.modelBudgetTriangles) || DEFAULT_MODEL_TRIANGLE_BUDGET,
            modelInFlight: new Map(),
            modelMissing: new Set(),
            modelUploadQueue: [],
            modelClock: 0,
            lastModelPlanX: Infinity,
            lastModelPlanZ: Infinity,
            totalBytesDownloaded: 0,
            initialRevealMs: null,
            lastCenterKey: '',
        };
        active = state;
        ctx.terrain = createTerrainReferenceAdapter();
        if (typeof window !== 'undefined') window.__bakedCityStats = bakedCityStats;

        // Blocking startup fetches ONLY the player's own tile (plus up to 3 touching
        // neighbours) and lightweight 'far' models within 300 m so reveal stays fast.
        const startTile = lonLatToTile(ctx.anchorLon, ctx.anchorLat, state.zoom);
        const startBounds = tileBoundsGeo(state.zoom, startTile.x, startTile.y);
        const midLon = (startBounds.west + startBounds.east) * 0.5;
        const midLat = (startBounds.south + startBounds.north) * 0.5;
        const dx = ctx.anchorLon >= midLon ? 1 : -1;
        const dy = ctx.anchorLat <= midLat ? 1 : -1;
        const initialTiles = [
            startTile,
            { z: state.zoom, x: startTile.x + dx, y: startTile.y },
            { z: state.zoom, x: startTile.x, y: startTile.y + dy },
            { z: state.zoom, x: startTile.x + dx, y: startTile.y + dy },
        ];
        const startupJobs = initialTiles.map(t => fetchAndDecodeTile(state, t, { immediate: true }));
        if (state.modelUrlTemplate && state.models.length > 0) {
            const nearbyModels = planBakedModels({
                models: state.models,
                playerX: 0,
                playerZ: 0,
                maxRangeM: 320,
                budgetTriangles: state.modelBudgetTriangles,
            }).slice(0, 12);
            for (const entry of nearbyModels) {
                entry.model.wanted = entry.level;
                startupJobs.push(fetchAndDecodeModel(state, entry.model, 'far', { immediate: true }));
            }
        }
        await Promise.all(startupJobs);
        if (active !== state) return;
        state.initialRevealMs = Math.round(performance.now() - startedAt);
        syncAtmosphere(state);

        // Kick off surrounding tiles and detailed model LODs asynchronously.
        pumpStreaming(state, ctx.anchorLon, ctx.anchorLat);
        pumpModels(state, 0, 0);
        state.lastModelPlanX = 0;
        state.lastModelPlanZ = 0;
    },

    onFrame(ctx, pose) {
        const state = active;
        if (!state) return;
        syncAtmosphere(state);

        // Upload at most MAX_UPLOADS_PER_FRAME decoded tiles per frame to keep pacing flat.
        let uploaded = 0;
        while (state.uploadQueue.length > 0 && uploaded < MAX_UPLOADS_PER_FRAME) {
            const next = state.uploadQueue.shift();
            if (!state.resident.has(next.key)) {
                publishDecodedTile(state, next.key, next.decoded);
                uploaded += 1;
            }
        }

        // Upload at most MAX_MODEL_UPLOADS_PER_FRAME decoded custom models per frame.
        let modelUploaded = 0;
        while (state.modelUploadQueue.length > 0 && modelUploaded < MAX_MODEL_UPLOADS_PER_FRAME) {
            const next = state.modelUploadQueue.shift();
            publishDecodedModel(state, next.record, next.level, next.decoded);
            modelUploaded += 1;
        }

        const lon = Number.isFinite(pose?.lon)
            ? pose.lon
            : (Number.isFinite(pose?.x) ? localToGeo(pose.x, pose.z, state.anchorLon, state.anchorLat).lon : state.anchorLon);
        const lat = Number.isFinite(pose?.lat)
            ? pose.lat
            : (Number.isFinite(pose?.z) ? localToGeo(pose.x, pose.z, state.anchorLon, state.anchorLat).lat : state.anchorLat);
        const playerPos = geoToLocal(lon, lat, state.anchorLon, state.anchorLat);
        const center = lonLatToTile(lon, lat, state.zoom);
        const centerKey = tileKey(center.z, center.x, center.y);
        if (centerKey !== state.lastCenterKey || (state.inFlight.size < MAX_CONCURRENT_FETCHES && state.uploadQueue.length === 0)) {
            state.lastCenterKey = centerKey;
            pumpStreaming(state, lon, lat);
        }
        const movedM = Math.hypot(playerPos.x - state.lastModelPlanX, playerPos.z - state.lastModelPlanZ);
        if (movedM >= 15 || (state.modelInFlight.size < MAX_CONCURRENT_MODEL_FETCHES && state.modelUploadQueue.length === 0)) {
            state.lastModelPlanX = playerPos.x;
            state.lastModelPlanZ = playerPos.z;
            pumpModels(state, playerPos.x, playerPos.z);
        }
    },

    endSession() {
        const state = active;
        if (!state) return;
        active = null;
        for (const ctrl of state.inFlight.values()) ctrl.abort();
        state.inFlight.clear();
        state.uploadQueue.length = 0;
        for (const ctrl of state.modelInFlight.values()) ctrl.abort();
        state.modelInFlight.clear();
        state.modelUploadQueue.length = 0;
        state.decoder.stop(new Error('Session ended'));
        for (const entry of state.resident.values()) disposeTileEntry(entry);
        state.resident.clear();
        for (const m of state.models) {
            for (const level of MODEL_LEVELS) {
                const slot = m.levels[level];
                if (!slot) continue;
                slot.mesh.parent?.remove(slot.mesh);
                slot.geometry.dispose();
                m.levels[level] = null;
            }
            m.collision = null;
        }
        state.root.parent?.remove(state.root);
        state.materials.dispose();
        state.propGeos.dispose();
    },
};
