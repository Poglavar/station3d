// Streaming runtime layer for pre-baked S3T1 city tiles. Decodes quantized binary
// tiles in a Web Worker, renders all buildings with one shared GPU facade shader,
// and serves O(1) terrain support plus building roof/wall collision to Station3D.

import * as THREE from 'three';
import { getWorldProvider } from '../core/api.js';
import { registerBackgroundActivityReader } from '../core/background-activity.js';
import {
    buildFarGroundLod,
    buildTileMinimapPixels,
    createBakedTileCollision,
    lonLatToTile,
    PROP_KINDS,
    sampleTileHeightGrid,
    tileBoundsGeo,
    tileLocalFrame,
} from '../core/baked-city-tile.js';
import { bakedTilesConfigOf, settledBakedTiles } from '../core/baked-availability.js';
import { SLOW_TILE_MS, fractionalTile, modelFetchLimit, orderBakedTiles, tileFetchLimit } from '../core/baked-tile-order.js';
import {
    buildLandmarkCollision,
    DEFAULT_MODEL_TRIANGLE_BUDGET,
    extractCivilLandmarkCollisionParts,
    MODEL_LEVELS,
    planBakedModels,
    resolveBakedModelUrl,
    selectBestLoadedModelLevel,
    selectModelLevelsToEvict,
    shouldAdoptArrivedModelLevel,
    shouldPrepareModelCollisionInWorker,
} from '../core/baked-landmark-model.js';
import { createBakedCityMaterials } from '../core/baked-facade-material.js';
import { ownReadSnapshot } from '../core/read-snapshot-lifetime.js';
import {
    applyBakedProjectSurfaceCutout,
    clearBakedProjectCutouts,
    setBakedDesignGround,
    isPointInsideBakedProjectCutout,
    updateBakedProjectCutoutsFromRailFormation,
} from '../core/baked-project-cutout.js';
import { getLocation, resolveRegionalLocation } from '../core/locations.js';
import { pedestrianConversationCity } from '../core/pedestrian-conversations.js';
import {
    getLowRiseFacadeStyle,
    getPitchedRoofStyle,
} from '../core/building-architectural-style.js';
import { classifyWayRegime } from '../core/baked-way-regime.js';
import {
    stitchRailRoutes,
    subtractReplacedRailRoutes,
} from '../core/baked-traffic-network.js';
import {
    compileReplacementDecisions,
    extractProjectRailClearanceSamples,
    matchPointTangentToDecisions,
    resolveBakedTileReplacements,
} from '../core/baked-world-replacement.js';
import { ProposalTrackImpactIndex } from '../core/proposal-track-impact.js';
import { getTrackbedHalfWidthMeters } from './tram-trackbed-dimensions.js';
import { getDesignBuildings, getDesignClearance, onDesignGroundDrawn, proposalsReady, recordTrackDemolition, resetTrackDemolitions } from './proposals.js';
import { addDesignBuildings, clearDesignLand, compileDesignClearance, insideRegions } from '../core/baked-design-clearance.js';
import {
    checkVehicleBreakableHits,
    createDebrisPiecesForBreak,
    stepBreakableDebris,
} from '../core/breakable-props.js';
import { playBreakSound } from '../ui/break-sfx.js';
import {
    compileLaneTopologyGeometry,
    decodeLaneTopologyTileBody,
    getLaneTopologyEndpoint,
} from '../core/lane-topology-surface.js';
import { createBakedCityLife } from './baked-city-life.js';
import { getExternalControlledOrParkedVehiclesNear } from './cars.js';
import { buildTunnelMarkerPlates } from './tunnel-marker-plates.js';
import { finiteOrNull, geoToLocal, localToGeo } from '../core/math.js';
import { markInspectionLayer } from '../core/scene-inspection.js';
import { camera, renderer, scene } from '../scene/setup.js';
import { getCurrentHour, getSunDirection, isSceneNight } from '../scene/sky.js';
import { hideGhostVisibilityToggle, updateGhostVisibilityToggle } from '../ui/hud.js';
import { hideCoBoredReplacementNotice, showCoBoredReplacementNotice } from '../ui/replacement-notice.js';

const DEFAULT_STREAM_RADIUS = 2; // 5x5 z16 tiles (~2.1 km x 2.1 km)
const DEFAULT_KEEP_RADIUS = 3;
const MAX_CONCURRENT_MODEL_FETCHES = 6;
const MAX_UPLOADS_PER_FRAME = 1;
const MAX_MODEL_UPLOADS_PER_FRAME = 1;
const MODEL_KEEP_MULTIPLIER_DESKTOP = 12;
const MODEL_KEEP_MULTIPLIER_MOBILE = 5;

function resolveModelKeepMultiplier() {
    if (typeof navigator === 'undefined') return MODEL_KEEP_MULTIPLIER_DESKTOP;
    const mem = Number(navigator.deviceMemory);
    const coarsePointer = typeof window !== 'undefined'
        && typeof window.matchMedia === 'function'
        && window.matchMedia('(pointer: coarse)').matches;
    if ((Number.isFinite(mem) && mem > 0 && mem <= 4) || coarsePointer) {
        return MODEL_KEEP_MULTIPLIER_MOBILE;
    }
    return MODEL_KEEP_MULTIPLIER_DESKTOP;
}
const TREE_LOD_NEAR_M = 150;
const TREE_LOD_FAR_M = 185;
const DETAIL_LOD_NEAR_M = 175;
const DETAIL_LOD_FAR_M = 215;
const DETAIL_LOD_LOOK_NEAR_M = 300;
const DETAIL_LOD_LOOK_FAR_M = 360;
const GROUND_LOD_NEAR_M = 280;
const GROUND_LOD_FAR_M = 340;
const GROUND_LOD_LOOK_NEAR_M = 680;
const GROUND_LOD_LOOK_FAR_M = 760;
const LOOK_LOD_MIN_DOT = 0.35;
const SEA_HORIZON_EXTENT_M = 2800;
const SEA_HORIZON_Y_M = -0.02;
const SEA_HORIZON_OVERLAP_M = 0.5;
const _camDirTmp = new THREE.Vector3();
const GROUND_LOD_SURFACE_KINDS = new Set([
    'terrain', 'asphalt', 'sidewalk', 'footpath', 'cycleway',
    'greenery', 'rail',
]);
const DETAIL_LOD_SURFACE_KINDS = new Set([
    'curb', 'roadMarking', 'railSteel', 'railSleepers', 'tramBed', 'catenaryWire',
    'tactileStrip', 'hedge',
]);
const TREE_TONE_COLORS = [
    new THREE.Color(0x4b773c),
    new THREE.Color(0x5b8946),
    new THREE.Color(0x3f6935),
    new THREE.Color(0x6b944e),
    new THREE.Color(0x4f7d47),
    new THREE.Color(0x638840),
    new THREE.Color(0x3d663a),
    new THREE.Color(0x749951),
];
const CONIFER_TONE_COLORS = [
    new THREE.Color(0x2c5234),
    new THREE.Color(0x36603e),
    new THREE.Color(0x25462c),
    new THREE.Color(0x3e6a45),
    new THREE.Color(0x2f5a44),
    new THREE.Color(0x335732),
];
const TREE_BARK_COLORS = [
    new THREE.Color(0x9e8974),
    new THREE.Color(0x8c7763),
    new THREE.Color(0xa99988),
    new THREE.Color(0x7e6b59),
];

let active = null;

function tileKey(z, x, y) {
    return `${z}/${x}/${y}`;
}

export function getBakedTilesConfig() {
    // Only what was settled for the provider in force: a session opened without asking streams.
    const { config } = settledBakedTiles();
    return config && config === bakedTilesConfigOf(getWorldProvider()) ? config : null;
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

function createColoredBox(w, h, d, tx, ty, tz, hexColor) {
    const g = new THREE.BoxGeometry(w, h, d);
    g.translate(tx, ty, tz);
    return [g, hexColor];
}

function createColoredCyl(rt, rb, h, segs, tx, ty, tz, hexColor) {
    const g = new THREE.CylinderGeometry(rt, rb, h, segs);
    g.translate(tx, ty, tz);
    return [g, hexColor];
}

function mergeColoredGeometries(parts) {
    let totalVerts = 0;
    let totalIdx = 0;
    for (const [g] of parts) {
        totalVerts += g.attributes.position.count;
        totalIdx += g.index ? g.index.count : g.attributes.position.count;
    }
    const pos = new Float32Array(totalVerts * 3);
    const norm = new Float32Array(totalVerts * 3);
    const col = new Float32Array(totalVerts * 3);
    const idx = new Uint16Array(totalIdx);
    const tmpColor = new THREE.Color();
    let vOff = 0;
    let iOff = 0;
    for (const [g, hex] of parts) {
        const count = g.attributes.position.count;
        pos.set(g.attributes.position.array, vOff * 3);
        norm.set(g.attributes.normal.array, vOff * 3);
        tmpColor.setHex(hex);
        for (let i = 0; i < count; i += 1) {
            const c = (vOff + i) * 3;
            col[c] = tmpColor.r;
            col[c + 1] = tmpColor.g;
            col[c + 2] = tmpColor.b;
        }
        if (g.index) {
            const gi = g.index.array;
            for (let i = 0; i < gi.length; i += 1) idx[iOff + i] = gi[i] + vOff;
            iOff += gi.length;
        } else {
            for (let i = 0; i < count; i += 1) idx[iOff + i] = i + vOff;
            iOff += count;
        }
        vOff += count;
        g.dispose();
    }
    const merged = new THREE.BufferGeometry();
    merged.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    merged.setAttribute('normal', new THREE.BufferAttribute(norm, 3));
    merged.setAttribute('color', new THREE.BufferAttribute(col, 3));
    merged.setIndex(new THREE.BufferAttribute(idx, 1));
    return merged;
}

function makeTreeRng(seed) {
    let s = seed >>> 0;
    return () => {
        s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
        return s / 4294967296;
    };
}

function mergeTexturedColoredParts(parts) {
    let totalVerts = 0;
    let totalIdx = 0;
    for (const p of parts) {
        totalVerts += p.positions.length / 3;
        totalIdx += p.indices.length;
    }
    const pos = new Float32Array(totalVerts * 3);
    const norm = new Float32Array(totalVerts * 3);
    const uv = new Float32Array(totalVerts * 2);
    const col = new Float32Array(totalVerts * 3);
    const idx = new Uint16Array(totalIdx);
    let vOff = 0;
    let iOff = 0;
    for (const p of parts) {
        pos.set(p.positions, vOff * 3);
        norm.set(p.normals, vOff * 3);
        uv.set(p.uvs, vOff * 2);
        col.set(p.colors, vOff * 3);
        for (let i = 0; i < p.indices.length; i += 1) {
            idx[iOff + i] = p.indices[i] + vOff;
        }
        vOff += p.positions.length / 3;
        iOff += p.indices.length;
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geo.setAttribute('normal', new THREE.BufferAttribute(norm, 3));
    geo.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
    geo.setAttribute('color', new THREE.BufferAttribute(col, 3));
    geo.setIndex(new THREE.BufferAttribute(idx, 1));
    return geo;
}

function buildOrganicTubePart(spinePoints, radialSegs, {
    uvRepeatU = 1.5,
    uvScaleV = 1.8,
    rootFluteAmp = 0,
    baseShade = 0.80,
    topShade = 0.72,
} = {}) {
    const rings = spinePoints.length;
    const cols = radialSegs + 1;
    const positions = new Float32Array(rings * cols * 3);
    const normals = new Float32Array(rings * cols * 3);
    const uvs = new Float32Array(rings * cols * 2);
    const colors = new Float32Array(rings * cols * 3);
    const indices = [];

    const prevDir = new THREE.Vector3(0, 1, 0);
    const dir = new THREE.Vector3();
    const right = new THREE.Vector3(1, 0, 0);
    const fwd = new THREE.Vector3(0, 0, 1);
    const refUp = new THREE.Vector3(0, 1, 0);
    let cumV = 0;

    for (let r = 0; r < rings; r += 1) {
        const pt = spinePoints[r];
        if (r > 0) {
            const p0 = spinePoints[r - 1];
            cumV += Math.hypot(pt.x - p0.x, pt.y - p0.y, pt.z - p0.z);
        }
        if (r < rings - 1) {
            const p1 = spinePoints[r + 1];
            dir.set(p1.x - pt.x, p1.y - pt.y, p1.z - pt.z);
        } else {
            const p0 = spinePoints[r - 1];
            dir.set(pt.x - p0.x, pt.y - p0.y, pt.z - p0.z);
        }
        if (dir.lengthSq() < 1e-6) dir.copy(prevDir);
        else dir.normalize();
        prevDir.copy(dir);

        if (Math.abs(dir.y) > 0.94) right.set(1, 0, 0);
        else right.crossVectors(refUp, dir).normalize();
        fwd.crossVectors(dir, right).normalize();
        right.crossVectors(fwd, dir).normalize();

        const t = rings > 1 ? r / (rings - 1) : 0;
        const fluteWeight = rootFluteAmp > 0 ? Math.max(0, 1 - t * 3.2) : 0;
        // Mid-trunk sunlit, darker at root collar and under crown crotch
        const shade = t < 0.35
            ? baseShade + (1.0 - baseShade) * (t / 0.35)
            : 1.0 - (1.0 - topShade) * ((t - 0.35) / 0.65);

        for (let s = 0; s <= radialSegs; s += 1) {
            const uFrac = s / radialSegs;
            const ang = uFrac * Math.PI * 2;
            const flute = fluteWeight > 0 ? 1 + Math.cos(ang * 5 + 0.4) * rootFluteAmp * fluteWeight : 1;
            const rad = pt.r * flute;
            const ca = Math.cos(ang);
            const sa = Math.sin(ang);
            const nx = right.x * ca + fwd.x * sa;
            const ny = right.y * ca + fwd.y * sa;
            const nz = right.z * ca + fwd.z * sa;

            const vIdx = r * cols + s;
            positions[vIdx * 3] = pt.x + nx * rad;
            positions[vIdx * 3 + 1] = pt.y + ny * rad;
            positions[vIdx * 3 + 2] = pt.z + nz * rad;
            normals[vIdx * 3] = nx;
            normals[vIdx * 3 + 1] = ny;
            normals[vIdx * 3 + 2] = nz;
            uvs[vIdx * 2] = uFrac * uvRepeatU;
            uvs[vIdx * 2 + 1] = cumV * uvScaleV;
            const rootDip = fluteWeight > 0 ? (0.94 + 0.06 * Math.cos(ang * 5 + 0.4)) : 1.0;
            const c = shade * rootDip;
            colors[vIdx * 3] = c;
            colors[vIdx * 3 + 1] = c * 0.99;
            colors[vIdx * 3 + 2] = c * 0.96;
        }
    }

    for (let r = 0; r < rings - 1; r += 1) {
        for (let s = 0; s < radialSegs; s += 1) {
            const a = r * cols + s;
            const b = a + 1;
            const c = (r + 1) * cols + s;
            const d = c + 1;
            indices.push(a, b, d, a, d, c);
        }
    }
    return { positions, normals, uvs, colors, indices };
}

function createOrganicTrunkGeometry() {
    const parts = [];
    // Main trunk with flared buttress root collar buried -0.18 below ground so hillside trunks never float
    parts.push(buildOrganicTubePart([
        { x: 0.00, y: -0.18, z: 0.00, r: 0.31 },
        { x: 0.00, y: 0.04, z: 0.00, r: 0.23 },
        { x: 0.015, y: 0.34, z: -0.01, r: 0.175 },
        { x: 0.025, y: 0.68, z: 0.01, r: 0.145 },
        { x: 0.01, y: 0.98, z: 0.00, r: 0.11 },
        { x: -0.01, y: 1.24, z: 0.01, r: 0.065 },
    ], 8, { uvRepeatU: 2.0, uvScaleV: 1.9, rootFluteAmp: 0.18, baseShade: 0.72, topShade: 0.68 }));

    // 5 primary limbs forking into the lower canopy + secondary sub-branches visible from underneath
    const boughs = [
        { ang: 0.25, y0: 0.78, reach: 0.56, rise: 0.58, r0: 0.085, r1: 0.028 },
        { ang: 1.52, y0: 0.84, reach: 0.52, rise: 0.56, r0: 0.080, r1: 0.026 },
        { ang: 2.74, y0: 0.80, reach: 0.58, rise: 0.54, r0: 0.082, r1: 0.028 },
        { ang: 4.02, y0: 0.88, reach: 0.50, rise: 0.58, r0: 0.076, r1: 0.025 },
        { ang: 5.26, y0: 0.94, reach: 0.46, rise: 0.62, r0: 0.072, r1: 0.024 },
    ];
    for (let i = 0; i < boughs.length; i += 1) {
        const b = boughs[i];
        const ca = Math.cos(b.ang);
        const sa = Math.sin(b.ang);
        const midX = ca * b.reach * 0.52;
        const midY = b.y0 + b.rise * 0.46;
        const midZ = sa * b.reach * 0.52;
        const tipX = ca * b.reach;
        const tipY = b.y0 + b.rise;
        const tipZ = sa * b.reach;
        parts.push(buildOrganicTubePart([
            { x: ca * 0.05, y: b.y0, z: sa * 0.05, r: b.r0 },
            { x: midX, y: midY, z: midZ, r: (b.r0 + b.r1) * 0.52 },
            { x: tipX, y: tipY, z: tipZ, r: b.r1 },
        ], 5, { uvRepeatU: 1.0, uvScaleV: 2.2, baseShade: 0.74, topShade: 0.58 }));

        // Secondary twig fork splitting outward/upward off each primary bough
        const forkAng = b.ang + (i % 2 === 0 ? 0.52 : -0.52);
        parts.push(buildOrganicTubePart([
            { x: midX, y: midY, z: midZ, r: b.r0 * 0.56 },
            {
                x: midX + Math.cos(forkAng) * b.reach * 0.48,
                y: midY + b.rise * 0.44,
                z: midZ + Math.sin(forkAng) * b.reach * 0.48,
                r: b.r1 * 0.72,
            },
        ], 4, { uvRepeatU: 1.0, uvScaleV: 2.4, baseShade: 0.66, topShade: 0.54 }));
    }
    return mergeTexturedColoredParts(parts);
}

function createBroadleafCrownGeometry(seed, variant = 0) {
    const rng = makeTreeRng(seed);
    const parts = [];
    const crownCenterY = variant === 0 ? 0.06 : 0.14;

    // 1. Compact shaded inner foliage core (blocks hollow gaps without masking outer leaf silhouettes)
    const core = new THREE.IcosahedronGeometry(variant === 0 ? 0.42 : 0.38, 1);
    core.scale(1.0, variant === 0 ? 0.85 : 1.08, 1.0);
    core.translate(0, crownCenterY, 0);
    const cPos = core.attributes.position.array;
    const cCount = core.attributes.position.count;
    const cNorm = new Float32Array(cCount * 3);
    const cUv = new Float32Array(cCount * 2);
    const cCol = new Float32Array(cCount * 3);
    for (let i = 0; i < cCount; i += 1) {
        const vx = cPos[i * 3];
        const vy = cPos[i * 3 + 1];
        const vz = cPos[i * 3 + 2];
        const len = Math.hypot(vx, vy - crownCenterY, vz) || 1;
        cNorm[i * 3] = vx / len;
        cNorm[i * 3 + 1] = ((vy - crownCenterY) / len) * 0.7 + 0.3;
        cNorm[i * 3 + 2] = vz / len;
        // Sample the dense opaque interior of the leaf sprig texture
        cUv[i * 2] = 0.38 + (i % 3) * 0.12;
        cUv[i * 2 + 1] = 0.38 + ((i >> 1) % 3) * 0.12;
        const sh = 0.44 + Math.max(0, (vy - crownCenterY + 0.4) * 0.22);
        cCol[i * 3] = sh * 0.94;
        cCol[i * 3 + 1] = sh;
        cCol[i * 3 + 2] = sh * 0.92;
    }
    const cIdx = core.index ? Array.from(core.index.array) : Array.from({ length: cCount }, (_, k) => k);
    parts.push({ positions: Float32Array.from(cPos), normals: cNorm, uvs: cUv, colors: cCol, indices: cIdx });
    core.dispose();

    // 2. Organic multi-lobe clusters of V-creased foliage sprig cards (30 fuller cards = ~36% less overdraw)
    const lobes = variant === 0
        ? [
            { x: 0.00, y: 0.42, z: 0.00, rx: 0.62, ry: 0.44, rz: 0.62, count: 7 },
            { x: 0.46, y: 0.04, z: 0.22, rx: 0.50, ry: 0.42, rz: 0.48, count: 5 },
            { x: -0.45, y: 0.08, z: 0.26, rx: 0.50, ry: 0.42, rz: 0.48, count: 5 },
            { x: 0.14, y: -0.02, z: -0.46, rx: 0.48, ry: 0.40, rz: 0.48, count: 5 },
            { x: -0.30, y: -0.10, z: -0.34, rx: 0.46, ry: 0.38, rz: 0.46, count: 4 },
            { x: 0.05, y: -0.22, z: 0.38, rx: 0.44, ry: 0.32, rz: 0.44, count: 4 },
        ]
        : [
            { x: 0.00, y: 0.62, z: 0.02, rx: 0.50, ry: 0.46, rz: 0.50, count: 7 },
            { x: 0.40, y: 0.24, z: -0.18, rx: 0.46, ry: 0.44, rz: 0.46, count: 5 },
            { x: -0.42, y: 0.20, z: 0.22, rx: 0.46, ry: 0.44, rz: 0.46, count: 5 },
            { x: 0.24, y: -0.12, z: 0.40, rx: 0.44, ry: 0.38, rz: 0.44, count: 5 },
            { x: -0.26, y: -0.06, z: -0.38, rx: 0.44, ry: 0.40, rz: 0.44, count: 4 },
            { x: 0.00, y: -0.24, z: -0.04, rx: 0.48, ry: 0.30, rz: 0.48, count: 4 },
        ];

    const vPos = [];
    const vNorm = [];
    const vUv = [];
    const vCol = [];
    const vIdx = [];

    const right = new THREE.Vector3();
    const up = new THREE.Vector3();
    const fwd = new THREE.Vector3();
    const euler = new THREE.Euler();
    const mat = new THREE.Matrix4();
    const pt = new THREE.Vector3();
    const nVec = new THREE.Vector3();

    // Local 6-vertex V-creased sprig card (4 tris): spine bowed slightly so it never goes paper-thin edge-on
    const cardLocal = [
        [-0.50, -0.50, -0.11, 0, 0],
        [0.00, -0.50, 0.08, 0.5, 0],
        [0.50, -0.50, -0.11, 1, 0],
        [-0.50, 0.50, -0.11, 0, 1],
        [0.00, 0.50, 0.08, 0.5, 1],
        [0.50, 0.50, -0.11, 1, 1],
    ];
    const cardTris = [0, 1, 4, 0, 4, 3, 1, 2, 5, 1, 5, 4];

    for (const lobe of lobes) {
        for (let k = 0; k < lobe.count; k += 1) {
            // Golden-angle spherical shell sampling around each sub-lobe
            const u = (k + 0.5) / lobe.count;
            const phi = Math.acos(1 - 2 * u);
            const theta = k * 2.3999632 + rng() * 0.45;
            const rad = 0.52 + rng() * 0.48;
            const cx = lobe.x + Math.sin(phi) * Math.cos(theta) * lobe.rx * rad;
            const cy = lobe.y + Math.cos(phi) * lobe.ry * rad;
            const cz = lobe.z + Math.sin(phi) * Math.sin(theta) * lobe.rz * rad;

            // Orient card roughly tangent to the outer crown + organic random tumble
            fwd.set(cx, cy - crownCenterY, cz);
            if (fwd.lengthSq() < 1e-4) fwd.set(0, 1, 0);
            else fwd.normalize();
            const yaw = Math.atan2(fwd.x, fwd.z) + (rng() - 0.5) * 1.15;
            const pitch = -Math.asin(Math.max(-0.95, Math.min(0.95, fwd.y))) + (rng() - 0.5) * 1.1;
            const roll = rng() * Math.PI * 2;
            euler.set(pitch, yaw, roll, 'YXZ');
            mat.makeRotationFromEuler(euler);
            right.set(1, 0, 0).applyMatrix4(mat);
            up.set(0, 1, 0).applyMatrix4(mat);
            fwd.set(0, 0, 1).applyMatrix4(mat);

            const cardSize = (variant === 0 ? 0.74 : 0.70) * (0.82 + rng() * 0.36);
            const cardTintR = 0.95 + rng() * 0.10;
            const cardTintG = 0.96 + rng() * 0.08;
            const cardTintB = 0.93 + rng() * 0.10;
            const flipU = rng() < 0.5;
            const baseV = vPos.length / 3;

            for (let i = 0; i < 6; i += 1) {
                const [lx, ly, lz, u0, v0] = cardLocal[i];
                pt.set(cx, cy, cz)
                    .addScaledVector(right, lx * cardSize)
                    .addScaledVector(up, ly * cardSize)
                    .addScaledVector(fwd, lz * cardSize);
                vPos.push(pt.x, pt.y, pt.z);

                // Smooth outward radial crown normal (eliminates harsh planar quad seams)
                nVec.set(pt.x, (pt.y - crownCenterY) * 1.15 + 0.30, pt.z).normalize();
                vNorm.push(nVec.x, nVec.y, nVec.z);
                vUv.push(flipU ? 1 - u0 : u0, v0);

                // Volumetric AO: darker deep inside & underneath crown, bright sunlit upper/outer tips
                const distNorm = Math.min(1.15, Math.hypot(pt.x, (pt.y - crownCenterY) * 0.9, pt.z));
                const heightNorm = Math.max(0, Math.min(1, (pt.y + 0.65) / 1.55));
                const shade = Math.max(0.52, Math.min(1.08, 0.54 + distNorm * 0.24 + heightNorm * 0.30));
                vCol.push(shade * cardTintR, shade * cardTintG, shade * cardTintB);
            }
            for (let i = 0; i < cardTris.length; i += 1) {
                vIdx.push(baseV + cardTris[i]);
            }
        }
    }
    parts.push({
        positions: Float32Array.from(vPos),
        normals: Float32Array.from(vNorm),
        uvs: Float32Array.from(vUv),
        colors: Float32Array.from(vCol),
        indices: vIdx,
    });
    return mergeTexturedColoredParts(parts);
}

function createConiferCrownGeometry() {
    const rng = makeTreeRng(77319);
    const parts = [];

    // 1. Dark shaded central needle spire core
    const core = new THREE.ConeGeometry(0.28, 0.92, 6, 1, true);
    core.translate(0, 0.52, 0);
    const cPos = core.attributes.position.array;
    const cNorm = core.attributes.normal.array;
    const cCount = core.attributes.position.count;
    const cUv = new Float32Array(cCount * 2);
    const cCol = new Float32Array(cCount * 3);
    for (let i = 0; i < cCount; i += 1) {
        cUv[i * 2] = 0.42 + (i % 2) * 0.16;
        cUv[i * 2 + 1] = 0.35 + ((i >> 1) % 2) * 0.25;
        const sh = 0.42 + Math.max(0, cPos[i * 3 + 1]) * 0.24;
        cCol[i * 3] = sh * 0.92;
        cCol[i * 3 + 1] = sh;
        cCol[i * 3 + 2] = sh * 0.94;
    }
    const cIdx = core.index ? Array.from(core.index.array) : Array.from({ length: cCount }, (_, k) => k);
    parts.push({
        positions: Float32Array.from(cPos),
        normals: Float32Array.from(cNorm),
        uvs: cUv,
        colors: cCol,
        indices: cIdx,
    });
    core.dispose();

    // 2. 6 spiral whorls of drooping, V-creased spruce/pine bough fronds
    const tiers = [
        { y: 0.10, len: 1.06, wid: 0.66, droop: -0.18, count: 8, shade: 0.66 },
        { y: 0.26, len: 0.94, wid: 0.60, droop: -0.14, count: 7, shade: 0.74 },
        { y: 0.42, len: 0.80, wid: 0.54, droop: -0.10, count: 7, shade: 0.82 },
        { y: 0.58, len: 0.64, wid: 0.46, droop: -0.06, count: 6, shade: 0.89 },
        { y: 0.74, len: 0.48, wid: 0.38, droop: -0.02, count: 5, shade: 0.95 },
        { y: 0.87, len: 0.32, wid: 0.28, droop: 0.04, count: 4, shade: 1.02 },
    ];
    const vPos = [];
    const vNorm = [];
    const vUv = [];
    const vCol = [];
    const vIdx = [];
    const frondTris = [0, 1, 4, 0, 4, 3, 1, 2, 5, 1, 5, 4];
    const nVec = new THREE.Vector3();

    for (let tIdx = 0; tIdx < tiers.length; tIdx += 1) {
        const tier = tiers[tIdx];
        const tierTwist = tIdx * 0.68;
        for (let i = 0; i < tier.count; i += 1) {
            const ang = tierTwist + (i / tier.count) * Math.PI * 2 + (rng() - 0.5) * 0.26;
            const ca = Math.cos(ang);
            const sa = Math.sin(ang);
            const rx = -sa;
            const rz = ca;
            const yBase = tier.y + (rng() - 0.5) * 0.04;
            const fLen = tier.len * (0.90 + rng() * 0.20);
            const fWid = tier.wid * (0.90 + rng() * 0.20);
            const tipY = yBase + tier.droop + (rng() - 0.5) * 0.05;
            const creaseY = 0.065;

            const baseV = vPos.length / 3;
            // Root (v=0) at trunk, tip (v=1) extending radially outward & drooping slightly
            const pts = [
                [ca * 0.08 - rx * fWid * 0.36, yBase - creaseY * 0.4, sa * 0.08 - rz * fWid * 0.36, 0, 0, 0.80],
                [ca * 0.06, yBase + creaseY * 0.5, sa * 0.06, 0.5, 0, 0.86],
                [ca * 0.08 + rx * fWid * 0.36, yBase - creaseY * 0.4, sa * 0.08 + rz * fWid * 0.36, 1, 0, 0.80],
                [ca * fLen - rx * fWid * 0.52, tipY - creaseY, sa * fLen - rz * fWid * 0.52, 0, 1, 1.00],
                [ca * (fLen * 1.04), tipY + creaseY * 0.35, sa * (fLen * 1.04), 0.5, 1, 1.04],
                [ca * fLen + rx * fWid * 0.52, tipY - creaseY, sa * fLen + rz * fWid * 0.52, 1, 1, 1.00],
            ];
            for (const [px, py, pz, u0, v0, tipBoost] of pts) {
                vPos.push(px, py, pz);
                nVec.set(px * 0.9, 0.65, pz * 0.9).normalize();
                vNorm.push(nVec.x, nVec.y, nVec.z);
                vUv.push(u0, v0);
                const sh = Math.min(1.08, tier.shade * tipBoost);
                vCol.push(sh * 0.96, sh, sh * 0.97);
            }
            for (let k = 0; k < frondTris.length; k += 1) vIdx.push(baseV + frondTris[k]);
        }
    }

    // 2 crossed vertical leader spire cards at top
    for (let c = 0; c < 2; c += 1) {
        const ang = c * (Math.PI * 0.5) + 0.35;
        const rx = Math.cos(ang) * 0.24;
        const rz = Math.sin(ang) * 0.24;
        const baseV = vPos.length / 3;
        const spirePts = [
            [-rx, 0.82, -rz, 0, 0],
            [0, 0.82, 0, 0.5, 0],
            [rx, 0.82, rz, 1, 0],
            [-rx * 0.65, 1.08, -rz * 0.65, 0, 1],
            [0, 1.12, 0, 0.5, 1],
            [rx * 0.65, 1.08, rz * 0.65, 1, 1],
        ];
        for (const [px, py, pz, u0, v0] of spirePts) {
            vPos.push(px, py, pz);
            vNorm.push(px * 0.4, 0.95, pz * 0.4);
            vUv.push(u0, v0);
            const sh = 0.92 + v0 * 0.14;
            vCol.push(sh * 0.96, sh, sh * 0.97);
        }
        for (let k = 0; k < frondTris.length; k += 1) vIdx.push(baseV + frondTris[k]);
    }

    parts.push({
        positions: Float32Array.from(vPos),
        normals: Float32Array.from(vNorm),
        uvs: Float32Array.from(vUv),
        colors: Float32Array.from(vCol),
        indices: vIdx,
    });
    return mergeTexturedColoredParts(parts);
}

function createSharedPropGeometries() {
    // Organic furrowed branching trunk with flared roots + 5 primary & secondary boughs
    const trunkGeo = createOrganicTrunkGeometry();

    // Two distinct leafy broadleaf crown archetypes (rounded European linden + taller airy elm)
    const crownGeoA = createBroadleafCrownGeometry(104729, 0);
    const crownGeoB = createBroadleafCrownGeometry(224737, 1);

    // Tiered drooping spruce/pine bough crown
    const coniferGeo = createConiferCrownGeometry();

    // Ultra-fast opaque far-LOD tree geometries for outer tiles (> ~250 m):
    // 10-tri trunk, 60-tri 3-lobe crown, 24-tri 2-tier conifer (zero alphaTest, zero DoubleSide).
    const trunkFarGeo = mergeColoredGeometries([
        createColoredCyl(0.11, 0.24, 1.15, 5, 0, 0.425, 0, 0xc8c4be),
    ]);
    const makeFarLobe = (r, x, y, z, shade) => {
        const g = new THREE.IcosahedronGeometry(r, 0);
        g.scale(1.0, 0.88, 1.0);
        g.translate(x, y, z);
        const c = Math.round(shade * 255);
        return [g, (c << 16) | (c << 8) | c];
    };
    const crownFarGeo = mergeColoredGeometries([
        makeFarLobe(0.72, 0.0, 0.22, 0.0, 0.90),
        makeFarLobe(0.58, 0.40, -0.06, 0.20, 0.80),
        makeFarLobe(0.56, -0.38, -0.08, -0.22, 0.74),
    ]);
    const makeFarTier = (r, h, y, shade) => {
        const g = new THREE.ConeGeometry(r, h, 6);
        g.translate(0, y, 0);
        const c = Math.round(shade * 255);
        return [g, (c << 16) | (c << 8) | c];
    };
    const coniferFarGeo = mergeColoredGeometries([
        makeFarTier(0.98, 0.56, 0.28, 0.74),
        makeFarTier(0.68, 0.58, 0.74, 0.90),
    ]);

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

    // Park/street bench facing +X (seat slats + backrest + cast-iron legs).
    const benchGeo = mergeColoredGeometries([
        createColoredBox(0.46, 0.06, 1.75, 0.04, 0.45, 0, 0x9b6b3e),
        createColoredBox(0.07, 0.36, 1.75, -0.20, 0.72, 0, 0x8e6036),
        createColoredBox(0.44, 0.44, 0.07, 0.0, 0.22, -0.74, 0x2d3238),
        createColoredBox(0.44, 0.44, 0.07, 0.0, 0.22, 0.74, 0x2d3238),
        createColoredBox(0.46, 0.06, 0.07, 0.0, 0.62, -0.74, 0x2d3238),
        createColoredBox(0.46, 0.06, 0.07, 0.0, 0.62, 0.74, 0x2d3238),
    ]);

    // Traffic signal pole with signal head facing +X (dim unlit lenses; live glowing
    // active red/amber/green lenses are drawn by baked-city-life's signal controller).
    const trafficLightGeo = mergeColoredGeometries([
        createColoredCyl(0.065, 0.085, 4.4, 6, 0, 2.2, 0, 0x454c54),
        createColoredBox(0.28, 0.92, 0.32, 0.14, 3.65, 0, 0x1e2226),
        createColoredBox(0.06, 0.18, 0.18, 0.29, 3.92, 0, 0x3b1512),
        createColoredBox(0.06, 0.18, 0.18, 0.29, 3.65, 0, 0x3d2e0d),
        createColoredBox(0.06, 0.18, 0.18, 0.29, 3.38, 0, 0x10341c),
        createColoredBox(0.22, 0.56, 0.24, -0.11, 2.55, 0, 0x1e2226),
    ]);

    // Carved stone fountain (unit radius 1.0, scaled per instance by radiusM).
    const fountainGeo = mergeColoredGeometries([
        createColoredCyl(1.0, 1.06, 0.58, 10, 0, 0.29, 0, 0xc7c0b4),
        createColoredCyl(1.08, 1.08, 0.10, 10, 0, 0.62, 0, 0xd8d2c7),
        createColoredCyl(0.86, 0.86, 0.06, 10, 0, 0.55, 0, 0x4a92b8),
        createColoredCyl(0.18, 0.28, 1.25, 8, 0, 0.72, 0, 0xbab3a6),
        createColoredCyl(0.42, 0.20, 0.16, 8, 0, 1.32, 0, 0xd4cec2),
    ]);

    // Tram overhead catenary mast (galvanized steel pole + 2.6 m cantilever arm along +X).
    const brace = new THREE.BoxGeometry(2.5, 0.05, 0.05);
    brace.rotateZ(-0.26);
    brace.translate(1.22, 5.82, 0);
    const catenaryMastGeo = mergeColoredGeometries([
        createColoredCyl(0.07, 0.11, 6.75, 6, 0, 3.375, 0, 0x6e767e),
        createColoredBox(2.65, 0.07, 0.07, 1.30, 5.48, 0, 0x5c646c),
        [brace, 0x5c646c],
        createColoredBox(0.18, 0.16, 0.14, 2.45, 5.52, 0, 0x353b42),
    ]);

    // Modern transit stop shelter facing +X (dark-steel canopy, integrated bench, transit sign totem).
    const shelterOpaqueGeo = mergeColoredGeometries([
        // Roof canopy
        createColoredBox(1.85, 0.12, 4.6, 0.05, 2.55, 0, 0x2f363e),
        // Back & side support columns
        createColoredBox(0.10, 2.55, 0.10, -0.78, 1.275, -2.15, 0x2b3138),
        createColoredBox(0.10, 2.55, 0.10, -0.78, 1.275, 0, 0x2b3138),
        createColoredBox(0.10, 2.55, 0.10, -0.78, 1.275, 2.15, 0x2b3138),
        createColoredBox(0.10, 2.55, 0.10, 0.72, 1.275, -2.15, 0x2b3138),
        // Integrated waiting bench inside shelter
        createColoredBox(0.42, 0.06, 2.8, -0.46, 0.48, 0.25, 0x9b6b3e),
        createColoredBox(0.08, 0.46, 0.08, -0.46, 0.23, -0.95, 0x2b3138),
        createColoredBox(0.08, 0.46, 0.08, -0.46, 0.23, 1.45, 0x2b3138),
        // Transit stop totem sign pole at one end
        createColoredCyl(0.045, 0.055, 2.9, 6, 0.55, 1.45, 2.75, 0x434a52),
        createColoredBox(0.10, 0.62, 0.46, 0.55, 2.55, 2.75, 0x1e5ca8),
        createColoredBox(0.12, 0.14, 0.36, 0.55, 2.68, 2.75, 0xf2f4f7),
    ]);

    // Translucent glass windscreens for transit shelter (back wall + left side panel).
    const backGlass = new THREE.BoxGeometry(0.04, 2.22, 4.2);
    backGlass.translate(-0.78, 1.25, 0);
    const sideGlass = new THREE.BoxGeometry(1.42, 2.22, 0.04);
    sideGlass.translate(-0.04, 1.25, -2.15);
    const shelterGlassGeo = mergeSimpleGeometries([backGlass, sideGlass]);
    backGlass.dispose();
    sideGlass.dispose();

    // Contemporary modular street kiosk (4.2 m x 2.35 m x 2.85 m, local front = -Z),
    // matching /zgrade/3d/js/kiosk-model.js: grounded plinth, anthracite shell, cantilevered
    // flat roof overhang, brushed-metal serving counter, and recessed 3-bay storefront glass.
    const kioskOpaqueGeo = mergeColoredGeometries([
        // Grounded dark plinth (sinks 0.35 m into sloped pavement so it never floats)
        createColoredBox(4.14, 0.49, 2.29, 0, -0.105, 0.02, 0x262b31),
        // Main rear/upper modular body shell
        createColoredBox(4.16, 2.55, 2.17, 0, 1.415, 0.09, 0x383e46),
        // Lower front counter apron cladding below storefront glass
        createColoredBox(4.16, 0.82, 0.18, 0, 0.55, -1.085, 0x383e46),
        // Four dark architectural corner pilasters
        createColoredBox(0.16, 2.55, 0.16, -2.02, 1.415, -1.095, 0x22272d),
        createColoredBox(0.16, 2.55, 0.16, 2.02, 1.415, -1.095, 0x22272d),
        createColoredBox(0.16, 2.55, 0.16, -2.02, 1.415, 1.095, 0x22272d),
        createColoredBox(0.16, 2.55, 0.16, 2.02, 1.415, 1.095, 0x22272d),
        // Exterior brushed-metal serving ledge projecting slightly on front (-Z)
        createColoredBox(3.92, 0.055, 0.28, 0, 0.98, -1.275, 0xb8bec6),
        // Recessed storefront window mullions
        createColoredBox(0.06, 1.38, 0.08, -0.65, 1.69, -1.04, 0x22272d),
        createColoredBox(0.06, 1.38, 0.08, 0.65, 1.69, -1.04, 0x22272d),
        // Upper fascia band above storefront
        createColoredBox(4.16, 0.28, 0.12, 0, 2.55, -1.115, 0xc8ccd2),
        // Cantilevered overhanging flat roof canopy
        createColoredBox(4.56, 0.16, 3.13, 0, 2.77, -0.23, 0x2b3138),
    ]);
    const kioskFrontGlass = new THREE.BoxGeometry(3.86, 1.36, 0.05);
    kioskFrontGlass.translate(0, 1.69, -1.045);
    const kioskGlassGeo = mergeSimpleGeometries([kioskFrontGlass]);
    kioskFrontGlass.dispose();

    // European urban street trash bin (anthracite cylindrical body + galvanized hood).
    const trashBinGeo = mergeColoredGeometries([
        createColoredCyl(0.22, 0.20, 0.78, 8, 0, 0.39, 0, 0x2b323b),
        createColoredCyl(0.24, 0.24, 0.07, 8, 0, 0.81, 0, 0x7b8591),
        createColoredBox(0.14, 0.14, 0.22, 0.14, 0.72, 0, 0x171b20),
        createColoredCyl(0.05, 0.05, 0.22, 6, 0, 0.11, 0, 0x20252b),
    ]);

    // European circular roadside sign (galvanized 2.35 m pole + red-bordered white disc facing +X).
    const signDiscOuter = new THREE.CylinderGeometry(0.34, 0.34, 0.035, 12);
    signDiscOuter.rotateZ(Math.PI * 0.5);
    signDiscOuter.translate(0.03, 2.25, 0);
    const signDiscInner = new THREE.CylinderGeometry(0.26, 0.26, 0.042, 12);
    signDiscInner.rotateZ(Math.PI * 0.5);
    signDiscInner.translate(0.032, 2.25, 0);
    const roadSignGeo = mergeColoredGeometries([
        createColoredCyl(0.034, 0.038, 2.25, 6, 0, 1.125, 0, 0x8c96a0),
        [signDiscOuter, 0xdc2626],
        [signDiscInner, 0xf8fafc],
    ]);

    return {
        trunkGeo,
        crownGeoA,
        crownGeoB,
        coniferGeo,
        trunkFarGeo,
        crownFarGeo,
        coniferFarGeo,
        poleGeo,
        bulbGeo,
        haloGeo,
        benchGeo,
        trafficLightGeo,
        fountainGeo,
        catenaryMastGeo,
        shelterOpaqueGeo,
        shelterGlassGeo,
        kioskOpaqueGeo,
        kioskGlassGeo,
        trashBinGeo,
        roadSignGeo,
        dispose() {
            trunkGeo.dispose();
            crownGeoA.dispose();
            crownGeoB.dispose();
            coniferGeo.dispose();
            trunkFarGeo.dispose();
            crownFarGeo.dispose();
            coniferFarGeo.dispose();
            poleGeo.dispose();
            bulbGeo.dispose();
            haloGeo.dispose();
            benchGeo.dispose();
            trafficLightGeo.dispose();
            fountainGeo.dispose();
            catenaryMastGeo.dispose();
            shelterOpaqueGeo.dispose();
            shelterGlassGeo.dispose();
            kioskOpaqueGeo.dispose();
            kioskGlassGeo.dispose();
            trashBinGeo.dispose();
            roadSignGeo.dispose();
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
    const ownedMaterials = [];
    const ownedTextures = [];
    let lampHaloMesh = null;

    const groundNearGroup = new THREE.Group();
    groundNearGroup.name = 'BakedGroundNear';
    groundNearGroup.matrixAutoUpdate = false;
    groundNearGroup.updateMatrix();

    const detailNearGroup = new THREE.Group();
    detailNearGroup.name = 'BakedDetailsNear';
    detailNearGroup.matrixAutoUpdate = false;
    detailNearGroup.updateMatrix();
    group.add(groundNearGroup, detailNearGroup);

    const surfaceMeshes = new Map();
    for (const surface of decoded.surfaces || []) {
        const mat = materials.surfaces[surface.kind] || materials.surfaces.terrain;
        const geo = new THREE.BufferGeometry();
        geo.setAttribute('position', new THREE.BufferAttribute(surface.positions, 3));
        geo.setAttribute('normal', new THREE.BufferAttribute(surface.normals, 3));
        if (surface.uvs?.length) {
            geo.setAttribute('uv', new THREE.BufferAttribute(surface.uvs, 2));
        }
        const baseIndexAttr = new THREE.BufferAttribute(surface.indices, 1);
        geo.setIndex(baseIndexAttr);
        geo.computeBoundingSphere();
        ownedGeometries.push(geo);

        const mesh = new THREE.Mesh(geo, mat);
        mesh.name = `BakedSurface:${surface.kind}`;
        mesh.receiveShadow = true;
        mesh.castShadow = false;
        mesh.matrixAutoUpdate = false;
        mesh.updateMatrix();
        surfaceMeshes.set(surface.kind, { mesh, baseIndexAttr, surface });
        if (GROUND_LOD_SURFACE_KINDS.has(surface.kind)) {
            groundNearGroup.add(mesh);
        } else if (DETAIL_LOD_SURFACE_KINDS.has(surface.kind)) {
            detailNearGroup.add(mesh);
        } else {
            group.add(mesh);
        }
    }

    let groundFarMesh = null;
    const farGround = decoded.farGround || buildFarGroundLod(decoded);
    if (farGround && groundNearGroup.children.length > 0) {
        const fgGeo = new THREE.BufferGeometry();
        fgGeo.setAttribute('position', new THREE.BufferAttribute(farGround.positions, 3));
        fgGeo.setAttribute('normal', new THREE.BufferAttribute(farGround.normals, 3));
        fgGeo.setAttribute('uv', new THREE.BufferAttribute(farGround.uvs, 2));
        fgGeo.setIndex(new THREE.BufferAttribute(farGround.indices, 1));
        fgGeo.computeBoundingSphere();
        ownedGeometries.push(fgGeo);

        const fgTex = new THREE.DataTexture(
            farGround.colorMap,
            farGround.mapSize,
            farGround.mapSize,
            THREE.RGBAFormat,
        );
        fgTex.colorSpace = THREE.SRGBColorSpace;
        fgTex.wrapS = THREE.ClampToEdgeWrapping;
        fgTex.wrapT = THREE.ClampToEdgeWrapping;
        fgTex.magFilter = THREE.LinearFilter;
        fgTex.minFilter = THREE.LinearMipmapLinearFilter;
        fgTex.anisotropy = Math.min(8, renderer?.capabilities?.getMaxAnisotropy?.() || 1);
        fgTex.generateMipmaps = true;
        fgTex.needsUpdate = true;
        ownedTextures.push(fgTex);

        const fgMat = new THREE.MeshLambertMaterial({
            color: 0xffffff,
            map: fgTex,
            side: THREE.FrontSide,
        });
        fgMat.name = 'BakedGroundFarMat';
        applyBakedProjectSurfaceCutout(fgMat);
        ownedMaterials.push(fgMat);

        groundFarMesh = new THREE.Mesh(fgGeo, fgMat);
        groundFarMesh.name = 'BakedGroundFar';
        groundFarMesh.castShadow = false;
        groundFarMesh.receiveShadow = false;
        groundFarMesh.visible = false;
        groundFarMesh.matrixAutoUpdate = false;
        groundFarMesh.updateMatrix();
        group.add(groundFarMesh);
    }

    let buildingMesh = null;
    let buildingBaseIndexAttr = null;
    if (decoded.buildings) {
        const b = decoded.buildings;
        const geo = new THREE.BufferGeometry();
        geo.setAttribute('position', new THREE.BufferAttribute(b.positions, 3));
        geo.setAttribute('normal', new THREE.BufferAttribute(b.normals, 3));
        geo.setAttribute('aBakedWall', new THREE.BufferAttribute(b.wall, 4));
        geo.setAttribute('aBakedStyle', new THREE.BufferAttribute(b.style, 4));
        const colorArr = b.color && b.color.length === (b.positions.length / 3) * 4
            ? b.color
            : new Uint8Array((b.positions.length / 3) * 4);
        geo.setAttribute('aBakedColor', new THREE.BufferAttribute(colorArr, 4, true));
        buildingBaseIndexAttr = new THREE.BufferAttribute(b.indices, 1);
        geo.setIndex(buildingBaseIndexAttr);
        geo.computeBoundingSphere();
        ownedGeometries.push(geo);

        buildingMesh = new THREE.Mesh(geo, materials.building);
        buildingMesh.name = 'BakedBuildings';
        buildingMesh.castShadow = true;
        buildingMesh.receiveShadow = true;
        buildingMesh.matrixAutoUpdate = false;
        buildingMesh.updateMatrix();
        group.add(buildingMesh);
    }

    const breakables = [];
    const ZERO_MATRIX = new THREE.Matrix4().makeScale(0, 0, 0);
    const hideInstancedSlot = (mesh, index) => {
        if (!mesh || index < 0) return;
        mesh.setMatrixAt(index, ZERO_MATRIX);
        mesh.instanceMatrix.needsUpdate = true;
    };

    const trees = decoded.trees;
    const treeCount = trees ? Math.floor(trees.length / 6) : 0;
    let treeNearGroup = null;
    let treeFarGroup = null;
    if (treeCount > 0) {
        treeNearGroup = new THREE.Group();
        treeNearGroup.name = 'BakedTreesNear';
        treeNearGroup.matrixAutoUpdate = false;
        treeNearGroup.updateMatrix();
        treeFarGroup = new THREE.Group();
        treeFarGroup.name = 'BakedTreesFar';
        treeFarGroup.visible = false;
        treeFarGroup.matrixAutoUpdate = false;
        treeFarGroup.updateMatrix();
        group.add(treeNearGroup, treeFarGroup);

        const broadleafA = [];
        const broadleafB = [];
        const broadleafAll = [];
        const conifers = [];
        const treeBatchSlot = new Array(treeCount);
        const treeHash = (tx, tz) => {
            const h = Math.sin(tx * 12.9898 + tz * 78.233) * 43758.5453;
            return h - Math.floor(h);
        };
        for (let i = 0; i < treeCount; i += 1) {
            const off = i * 6;
            const kindAndTone = Math.round(trees[off + 5]);
            if (kindAndTone >= 4) {
                treeBatchSlot[i] = { kind: 'conifer', idx: conifers.length };
                conifers.push(i);
            } else {
                const allIdx = broadleafAll.length;
                broadleafAll.push(i);
                if (treeHash(trees[off] + 3.1, trees[off + 2] + 7.7) < 0.52) {
                    treeBatchSlot[i] = { kind: 'broadA', idx: broadleafA.length, allIdx };
                    broadleafA.push(i);
                } else {
                    treeBatchSlot[i] = { kind: 'broadB', idx: broadleafB.length, allIdx };
                    broadleafB.push(i);
                }
            }
        }
        const dummy = new THREE.Matrix4();
        const pos = new THREE.Vector3();
        const euler = new THREE.Euler();
        const quat = new THREE.Quaternion();
        const scale = new THREE.Vector3();
        const setTreeTransform = (tx, tz) => {
            const h1 = treeHash(tx, tz);
            const h2 = treeHash(tx * 1.37 + 19.1, tz * 1.13 - 5.3);
            const h3 = treeHash(tx * 0.71 - 11.4, tz * 1.79 + 3.7);
            euler.set((h2 - 0.5) * 0.065, h1 * Math.PI * 2, (h3 - 0.5) * 0.065, 'YXZ');
            quat.setFromEuler(euler);
            return h1;
        };

        const trunks = new THREE.InstancedMesh(propGeos.trunkGeo, materials.treeTrunk, treeCount);
        trunks.name = 'BakedTreeTrunks';
        trunks.castShadow = false;
        trunks.receiveShadow = true;
        trunks.matrixAutoUpdate = false;
        for (let i = 0; i < treeCount; i += 1) {
            const off = i * 6;
            const tx = trees[off];
            const ty = trees[off + 1];
            const tz = trees[off + 2];
            const h = trees[off + 3];
            const trunkH = h * 0.45;
            const trunkR = Math.max(0.42, Math.min(2.0, h * 0.075));
            const h1 = setTreeTransform(tx, tz);
            pos.set(tx, ty, tz);
            scale.set(trunkR, trunkH, trunkR);
            dummy.compose(pos, quat, scale);
            trunks.setMatrixAt(i, dummy);
            trunks.setColorAt(i, TREE_BARK_COLORS[Math.floor(h1 * TREE_BARK_COLORS.length) % TREE_BARK_COLORS.length]);
        }
        trunks.instanceMatrix.needsUpdate = true;
        if (trunks.instanceColor) trunks.instanceColor.needsUpdate = true;
        trunks.computeBoundingSphere();
        trunks.updateMatrix();
        treeNearGroup.add(trunks);

        // Far-LOD trunks share the exact matrix & color buffers (zero extra RAM, 22x fewer tris)
        const trunksFar = new THREE.InstancedMesh(propGeos.trunkFarGeo, materials.treeTrunkFar, treeCount);
        trunksFar.name = 'BakedTreeTrunksFar';
        trunksFar.castShadow = false;
        trunksFar.receiveShadow = false;
        trunksFar.matrixAutoUpdate = false;
        trunksFar.instanceMatrix = trunks.instanceMatrix;
        trunksFar.instanceColor = trunks.instanceColor;
        trunksFar.boundingSphere = trunks.boundingSphere;
        trunksFar.updateMatrix();
        treeFarGroup.add(trunksFar);

        const addBroadleafBatch = (indices, geo, mat, name, yFrac, syFrac, targetGroup, castShadow) => {
            if (indices.length === 0) return;
            const crowns = new THREE.InstancedMesh(geo, mat, indices.length);
            crowns.name = name;
            crowns.castShadow = castShadow;
            crowns.receiveShadow = castShadow;
            crowns.matrixAutoUpdate = false;
            for (let k = 0; k < indices.length; k += 1) {
                const off = indices[k] * 6;
                const tx = trees[off];
                const ty = trees[off + 1];
                const tz = trees[off + 2];
                const h = trees[off + 3];
                const r = trees[off + 4] * 1.06;
                const toneBase = Math.round(trees[off + 5]) % 4;
                const h1 = setTreeTransform(tx, tz);
                const tone = (toneBase * 2 + (h1 > 0.5 ? 1 : 0)) % TREE_TONE_COLORS.length;
                const crownSy = Math.min(h * syFrac, r * 1.45);
                const crownY = ty + Math.max(h * yFrac, h - crownSy * 0.92);
                pos.set(tx, crownY, tz);
                scale.set(r, crownSy, r);
                dummy.compose(pos, quat, scale);
                crowns.setMatrixAt(k, dummy);
                crowns.setColorAt(k, TREE_TONE_COLORS[tone]);
            }
            crowns.instanceMatrix.needsUpdate = true;
            if (crowns.instanceColor) crowns.instanceColor.needsUpdate = true;
            crowns.computeBoundingSphere();
            crowns.updateMatrix();
            targetGroup.add(crowns);
            return crowns;
        };
        const crownsMeshA = addBroadleafBatch(broadleafA, propGeos.crownGeoA, materials.treeCrown, 'BakedTreeCrownsA', 0.62, 0.42, treeNearGroup, true);
        const crownsMeshB = addBroadleafBatch(broadleafB, propGeos.crownGeoB, materials.treeCrown, 'BakedTreeCrownsB', 0.60, 0.44, treeNearGroup, true);
        const crownsMeshFar = addBroadleafBatch(broadleafAll, propGeos.crownFarGeo, materials.treeCrownFar, 'BakedTreeCrownsFar', 0.61, 0.42, treeFarGroup, false);

        let conesMesh = null;
        if (conifers.length > 0) {
            const cones = new THREE.InstancedMesh(propGeos.coniferGeo, materials.treeConifer, conifers.length);
            conesMesh = cones;
            cones.name = 'BakedConiferCrowns';
            cones.castShadow = true;
            cones.receiveShadow = true;
            cones.matrixAutoUpdate = false;
            for (let k = 0; k < conifers.length; k += 1) {
                const off = conifers[k] * 6;
                const tx = trees[off];
                const ty = trees[off + 1];
                const tz = trees[off + 2];
                const h = trees[off + 3];
                const r = trees[off + 4] * 0.92;
                const toneBase = Math.max(0, Math.round(trees[off + 5]) - 4);
                const h1 = setTreeTransform(tx, tz);
                const tone = (toneBase + (h1 > 0.5 ? 2 : 0)) % CONIFER_TONE_COLORS.length;
                pos.set(tx, ty + h * 0.18, tz);
                scale.set(r, h * 0.82, r);
                dummy.compose(pos, quat, scale);
                cones.setMatrixAt(k, dummy);
                cones.setColorAt(k, CONIFER_TONE_COLORS[tone]);
            }
            cones.instanceMatrix.needsUpdate = true;
            if (cones.instanceColor) cones.instanceColor.needsUpdate = true;
            cones.computeBoundingSphere();
            cones.updateMatrix();
            treeNearGroup.add(cones);

            const conesFar = new THREE.InstancedMesh(propGeos.coniferFarGeo, materials.treeCrownFar, conifers.length);
            conesFar.name = 'BakedConiferCrownsFar';
            conesFar.castShadow = false;
            conesFar.receiveShadow = false;
            conesFar.matrixAutoUpdate = false;
            conesFar.instanceMatrix = cones.instanceMatrix;
            conesFar.instanceColor = cones.instanceColor;
            conesFar.boundingSphere = cones.boundingSphere;
            conesFar.updateMatrix();
            treeFarGroup.add(conesFar);
        }

        // Register street trees as breakable (snapping at the stump when struck at speed).
        for (let i = 0; i < treeCount; i += 1) {
            const off = i * 6;
            const slot = treeBatchSlot[i];
            const toneBase = Math.round(trees[off + 5]);
            const crownColorHex = toneBase >= 4
                ? CONIFER_TONE_COLORS[Math.max(0, toneBase - 4) % CONIFER_TONE_COLORS.length].getHex()
                : TREE_TONE_COLORS[(toneBase * 2) % TREE_TONE_COLORS.length].getHex();
            breakables.push({
                kind: 'tree',
                x: offsetX + trees[off],
                y: trees[off + 1],
                z: offsetZ + trees[off + 2],
                yaw: 0,
                height: trees[off + 3],
                radius: trees[off + 4],
                color: crownColorHex,
                broken: false,
                hideInstance() {
                    hideInstancedSlot(trunks, i);
                    if (slot?.kind === 'conifer') hideInstancedSlot(conesMesh, slot.idx);
                    else if (slot?.kind === 'broadA') {
                        hideInstancedSlot(crownsMeshA, slot.idx);
                        hideInstancedSlot(crownsMeshFar, slot.allIdx);
                    } else if (slot?.kind === 'broadB') {
                        hideInstancedSlot(crownsMeshB, slot.idx);
                        hideInstancedSlot(crownsMeshFar, slot.allIdx);
                    }
                },
            });
        }
    }

    const extraTrashBins = [];
    const extraRoadSigns = [];
    const propHash = (a, b) => {
        const h = Math.sin(a * 12.9898 + b * 78.233) * 43758.5453;
        return h - Math.floor(h);
    };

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
        detailNearGroup.add(poles, bulbs);
        group.add(halos);
        lampHaloMesh = halos;

        for (let i = 0; i < lampCount; i += 1) {
            const off = i * 4;
            const lx = lamps[off];
            const ly = lamps[off + 1];
            const lz = lamps[off + 2];
            const lyaw = lamps[off + 3];
            breakables.push({
                kind: 'lamp',
                x: offsetX + lx,
                y: ly,
                z: offsetZ + lz,
                yaw: lyaw,
                broken: false,
                hideInstance() {
                    hideInstancedSlot(poles, i);
                    hideInstancedSlot(bulbs, i);
                    hideInstancedSlot(halos, i);
                },
            });
            const h = propHash(offsetX + lx, offsetZ + lz);
            const cosY = Math.cos(lyaw);
            const sinY = Math.sin(lyaw);
            if (h < 0.22 && extraTrashBins.length < 48) {
                const side = h < 0.11 ? 1.45 : -1.45;
                extraTrashBins.push([lx - cosY * 0.35 + sinY * side, ly, lz + sinY * 0.35 + cosY * side, lyaw]);
            } else if (h >= 0.22 && h < 0.50 && extraRoadSigns.length < 56) {
                const side = h < 0.36 ? 2.1 : -2.1;
                extraRoadSigns.push([lx - cosY * 0.25 + sinY * side, ly, lz + sinY * 0.25 + cosY * side, lyaw + Math.PI * 0.5]);
            }
        }
    }

    // Instanced street furniture & transit props (benches, traffic lights, fountains, catenary masts, shelters).
    const props = decoded.props;
    const propCount = props ? Math.floor(props.length / 6) : 0;
    if (propCount > 0) {
        const buckets = new Map();
        for (let i = 0; i < propCount; i += 1) {
            const kind = Math.round(props[i * 6]);
            let list = buckets.get(kind);
            if (!list) buckets.set(kind, list = []);
            list.push(i);
        }
        const geoForKind = {
            [PROP_KINDS.BENCH]: [propGeos.benchGeo, 'BakedBenches', 'uniform'],
            [PROP_KINDS.TRAFFIC_LIGHT]: [propGeos.trafficLightGeo, 'BakedTrafficLights', 'uniform'],
            [PROP_KINDS.FOUNTAIN]: [propGeos.fountainGeo, 'BakedFountains', 'xz'],
            [PROP_KINDS.CATENARY_MAST]: [propGeos.catenaryMastGeo, 'BakedCatenaryMasts', 'uniform'],
            [PROP_KINDS.SHELTER]: [propGeos.shelterOpaqueGeo, 'BakedTransitShelters', 'uniform'],
            [PROP_KINDS.KIOSK]: [propGeos.kioskOpaqueGeo, 'BakedKiosks', 'widthX'],
        };
        const dummy = new THREE.Matrix4();
        const pos = new THREE.Vector3();
        const quat = new THREE.Quaternion();
        const upAxis = new THREE.Vector3(0, 1, 0);
        const scale = new THREE.Vector3();

        for (const [kind, indices] of buckets.entries()) {
            const spec = geoForKind[kind];
            if (!spec || !indices.length) continue;
            const [geo, name, scaleMode] = spec;
            const mesh = new THREE.InstancedMesh(geo, materials.propOpaque, indices.length);
            mesh.name = name;
            mesh.castShadow = kind === PROP_KINDS.KIOSK;
            mesh.receiveShadow = true;
            mesh.matrixAutoUpdate = false;
            let glassMesh = null;
            if (kind === PROP_KINDS.SHELTER) {
                glassMesh = new THREE.InstancedMesh(propGeos.shelterGlassGeo, materials.propGlass, indices.length);
                glassMesh.name = 'BakedTransitShelterGlass';
                glassMesh.castShadow = false;
                glassMesh.receiveShadow = false;
                glassMesh.matrixAutoUpdate = false;
            } else if (kind === PROP_KINDS.KIOSK) {
                glassMesh = new THREE.InstancedMesh(propGeos.kioskGlassGeo, materials.propGlass, indices.length);
                glassMesh.name = 'BakedKioskGlass';
                glassMesh.castShadow = false;
                glassMesh.receiveShadow = false;
                glassMesh.matrixAutoUpdate = false;
            }
            for (let k = 0; k < indices.length; k += 1) {
                const off = indices[k] * 6;
                const sc = props[off + 5] || 1;
                pos.set(props[off + 1], props[off + 2], props[off + 3]);
                quat.setFromAxisAngle(upAxis, props[off + 4]);
                if (scaleMode === 'xz') scale.set(sc, Math.max(0.85, Math.min(1.6, sc * 0.65)), sc);
                else if (scaleMode === 'widthX') scale.set(sc, 1, 1);
                else scale.set(sc, sc, sc);
                dummy.compose(pos, quat, scale);
                mesh.setMatrixAt(k, dummy);
                if (glassMesh) glassMesh.setMatrixAt(k, dummy);
            }
            mesh.instanceMatrix.needsUpdate = true;
            mesh.computeBoundingSphere();
            mesh.updateMatrix();
            const propTarget = (kind === PROP_KINDS.FOUNTAIN || kind === PROP_KINDS.KIOSK) ? group : detailNearGroup;
            propTarget.add(mesh);
            if (glassMesh) {
                glassMesh.instanceMatrix.needsUpdate = true;
                glassMesh.computeBoundingSphere();
                glassMesh.updateMatrix();
                propTarget.add(glassMesh);
            }
            const breakKind = kind === PROP_KINDS.BENCH ? 'bench'
                : kind === PROP_KINDS.TRAFFIC_LIGHT ? 'traffic-light'
                : kind === PROP_KINDS.SHELTER ? 'shelter'
                : null;
            if (breakKind) {
                for (let k = 0; k < indices.length; k += 1) {
                    const off = indices[k] * 6;
                    const px = props[off + 1];
                    const py = props[off + 2];
                    const pz = props[off + 3];
                    const pyaw = props[off + 4];
                    breakables.push({
                        kind: breakKind,
                        x: offsetX + px,
                        y: py,
                        z: offsetZ + pz,
                        yaw: pyaw,
                        broken: false,
                        hideInstance() {
                            hideInstancedSlot(mesh, k);
                            if (glassMesh) hideInstancedSlot(glassMesh, k);
                        },
                    });
                    if ((kind === PROP_KINDS.BENCH || kind === PROP_KINDS.SHELTER) && extraTrashBins.length < 64) {
                        const sinY = Math.sin(pyaw);
                        const cosY = Math.cos(pyaw);
                        const along = kind === PROP_KINDS.SHELTER ? 2.65 : 1.32;
                        extraTrashBins.push([px + sinY * along, py, pz + cosY * along, pyaw]);
                    }
                }
            }
        }
    }

    // Instanced breakable urban trash bins & roadside European traffic signs
    if (extraTrashBins.length > 0) {
        const binMesh = new THREE.InstancedMesh(propGeos.trashBinGeo, materials.propOpaque, extraTrashBins.length);
        binMesh.name = 'BakedTrashBins';
        binMesh.castShadow = false;
        binMesh.receiveShadow = true;
        binMesh.matrixAutoUpdate = false;
        const dummy = new THREE.Matrix4();
        const pos = new THREE.Vector3();
        const quat = new THREE.Quaternion();
        const upAxis = new THREE.Vector3(0, 1, 0);
        const unitScale = new THREE.Vector3(1, 1, 1);
        for (let i = 0; i < extraTrashBins.length; i += 1) {
            const [bx, by, bz, byaw] = extraTrashBins[i];
            pos.set(bx, by, bz);
            quat.setFromAxisAngle(upAxis, byaw);
            dummy.compose(pos, quat, unitScale);
            binMesh.setMatrixAt(i, dummy);
            breakables.push({
                kind: 'trash-bin',
                x: offsetX + bx,
                y: by,
                z: offsetZ + bz,
                yaw: byaw,
                broken: false,
                hideInstance() {
                    hideInstancedSlot(binMesh, i);
                },
            });
        }
        binMesh.instanceMatrix.needsUpdate = true;
        binMesh.computeBoundingSphere();
        binMesh.updateMatrix();
        detailNearGroup.add(binMesh);
    }

    if (extraRoadSigns.length > 0) {
        const signMesh = new THREE.InstancedMesh(propGeos.roadSignGeo, materials.propOpaque, extraRoadSigns.length);
        signMesh.name = 'BakedRoadSigns';
        signMesh.castShadow = false;
        signMesh.receiveShadow = true;
        signMesh.matrixAutoUpdate = false;
        const dummy = new THREE.Matrix4();
        const pos = new THREE.Vector3();
        const quat = new THREE.Quaternion();
        const upAxis = new THREE.Vector3(0, 1, 0);
        const unitScale = new THREE.Vector3(1, 1, 1);
        for (let i = 0; i < extraRoadSigns.length; i += 1) {
            const [sx, sy, sz, syaw] = extraRoadSigns[i];
            pos.set(sx, sy, sz);
            quat.setFromAxisAngle(upAxis, syaw);
            dummy.compose(pos, quat, unitScale);
            signMesh.setMatrixAt(i, dummy);
            breakables.push({
                kind: 'road-sign',
                x: offsetX + sx,
                y: sy,
                z: offsetZ + sz,
                yaw: syaw,
                color: 0xdc2626,
                broken: false,
                hideInstance() {
                    hideInstancedSlot(signMesh, i);
                },
            });
        }
        signMesh.instanceMatrix.needsUpdate = true;
        signMesh.computeBoundingSphere();
        signMesh.updateMatrix();
        detailNearGroup.add(signMesh);
    }

    // Classic bidirectional tunnel exit-distance wall markings (batched 1-draw canvas atlas per tile)
    const tunnelMarkerMeshes = [];
    if (Array.isArray(decoded.tunnelMarkers) && decoded.tunnelMarkers.length > 0) {
        const markerMeshes = buildTunnelMarkerPlates(decoded.tunnelMarkers);
        for (const m of markerMeshes) {
            m.matrixAutoUpdate = false;
            m.updateMatrix();
            group.add(m);
            tunnelMarkerMeshes.push(m);
        }
    }

    return {
        group,
        surfaceMeshes,
        buildingMesh,
        buildingBaseIndexAttr,
        tunnelMarkerMeshes,
        ownedGeometries,
        ownedMaterials,
        ownedTextures,
        lampHaloMesh,
        treeNearGroup,
        treeFarGroup,
        groundNearGroup,
        groundFarMesh,
        detailNearGroup,
        breakables,
    };
}

// Lightweight shared GPU debris renderer (3 draw calls total for all broken
// lamp posts, trees, signs, bins, benches, and shelter shards across the city).
const MAX_DEBRIS_PIECES = 240;

function createBakedDebrisSystem(root) {
    const pieces = [];
    const boxGeo = new THREE.BoxGeometry(1, 1, 1);
    const cylGeo = new THREE.CylinderGeometry(0.5, 0.5, 1, 7);
    const foliageGeo = new THREE.IcosahedronGeometry(0.5, 1);
    const mat = new THREE.MeshLambertMaterial({ color: 0xffffff });
    mat.name = 'BakedBreakableDebris';

    const makeMesh = (geo, name) => {
        const mesh = new THREE.InstancedMesh(geo, mat, MAX_DEBRIS_PIECES);
        mesh.name = name;
        // Pre-allocate instanceColor before first render so Three.js compiles
        // USE_INSTANCING_COLOR into the shader from frame 0.
        mesh.setColorAt(0, new THREE.Color(0xffffff));
        if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
        mesh.count = 0;
        mesh.castShadow = false;
        mesh.receiveShadow = true;
        mesh.frustumCulled = false;
        root.add(mesh);
        return mesh;
    };
    const boxMesh = makeMesh(boxGeo, 'BakedDebrisBoxes');
    const cylMesh = makeMesh(cylGeo, 'BakedDebrisCylinders');
    const foliageMesh = makeMesh(foliageGeo, 'BakedDebrisFoliage');

    const dummy = new THREE.Matrix4();
    const pos = new THREE.Vector3();
    const quat = new THREE.Quaternion();
    const euler = new THREE.Euler();
    const scale = new THREE.Vector3();
    const color = new THREE.Color();
    let dirty = false;

    function syncMeshes() {
        let nBox = 0;
        let nCyl = 0;
        let nFol = 0;
        for (let i = 0; i < pieces.length; i += 1) {
            const p = pieces[i];
            pos.set(p.x, p.y, p.z);
            euler.set(p.rx, p.ry, p.rz, 'YXZ');
            quat.setFromEuler(euler);
            scale.set(p.sx, p.sy, p.sz);
            dummy.compose(pos, quat, scale);
            color.setHex(p.color ?? 0x888888);
            if (p.shape === 'cyl') {
                cylMesh.setMatrixAt(nCyl, dummy);
                cylMesh.setColorAt(nCyl, color);
                nCyl += 1;
            } else if (p.shape === 'foliage') {
                foliageMesh.setMatrixAt(nFol, dummy);
                foliageMesh.setColorAt(nFol, color);
                nFol += 1;
            } else {
                boxMesh.setMatrixAt(nBox, dummy);
                boxMesh.setColorAt(nBox, color);
                nBox += 1;
            }
        }
        boxMesh.count = nBox;
        cylMesh.count = nCyl;
        foliageMesh.count = nFol;
        if (nBox > 0) {
            boxMesh.instanceMatrix.needsUpdate = true;
            if (boxMesh.instanceColor) boxMesh.instanceColor.needsUpdate = true;
        }
        if (nCyl > 0) {
            cylMesh.instanceMatrix.needsUpdate = true;
            if (cylMesh.instanceColor) cylMesh.instanceColor.needsUpdate = true;
        }
        if (nFol > 0) {
            foliageMesh.instanceMatrix.needsUpdate = true;
            if (foliageMesh.instanceColor) foliageMesh.instanceColor.needsUpdate = true;
        }
        dirty = false;
    }

    return {
        addPieces(newPieces) {
            if (!Array.isArray(newPieces) || newPieces.length === 0) return;
            for (const piece of newPieces) {
                if (pieces.length >= MAX_DEBRIS_PIECES) {
                    const restIdx = pieces.findIndex(item => item.resting);
                    pieces.splice(restIdx >= 0 ? restIdx : 0, 1);
                }
                pieces.push(piece);
            }
            dirty = true;
            syncMeshes();
        },
        update(dt, groundYAt) {
            if (pieces.length === 0) return;
            const moved = stepBreakableDebris(pieces, dt, groundYAt, (piece, speed) => {
                playBreakSound({
                    material: piece.bounceSound,
                    x: piece.x,
                    y: piece.y,
                    z: piece.z,
                    impactSpeedMps: speed * 1.4,
                    secondary: true,
                });
            });
            if (moved || dirty) syncMeshes();
        },
        count: () => pieces.length,
        dispose() {
            pieces.length = 0;
            boxMesh.parent?.remove(boxMesh);
            cylMesh.parent?.remove(cylMesh);
            foliageMesh.parent?.remove(foliageMesh);
            boxGeo.dispose();
            cylGeo.dispose();
            foliageGeo.dispose();
            mat.dispose();
        },
    };
}

function disposeMarkerMeshes(meshes) {
    for (const m of meshes || []) {
        m.parent?.remove(m);
        m.geometry?.dispose?.();
        if (m.material) {
            m.material.map?.dispose?.();
            m.material.dispose?.();
        }
    }
}

function disposeTileReplacementGraphics(entry) {
    if (entry.ghostGroup) {
        entry.ghostGroup.parent?.remove(entry.ghostGroup);
        entry.ghostGroup = null;
    }
    for (const geo of entry.ghostGeometries || []) geo.dispose();
    entry.ghostGeometries = [];
}

function disposeTileEntry(entry) {
    disposeTileReplacementGraphics(entry);
    if (entry.portalCapMeshes) {
        for (const capMesh of entry.portalCapMeshes.values()) {
            capMesh.parent?.remove(capMesh);
            capMesh.geometry?.dispose?.();
        }
        entry.portalCapMeshes.clear();
    }
    disposeMarkerMeshes(entry.tunnelMarkerMeshes);
    entry.tunnelMarkerMeshes = [];
    entry.group.parent?.remove(entry.group);
    for (const geo of entry.ownedGeometries) geo.dispose();
    for (const mat of entry.ownedMaterials || []) mat.dispose();
    for (const tex of entry.ownedTextures || []) tex.dispose();
}

function buildFilteredIndexArray(baseIndices, maskA, maskB) {
    let kept = 0;
    const triCount = Math.floor(baseIndices.length / 3);
    for (let t = 0; t < triCount; t += 1) {
        if (maskA?.[t] || maskB?.[t]) continue;
        kept += 3;
    }
    if (kept === baseIndices.length) return null;
    const OutArray = baseIndices instanceof Uint16Array ? Uint16Array : Uint32Array;
    const out = new OutArray(kept);
    let cursor = 0;
    for (let t = 0; t < triCount; t += 1) {
        if (maskA?.[t] || maskB?.[t]) continue;
        const base = t * 3;
        out[cursor++] = baseIndices[base];
        out[cursor++] = baseIndices[base + 1];
        out[cursor++] = baseIndices[base + 2];
    }
    return out;
}

function appendMaskedTrianglePositions(positions, indices, mask, outList) {
    if (!positions?.length || !indices?.length || !mask) return 0;
    let added = 0;
    const triCount = Math.min(mask.length, Math.floor(indices.length / 3));
    for (let t = 0; t < triCount; t += 1) {
        if (!mask[t]) continue;
        const base = t * 3;
        const ia = indices[base] * 3;
        const ib = indices[base + 1] * 3;
        const ic = indices[base + 2] * 3;
        outList.push(
            positions[ia], positions[ia + 1], positions[ia + 2],
            positions[ib], positions[ib + 1], positions[ib + 2],
            positions[ic], positions[ic + 1], positions[ic + 2],
        );
        added += 1;
    }
    return added;
}

function applyReplacementsToTile(state, entry) {
    if (!state || !entry) return null;
    const res = resolveBakedTileReplacements({
        decoded: entry.decoded,
        offsetX: entry.offsetX,
        offsetZ: entry.offsetZ,
        anchorLon: state.anchorLon,
        anchorLat: state.anchorLat,
        compiledDecisions: state.replacementDecisions,
        proposalImpactIndex: state.proposalImpactIndex,
        clearanceRuns: state.clearanceRuns,
        displaceCoBoredSiding: state.displaceCoBoredSiding,
        isInsideCutout: isPointInsideBakedProjectCutout,
    });
    entry.replacementResult = res;
    entry.collision.setCollisionMask(res.collisionMask);

    // 1. Update solid surface mesh index buffers (never mutating `decoded.*.indices`)
    for (const [kind, slot] of entry.surfaceMeshes.entries()) {
        const retiredMask = res.surfaceRetiredTris?.get(kind) || null;
        const ghostMask = res.surfaceGhostTris?.get(kind) || null;
        if (!retiredMask && !ghostMask) {
            if (slot.mesh.geometry.getIndex() !== slot.baseIndexAttr) {
                slot.mesh.geometry.setIndex(slot.baseIndexAttr);
            }
            continue;
        }
        const filtered = buildFilteredIndexArray(slot.surface.indices, retiredMask, ghostMask);
        if (!filtered) {
            if (slot.mesh.geometry.getIndex() !== slot.baseIndexAttr) {
                slot.mesh.geometry.setIndex(slot.baseIndexAttr);
            }
        } else {
            slot.mesh.geometry.setIndex(new THREE.BufferAttribute(filtered, 1));
        }
    }

    // 2. Update solid buildings index buffer
    if (entry.buildingMesh && entry.buildingBaseIndexAttr) {
        if (!res.disabledBuildingTris) {
            if (entry.buildingMesh.geometry.getIndex() !== entry.buildingBaseIndexAttr) {
                entry.buildingMesh.geometry.setIndex(entry.buildingBaseIndexAttr);
            }
        } else {
            const filtered = buildFilteredIndexArray(entry.decoded.buildings.indices, res.disabledBuildingTris, null);
            if (!filtered) {
                if (entry.buildingMesh.geometry.getIndex() !== entry.buildingBaseIndexAttr) {
                    entry.buildingMesh.geometry.setIndex(entry.buildingBaseIndexAttr);
                }
            } else {
                entry.buildingMesh.geometry.setIndex(new THREE.BufferAttribute(filtered, 1));
            }
        }
    }

    // 3. Build ONE merged orange ghost mesh + building-only edge outlines when needed
    disposeTileReplacementGraphics(entry);
    const ghostFillPositions = [];
    const ghostBuildingPositions = [];
    if (res.disabledBuildingTris && entry.decoded.buildings) {
        appendMaskedTrianglePositions(
            entry.decoded.buildings.positions,
            entry.decoded.buildings.indices,
            res.disabledBuildingTris,
            ghostBuildingPositions,
        );
        for (let i = 0; i < ghostBuildingPositions.length; i += 1) {
            ghostFillPositions.push(ghostBuildingPositions[i]);
        }
    }
    if (res.surfaceGhostTris) {
        for (const [kind, mask] of res.surfaceGhostTris.entries()) {
            const slot = entry.surfaceMeshes.get(kind);
            if (!slot) continue;
            appendMaskedTrianglePositions(
                slot.surface.positions,
                slot.surface.indices,
                mask,
                ghostFillPositions,
            );
        }
    }
    if (ghostFillPositions.length > 0 && state.ghostFillMaterial) {
        const ghostGroup = new THREE.Group();
        ghostGroup.name = 'BakedReplacementGhosts';
        ghostGroup.visible = state.ghostVisibility === 'orange';
        ghostGroup.matrixAutoUpdate = false;
        ghostGroup.updateMatrix();

        const fillGeo = new THREE.BufferGeometry();
        fillGeo.setAttribute('position', new THREE.BufferAttribute(Float32Array.from(ghostFillPositions), 3));
        fillGeo.computeBoundingSphere();
        const fillMesh = new THREE.Mesh(fillGeo, state.ghostFillMaterial);
        fillMesh.name = 'BakedReplacementGhostFillMesh';
        fillMesh.renderOrder = 4;
        fillMesh.castShadow = false;
        fillMesh.receiveShadow = false;
        fillMesh.userData.proposalTrackDemolitionGhost = true;
        fillMesh.matrixAutoUpdate = false;
        fillMesh.updateMatrix();
        ghostGroup.add(fillMesh);
        entry.ghostGeometries.push(fillGeo);

        if (ghostBuildingPositions.length > 0 && state.ghostEdgeMaterial) {
            const bldgTmpGeo = new THREE.BufferGeometry();
            bldgTmpGeo.setAttribute('position', new THREE.BufferAttribute(Float32Array.from(ghostBuildingPositions), 3));
            const edgesGeo = new THREE.EdgesGeometry(bldgTmpGeo, 25);
            bldgTmpGeo.dispose();
            const edgeLines = new THREE.LineSegments(edgesGeo, state.ghostEdgeMaterial);
            edgeLines.name = 'BakedReplacementGhostEdgesMesh';
            edgeLines.renderOrder = 5;
            edgeLines.userData.proposalTrackDemolitionGhost = true;
            edgeLines.matrixAutoUpdate = false;
            edgeLines.updateMatrix();
            ghostGroup.add(edgeLines);
            entry.ghostGeometries.push(edgesGeo);
        }

        entry.group.add(ghostGroup);
        entry.ghostGroup = ghostGroup;
    }

    // 4. Activate or hide watertight portal mouth terrain/riser caps
    const portalCaps = entry.decoded.provenance?.portalCaps || [];
    entry.portalCapMeshes ||= new Map();
    for (let pIdx = 0; pIdx < portalCaps.length; pIdx += 1) {
        const wantVisible = Boolean(res.enabledPortalCaps?.[pIdx]);
        let capMesh = entry.portalCapMeshes.get(pIdx);
        if (wantVisible && !capMesh) {
            const cap = portalCaps[pIdx];
            if (cap?.positions?.length && cap?.indices?.length) {
                const capGeo = new THREE.BufferGeometry();
                capGeo.setAttribute('position', new THREE.BufferAttribute(cap.positions, 3));
                capGeo.setAttribute('normal', new THREE.BufferAttribute(cap.normals, 3));
                capGeo.setIndex(new THREE.BufferAttribute(cap.indices, 1));
                capGeo.computeBoundingSphere();
                capMesh = new THREE.Mesh(capGeo, state.materials.surfaces.terrain);
                capMesh.name = `BakedPortalCap:${pIdx}`;
                capMesh.receiveShadow = true;
                capMesh.castShadow = false;
                capMesh.matrixAutoUpdate = false;
                capMesh.updateMatrix();
                entry.group.add(capMesh);
                entry.portalCapMeshes.set(pIdx, capMesh);
            }
        }
        if (capMesh) capMesh.visible = wantVisible;
    }

    // 5. Filter tunnel distance wall markers when bore rings retire
    const rawMarkers = entry.decoded.tunnelMarkers || [];
    const retiredCount = res.retiredMarkerIndices?.size || 0;
    const prevRetiredCount = entry.lastRetiredMarkerCount || 0;
    if (rawMarkers.length > 0 && (retiredCount > 0 || prevRetiredCount > 0)) {
        disposeMarkerMeshes(entry.tunnelMarkerMeshes);
        entry.tunnelMarkerMeshes = [];
        const survivingMarkers = retiredCount > 0
            ? rawMarkers.filter((_, idx) => !res.retiredMarkerIndices.has(idx))
            : rawMarkers;
        if (survivingMarkers.length > 0) {
            const rebuilt = buildTunnelMarkerPlates(survivingMarkers);
            for (const m of rebuilt) {
                m.matrixAutoUpdate = false;
                m.updateMatrix();
                entry.group.add(m);
                entry.tunnelMarkerMeshes.push(m);
            }
        }
        entry.lastRetiredMarkerCount = retiredCount;
    }

    return res;
}

function syncReplacementUiAndDemolitions(state, { resetDemolitions = false } = {}) {
    if (!state) return;
    if (resetDemolitions) resetTrackDemolitions();
    let anyGhosts = false;
    const coBoredIds = new Set();
    let ghostedBuildingCount = 0;
    let activeCapCount = 0;

    for (const entry of state.resident.values()) {
        if (entry.ghostGroup) anyGhosts = true;
        const res = entry.replacementResult;
        if (!res) continue;
        for (const b of res.ghostedBuildings || []) {
            ghostedBuildingCount += 1;
            recordTrackDemolition(b.id, b.lat, b.lon);
        }
        for (const c of res.coBoredDisplacements || []) {
            for (const id of c.displacedOsmIds || []) coBoredIds.add(id);
        }
        if (res.enabledPortalCaps) {
            for (let i = 0; i < res.enabledPortalCaps.length; i += 1) {
                if (res.enabledPortalCaps[i]) activeCapCount += 1;
            }
        }
    }

    state.coBoredDisplacedOsmIds = coBoredIds;
    state.ghostedBuildingCount = ghostedBuildingCount;
    state.activePortalCapCount = activeCapCount;

    updateGhostVisibilityToggle({
        visible: anyGhosts,
        mode: state.ghostVisibility,
        onToggle: () => toggleBakedCityGhostVisibility(),
    });
    if (coBoredIds.size > 0) {
        showCoBoredReplacementNotice({
            count: coBoredIds.size,
            signature: [...coBoredIds].sort().join(','),
            displaced: state.displaceCoBoredSiding,
            onToggle: () => setBakedCityCoBoredDisplacement(!state.displaceCoBoredSiding),
        });
    } else {
        hideCoBoredReplacementNotice();
    }
}

function recomputeAllTileReplacements(state) {
    if (!state) return;
    state.clearanceRuns = extractProjectRailClearanceSamples(state.railFormation);
    for (const entry of state.resident.values()) {
        applyReplacementsToTile(state, entry);
    }
    syncReplacementUiAndDemolitions(state, { resetDemolitions: true });
}

function filterAmbientNetworkForReplacements(state, network) {
    if (!state || !network?.trains?.length) return network;
    const hasReplace = state.replacementDecisions?.some(d => d.action === 'replace');
    const displacedIds = state.displaceCoBoredSiding ? state.coBoredDisplacedOsmIds : null;
    if (!hasReplace && (!displacedIds || displacedIds.size === 0)) return network;
    const filteredTrains = subtractReplacedRailRoutes(network.trains, {
        isSegmentReplaced: (a, b, meta) => {
            if (displacedIds && meta.osmId && displacedIds.has(meta.osmId)) return true;
            if (!hasReplace) return false;
            const la = geoToLocal(a[0], a[1], state.anchorLon, state.anchorLat);
            const lb = geoToLocal(b[0], b[1], state.anchorLon, state.anchorLat);
            const mx = (la.x + lb.x) * 0.5;
            const mz = (la.z + lb.z) * 0.5;
            const tx = lb.x - la.x;
            const tz = lb.z - la.z;
            return Boolean(matchPointTangentToDecisions(
                mx, mz, tx, tz, meta.ref, state.replacementDecisions, { mode: 'rail' },
            ));
        },
    });
    return { ...network, trains: filteredTrains };
}

export function setBakedCityGhostVisibility(mode) {
    if (!active) return 'orange';
    const next = mode === 'hidden' ? 'hidden' : 'orange';
    if (active.ghostVisibility === next) return next;
    active.ghostVisibility = next;
    const show = next === 'orange';
    for (const entry of active.resident.values()) {
        if (entry.ghostGroup) entry.ghostGroup.visible = show;
    }
    syncReplacementUiAndDemolitions(active);
    return next;
}

export function toggleBakedCityGhostVisibility() {
    if (!active) return 'orange';
    return setBakedCityGhostVisibility(active.ghostVisibility === 'orange' ? 'hidden' : 'orange');
}

export function setBakedCityCoBoredDisplacement(displace) {
    if (!active) return true;
    const next = Boolean(displace);
    if (active.displaceCoBoredSiding === next) return next;
    active.displaceCoBoredSiding = next;
    recomputeAllTileReplacements(active);
    return next;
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
    // The tile that holds the point; a neighbour's exact surfaces end at its border, so one
    // that only comes within half a metre answers just while the right tile is not loaded.
    let near = null;
    for (const entry of state.resident.values()) {
        const { spanX, spanZ } = entry.decoded;
        const lx = x - entry.offsetX;
        const lz = z - entry.offsetZ;
        if (lx >= 0 && lx <= spanX && lz >= 0 && lz <= spanZ) return { entry, lx, lz };
        if (!near && lx >= -0.5 && lx <= spanX + 0.5 && lz >= -0.5 && lz <= spanZ + 0.5) near = { entry, lx, lz };
    }
    return near;
}

// Returns all resident tiles whose padded bounds cover (x, z) so wide cross-tile
// tunnel floors and bridge decks stay 100% continuous right across 4-tile corners.
function queryRoofAcrossResident(state, x, z, maxY, opts) {
    if (!state) return null;
    let best = -Infinity;
    for (const entry of state.resident.values()) {
        const lx = x - entry.offsetX;
        const lz = z - entry.offsetZ;
        if (lx < -16 || lx > entry.decoded.spanX + 16
            || lz < -16 || lz > entry.decoded.spanZ + 16) continue;
        const y = entry.collision.roofYAt(x, z, maxY, opts);
        if (Number.isFinite(y) && y > best && y <= maxY) best = y;
    }
    return best > -Infinity ? best : null;
}

function findExactGroundAtLocal(state, x, z) {
    if (!state) return null;
    let fallback = null;
    for (const entry of state.resident.values()) {
        const { spanX, spanZ } = entry.decoded;
        const lx = x - entry.offsetX;
        const lz = z - entry.offsetZ;
        if (lx < -0.5 || lx > spanX + 0.5 || lz < -0.5 || lz > spanZ + 0.5) continue;
        const exact = entry.collision.groundAt(x, z);
        if (!exact) continue;
        if (lx >= 0 && lx <= spanX && lz >= 0 && lz <= spanZ) return exact;
        if (!fallback) fallback = exact;
    }
    return fallback;
}

function findExactGroundYAtLocal(state, x, z, maxY = Infinity) {
    if (!state) return null;
    let fallback = null;
    for (const entry of state.resident.values()) {
        const { spanX, spanZ } = entry.decoded;
        const lx = x - entry.offsetX;
        const lz = z - entry.offsetZ;
        if (lx < -0.5 || lx > spanX + 0.5 || lz < -0.5 || lz > spanZ + 0.5) continue;
        const y = entry.collision.groundYAt(x, z, maxY);
        if (!Number.isFinite(y)) continue;
        if (lx >= 0 && lx <= spanX && lz >= 0 && lz <= spanZ) return y;
        if (fallback === null) fallback = y;
    }
    return fallback;
}

export function bakedCityGroundAtLocal(x, z) {
    const exact = findExactGroundAtLocal(active, x, z);
    if (exact) return exact;
    const hit = findEntryAtLocal(active, x, z);
    if (!hit) return null;
    const gridY = sampleTileHeightGrid(hit.entry.decoded, hit.lx, hit.lz);
    return Number.isFinite(gridY) ? { y: gridY, kind: 'terrain' } : null;
}

export function bakedCityTerrainHeightAtLocal(x, z) {
    const exactY = findExactGroundYAtLocal(active, x, z);
    if (Number.isFinite(exactY)) return exactY;
    const hit = findEntryAtLocal(active, x, z);
    if (!hit) return null;
    return sampleTileHeightGrid(hit.entry.decoded, hit.lx, hit.lz);
}

export function bakedCityWaterYAtLocal(x, z) {
    const g = bakedCityGroundAtLocal(x, z);
    return g?.kind === 'water' && Number.isFinite(g.y) ? g.y : null;
}

export function bakedCityVehicleRoofAtLocal(x, z, maxY = Infinity) {
    return active?.cityLife?.getVehicleRoofSupportAt?.(x, z, maxY) || null;
}

export function bakedCitySupportYAtLocal(x, z, { maxY = Infinity, walkerY = null, drivableOnly = false } = {}) {
    const insideProjectCut = isPointInsideBakedProjectCutout(x, z, walkerY);
    const hit = findEntryAtLocal(active, x, z);
    const exactY = insideProjectCut ? null : findExactGroundYAtLocal(active, x, z, maxY);
    // When exactY is null, the surface ground was intentionally carved open (a tunnel mouth):
    // check bridge/tunnel floor FIRST and never let the uncarved heightGrid hill slope steal
    // the walker or train upward onto the tunnel roof!
    let best = (Number.isFinite(exactY) && exactY <= maxY) ? exactY : -Infinity;
    const roofY = queryRoofAcrossResident(active, x, z, maxY, { bridgeOnly: drivableOnly });
    if (Number.isFinite(roofY) && roofY > best && roofY <= maxY) best = roofY;
    if (active?.models?.length) {
        for (const m of active.models) {
            if (!m.collision) continue;
            if (drivableOnly && m.civil?.role !== 'bespoke-civil') continue;
            const r = (m.radiusM || 60) + 12;
            if (Math.abs(x - m.sceneX) > r || Math.abs(z - m.sceneZ) > r) continue;
            const lmRoofY = m.collision.roofYAt(x, z, maxY);
            if (Number.isFinite(lmRoofY) && lmRoofY > best && lmRoofY <= maxY) best = lmRoofY;
        }
    }
    if (!drivableOnly && Number.isFinite(walkerY)) {
        // Require the walker's feet to already be within 0.55 m of a vehicle roof
        // (via jetpack, jumping from an edge, or already riding on top) so passing
        // street cars never scoop up or spawn-kidnap a standing pedestrian.
        const roofMaxY = Math.min(maxY, walkerY + 0.55);
        const vehRoof = active?.cityLife?.getVehicleRoofSupportAt?.(x, z, roofMaxY);
        if (vehRoof && Number.isFinite(vehRoof.y) && vehRoof.y > best && vehRoof.y <= roofMaxY) {
            best = vehRoof.y;
        }
    }
    if (best === -Infinity && !insideProjectCut) {
        const fallbackY = Number.isFinite(exactY)
            ? exactY
            : (hit ? sampleTileHeightGrid(hit.entry.decoded, hit.lx, hit.lz) : null);
        // Never teleport a walker upward through a tunnel ceiling onto a street > 1 m above maxY!
        if (Number.isFinite(fallbackY) && (!Number.isFinite(walkerY) || fallbackY <= maxY + 1.0)) {
            best = fallbackY;
        }
    }
    return best > -Infinity ? best : null;
}

export function bakedCityPropsNear(kind, x, z, radiusM = 180) {
    if (!active) return [];
    const rSq = radiusM * radiusM;
    const out = [];
    for (const entry of active.resident.values()) {
        const props = entry.decoded?.props;
        if (!props || !props.length) continue;
        const ox = entry.offsetX;
        const oz = entry.offsetZ;
        for (let i = 0; i < props.length; i += 6) {
            if (Math.round(props[i]) !== kind) continue;
            const px = ox + props[i + 1];
            const py = props[i + 2];
            const pz = oz + props[i + 3];
            const dx = px - x;
            const dz = pz - z;
            if (dx * dx + dz * dz <= rSq) {
                out.push({ x: px, y: py, z: pz, yaw: props[i + 4], scale: props[i + 5] });
            }
        }
    }
    return out;
}

export function bakedCityTopologySnapshot() {
    if (!active?.compiledTopology) return null;
    return active.compiledTopology;
}

export function bakedCityNotifyPlayerHorn(x, z) {
    return active?.cityLife?.notifyPlayerHorn?.(x, z) || 0;
}

export function bakedCityActiveSignals() {
    return active?.cityLife?.getActiveSignals?.() || [];
}

export function bakedCityNearbyDog(x, z, y = null) {
    return active?.cityLife?.getNearbyDog?.(x, z, y) || null;
}

export function bakedCityPetDog(id, kind = 'pat') {
    return active?.cityLife?.petNearbyDog?.(id, kind) || false;
}

export function bakedCityHoldDog(id, held) {
    active?.cityLife?.holdDogInteraction?.(id, held);
}

export function bakedCityNearbyCar(x, z, maxDistM = 5.4) {
    return active?.cityLife?.getNearbyCar?.(x, z, maxDistM) || null;
}

export function bakedCityClaimCar(id) {
    return active?.cityLife?.claimCar?.(id) || false;
}

export function bakedCityTrafficObstaclesNear(x, z, radiusM = 120, excludeId = null) {
    return active?.cityLife?.getTrafficObstaclesNear?.(x, z, radiusM, excludeId) || [];
}

export function bakedCityClaimTrafficCarForPhysics(id) {
    return active?.cityLife?.claimTrafficCarForPhysics?.(id) || null;
}

export function bakedCityGetPromotedTrafficTarget(id) {
    return active?.cityLife?.getPromotedTrafficTarget?.(id) || null;
}

export function bakedCitySyncPromotedTrafficCar(id, pose) {
    return active?.cityLife?.syncPromotedTrafficCar?.(id, pose) || false;
}

export function bakedCityReleaseTrafficCarFromPhysics(id, pose) {
    return active?.cityLife?.releaseTrafficCarFromPhysics?.(id, pose) || false;
}

export function bakedCityNearbyTram(x, z, maxDistM = 5.6) {
    return active?.cityLife?.getNearbyTram?.(x, z, maxDistM) || null;
}

export function bakedCityClaimTram(id) {
    return active?.cityLife?.claimTram?.(id) || false;
}

export function bakedCitySpawnAndClaimTram(x, z, headingDeg = null, maxDistM = 480) {
    return active?.cityLife?.spawnAndClaimTramNear?.(x, z, headingDeg, maxDistM) || null;
}

export function bakedCityReleaseTram() {
    return active?.cityLife?.releaseTram?.() || null;
}

export function bakedCitySetTramInput(input) {
    return active?.cityLife?.setTramDriveInput?.(input) || null;
}

export function bakedCityDrivenTramPose() {
    return active?.cityLife?.getDrivenTramPose?.() || null;
}

export function bakedCityNearbyBoat(x, z, maxDistM = 11.5) {
    return active?.cityLife?.getNearbyBoat?.(x, z, maxDistM) || null;
}

export function bakedCityClaimBoat(id) {
    return active?.cityLife?.claimBoat?.(id) || false;
}

export function bakedCityReleaseBoat() {
    return active?.cityLife?.releaseBoat?.() || null;
}

export function bakedCitySetBoatInput(input) {
    active?.cityLife?.setBoatDriveInput?.(input);
}

export function bakedCityDrivenBoatPose() {
    return active?.cityLife?.getDrivenBoatPose?.() || null;
}

export function bakedCityCheckVehicleBreakables(vehiclePose) {
    const state = active;
    if (!state || !vehiclePose || !Number.isFinite(vehiclePose.x) || !Number.isFinite(vehiclePose.z)) {
        return { hitCount: 0, speedRetention: 1.0 };
    }
    const candidates = [];
    for (const entry of state.resident.values()) {
        if (!entry.breakables?.length) continue;
        const lx = vehiclePose.x - entry.offsetX;
        const lz = vehiclePose.z - entry.offsetZ;
        if (lx < -12 || lx > entry.decoded.spanX + 12 || lz < -12 || lz > entry.decoded.spanZ + 12) continue;
        for (let i = 0; i < entry.breakables.length; i += 1) {
            const b = entry.breakables[i];
            if (!b.broken) candidates.push(b);
        }
    }
    if (candidates.length === 0) return { hitCount: 0, speedRetention: 1.0 };

    const { hits, speedRetention } = checkVehicleBreakableHits(vehiclePose, candidates);
    if (hits.length === 0) return { hitCount: 0, speedRetention: 1.0 };

    for (const hit of hits) {
        const prop = hit.prop;
        if (prop.broken) continue;
        prop.broken = true;
        prop.hideInstance?.();
        const debris = createDebrisPiecesForBreak(prop, hit);
        state.debris?.addPieces(debris);
        playBreakSound({
            material: hit.spec?.soundMaterial || prop.kind,
            x: prop.x,
            y: prop.y + 0.8,
            z: prop.z,
            impactSpeedMps: hit.impactSpeedMps,
            secondary: false,
        });
    }
    return { hitCount: hits.length, speedRetention };
}

// Blits the worker-precomputed 128x128 dark-themed minimap bitmap into a cached
// canvas in <0.1 ms (zero main-thread triangle rasterization).
function getTileMinimapCanvas(entry) {
    if (entry.minimapCanvas) return entry.minimapCanvas;
    if (typeof document === 'undefined' || !entry?.decoded) return null;
    const mapData = entry.decoded.minimap || buildTileMinimapPixels(entry.decoded, { mapSize: 128 });
    if (!mapData?.pixels?.length) return null;
    const size = mapData.size || 128;
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const mctx = canvas.getContext('2d');
    if (!mctx) return null;
    const imgData = mctx.createImageData(size, size);
    imgData.data.set(mapData.pixels);
    mctx.putImageData(imgData, 0, 0);
    entry.minimapCanvas = canvas;
    return canvas;
}

export function bakedCityMinimapRevision() {
    return active ? (active.minimapRevision || 0) : 0;
}

export function drawBakedCityMinimap(targetCtx, toScreen, viewport = null) {
    if (!active || !targetCtx || typeof toScreen !== 'function') return false;
    let drew = false;
    for (const entry of active.resident.values()) {
        const dec = entry.decoded;
        if (!dec) continue;
        const x0 = entry.offsetX;
        const z0 = entry.offsetZ;
        const x1 = x0 + dec.spanX;
        const z1 = z0 + dec.spanZ;
        if (viewport && (x1 < viewport.minX || x0 > viewport.maxX || z1 < viewport.minZ || z0 > viewport.maxZ)) {
            continue;
        }
        const tileCanvas = getTileMinimapCanvas(entry);
        if (!tileCanvas) continue;
        const p0 = toScreen(x0, z0);
        const p1 = toScreen(x1, z1);
        const w = p1.sx - p0.sx;
        const h = p1.sy - p0.sy;
        if (w <= 0.5 || h <= 0.5) continue;
        targetCtx.drawImage(tileCanvas, p0.sx, p0.sy, w + 0.6, h + 0.6);
        drew = true;
    }
    return drew;
}

export function bakedCityAudioObstaclesNear(x, z, radiusM = 110) {
    if (!active?.cityLife?.getAudioObstaclesNear) return [];
    return active.cityLife.getAudioObstaclesNear(x, z, radiusM);
}

export function bakedCitySoundSurfaceAt(x, z) {
    if (!active) return { surface: 'asphalt', major: false };
    const ground = bakedCityGroundAtLocal(x, z);
    if (ground?.kind === 'water') return { surface: 'water', major: false };
    const roadOrTram = active.cityLife?.soundSurfaceAt?.(x, z);
    if (roadOrTram) return roadOrTram;
    // Detect park/green areas by nearby baked trees so park breeze & soft grass footsteps trigger.
    const hit = findEntryAtLocal(active, x, z);
    if (hit?.entry?.decoded?.trees?.length) {
        const trees = hit.entry.decoded.trees;
        const ox = hit.entry.offsetX;
        const oz = hit.entry.offsetZ;
        let nearbyTrees = 0;
        for (let i = 0; i < trees.length; i += 5) {
            const dx = ox + trees[i] - x;
            const dz = oz + trees[i + 2] - z;
            if (dx * dx + dz * dz <= 16 * 16) {
                nearbyTrees += 1;
                if (nearbyTrees >= 2) return { surface: 'grass', major: false };
            }
        }
    }
    return { surface: 'stone', major: false };
}

export function bakedCityEntrancesNear(x, z, radiusM = 2.6, walkerY = null) {
    if (!active) return [];
    const gy = bakedCityTerrainHeightAtLocal(x, z);
    // When underground inside a tunnel bore, surface buildings overhead must never offer a street door.
    if (Number.isFinite(walkerY) && Number.isFinite(gy) && walkerY < gy - 2.2) return [];
    const baseHint = Number.isFinite(gy) ? gy : 0;
    const footprints = bakedCityBuildingFootprintsNear(x, z, radiusM + 2.5, {
        minY: baseHint - 1.5,
        maxY: baseHint + 4.5,
    });
    let best = null;
    let bestDist = radiusM;
    for (const fp of footprints) {
        for (const seg of fp.segments || []) {
            const dx = seg.bx - seg.ax;
            const dz = seg.bz - seg.az;
            const len = Math.hypot(dx, dz);
            if (len < 2.2) continue;
            const tx = dx / len;
            const tz = dz / len;
            const t = Math.max(1.0 / len, Math.min(1 - 1.0 / len, ((x - seg.ax) * dx + (z - seg.az) * dz) / (len * len)));
            const px = seg.ax + dx * t;
            const pz = seg.az + dz * t;
            const dist = Math.hypot(x - px, z - pz);
            if (dist >= bestDist) continue;
            bestDist = dist;
            // Inward direction points away from the walker across the wall.
            let ix = -tz;
            let iz = tx;
            if ((x - px) * ix + (z - pz) * iz > 0) { ix = -ix; iz = -iz; }
            best = { objectId: fp.objectId, px, pz, tx, tz, ix, iz, seg, len };
        }
    }
    if (!best) return [];

    const isModel = String(best.objectId).startsWith('model:');
    const modelId = isModel ? String(best.objectId).slice('model:'.length) : null;
    const modelRecord = modelId ? active.models?.find(m => m.id === modelId) : null;
    const halfSpan = Math.max(4.5, Math.min(10.0, best.len * 0.48));
    const depth = modelRecord ? Math.max(10, Math.min(18, modelRecord.radiusM || 12)) : 10;
    const p0 = [best.px - best.tx * halfSpan, best.pz - best.tz * halfSpan];
    const p1 = [best.px + best.tx * halfSpan, best.pz + best.tz * halfSpan];
    const p2 = [p1[0] + best.ix * depth, p1[1] + best.iz * depth];
    const p3 = [p0[0] + best.ix * depth, p0[1] + best.iz * depth];
    const floorY = Math.max(baseHint + 0.14, best.seg.baseY);
    const topY = Math.max(floorY + 3.4, Math.min(floorY + 24, best.seg.topY));

    const bakedSource = {
        rings: [[p0, p1, p2, p3]],
        baseY: floorY,
        topY,
        walls: [],
        entrance: {
            wallX: best.px,
            wallZ: best.pz,
            y: floorY,
            doorWidthM: 1.6,
            doorHeightM: 2.5,
        },
        terrainYAt: bakedCityTerrainHeightAtLocal,
        setExteriorHidden(hidden) {
            if (!modelRecord) return 0;
            let count = 0;
            for (const level of MODEL_LEVELS) {
                const slot = modelRecord.levels[level];
                if (!slot?.mesh) continue;
                slot.mesh.visible = !hidden && modelRecord.drawn === level;
                count += 1;
            }
            return count;
        },
    };
    return [{
        objectId: best.objectId,
        x: best.px,
        z: best.pz,
        bakedSource,
    }];
}

export function bakedCitySpawnYAtLocal(x, z) {
    const y = bakedCityTerrainHeightAtLocal(x, z);
    return Number.isFinite(y) ? y + 0.14 : null;
}

// If a free-roam spawn lands inside a solid building footprint (common where coarse
// Overture footprints cover narrow old-town squares/courtyards), spiral outward to
// the nearest open street point with no building roof overhead.
export function bakedCityExteriorSpawnAtLocal(x, z) {
    const hit0 = findEntryAtLocal(active, x, z);
    if (!hit0) return null;
    const g0 = bakedCityTerrainHeightAtLocal(x, z);
    if (!Number.isFinite(g0)) return null;
    const isInsideBuilding = (px, pz, gy) => {
        const h = findEntryAtLocal(active, px, pz);
        if (!h) return false;
        const roofY = h.entry.collision.roofYAt(px, pz, Infinity);
        if (Number.isFinite(roofY) && roofY > gy + 1.8) return true;
        if (active?.models?.length) {
            for (const m of active.models) {
                if (!m.collision) continue;
                const r = (m.radiusM || 60) + 6;
                if (Math.abs(px - m.sceneX) > r || Math.abs(pz - m.sceneZ) > r) continue;
                const lmRoofY = m.collision.roofYAt(px, pz, Infinity);
                if (Number.isFinite(lmRoofY) && lmRoofY > gy + 1.8) return true;
            }
        }
        return false;
    };
    if (!isInsideBuilding(x, z, g0)) return null;
    for (let rad = 3; rad <= 36; rad += 3) {
        for (let k = 0; k < 16; k += 1) {
            const ang = (k / 16) * Math.PI * 2;
            const px = x + Math.cos(ang) * rad;
            const pz = z + Math.sin(ang) * rad;
            const ground = bakedCityGroundAtLocal(px, pz);
            if (!ground || ground.kind === 'water' || !Number.isFinite(ground.y)) continue;
            if (Math.abs(ground.y - g0) > 2.8) continue;
            if (!isInsideBuilding(px, pz, ground.y)) {
                return { x: px, z: pz, y: ground.y + 0.14 };
            }
        }
    }
    return null;
}

export function bakedCityBuildingFootprintsNear(x, z, radiusM, verticalRange = null, { excludeBespokeCivilWithTrimesh = false } = {}) {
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
        // Bespoke civil structures (bridges, interchanges, viaducts) publish true 3D
        // sloped trimesh barriers via road-surfaces so sloped under-deck girders never
        // flatten into axis-aligned wall boxes protruding through the carriageway.
        if (excludeBespokeCivilWithTrimesh && m.civil?.role === 'bespoke-civil' && m.civilColliderParts) continue;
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
    }, { excludeBespokeCivilWithTrimesh: true });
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
        ghostVisibility: active.ghostVisibility,
        displaceCoBoredSiding: active.displaceCoBoredSiding,
        ghostedBuildings: active.ghostedBuildingCount || 0,
        activePortalCaps: active.activePortalCapCount || 0,
        coBoredDisplacedOsmIds: active.coBoredDisplacedOsmIds ? [...active.coBoredDisplacedOsmIds] : [],
        life: active.cityLife?.stats() || null,
    };
}

// Exclude vertical curb faces from upward-rewound road support trimeshes; include
// flat sidewalk slabs so mounting a curb lands on exact triangulated surface heights.
const BAKED_DRIVABLE_SURFACE_KINDS = new Set(['bridgeDeck', 'asphalt', 'tramBed', 'sidewalk']);
const BAKED_WALKABLE_EXTRA_SURFACE_KINDS = new Set(['cycleway', 'footpath', 'platform']);
// Exact non-road ground partition surfaces for the GTA terrain collider (disjoint from
// BAKED_DRIVABLE_SURFACE_KINDS, so terrain never bridges ramps across depressed roads).
const BAKED_TERRAIN_SURFACE_KINDS = new Set([
    'terrain', 'greenery', 'footpath', 'cycleway', 'platform', 'rail', 'passage', 'water',
]);
const BAKED_OUTER_ROAD_TERRAIN_KINDS = new Set(['asphalt', 'sidewalk', 'tramBed']);
const BAKED_OUTER_ROAD_TERRAIN_MIN_RADIUS_M = 106;

function getEntryTerrainColliderParts(entry) {
    if (entry.terrainColliderParts) return entry.terrainColliderParts;
    const parts = [];
    const ox = entry.offsetX;
    const oz = entry.offsetZ;
    for (const s of entry.decoded?.surfaces || []) {
        const kind = s?.kind;
        const isTerrain = BAKED_TERRAIN_SURFACE_KINDS.has(kind);
        const isOuterRoad = !isTerrain && BAKED_OUTER_ROAD_TERRAIN_KINDS.has(kind);
        if ((!isTerrain && !isOuterRoad) || !s.positions?.length || !s.indices?.length) continue;
        const pos = s.positions;
        let minX = Infinity;
        let maxX = -Infinity;
        let minZ = Infinity;
        let maxZ = -Infinity;
        for (let i = 0; i < pos.length; i += 3) {
            const wx = ox + pos[i];
            const wz = oz + pos[i + 2];
            if (wx < minX) minX = wx;
            if (wx > maxX) maxX = wx;
            if (wz < minZ) minZ = wz;
            if (wz > maxZ) maxZ = wz;
        }
        if (!Number.isFinite(minX)) continue;
        parts.push({
            kind,
            offsetX: ox,
            offsetZ: oz,
            minRadiusM: isOuterRoad ? BAKED_OUTER_ROAD_TERRAIN_MIN_RADIUS_M : 0,
            bounds: { minX, maxX, minZ, maxZ },
            positions: pos,
            indices: s.indices,
        });
    }
    entry.terrainColliderParts = parts;
    return parts;
}

function getEntryRoadColliderParts(entry) {
    if (entry.roadColliderParts) return entry.roadColliderParts;
    const drivable = [];
    const all = [];
    const ox = entry.offsetX;
    const oz = entry.offsetZ;
    // Order bridgeDeck first so elevated spans and tunnel floors always lead local queries.
    const surfaces = (entry.decoded?.surfaces || []).slice().sort((a, b) => (
        (a?.kind === 'bridgeDeck' ? 0 : 1) - (b?.kind === 'bridgeDeck' ? 0 : 1)
    ));
    for (let sIdx = 0; sIdx < surfaces.length; sIdx += 1) {
        const s = surfaces[sIdx];
        const kind = s?.kind;
        const isDrivable = BAKED_DRIVABLE_SURFACE_KINDS.has(kind);
        const isWalkableExtra = !isDrivable && BAKED_WALKABLE_EXTRA_SURFACE_KINDS.has(kind);
        if ((!isDrivable && !isWalkableExtra) || !s.positions?.length || !s.indices?.length) continue;
        const src = s.positions;
        const positions = new Float32Array(src.length);
        let minX = Infinity;
        let maxX = -Infinity;
        let minZ = Infinity;
        let maxZ = -Infinity;
        for (let i = 0; i < src.length; i += 3) {
            const wx = src[i] + ox;
            const wy = src[i + 1];
            const wz = src[i + 2] + oz;
            positions[i] = wx;
            positions[i + 1] = wy;
            positions[i + 2] = wz;
            if (wx < minX) minX = wx;
            if (wx > maxX) maxX = wx;
            if (wz < minZ) minZ = wz;
            if (wz > maxZ) maxZ = wz;
        }
        if (!Number.isFinite(minX)) continue;
        const part = Object.freeze({
            id: `baked-road:${entry.key}:${kind}:${sIdx}`,
            osmId: `${entry.key}:${kind}`,
            kind,
            bounds: Object.freeze({ minX, minZ, maxX, maxZ }),
            positions,
            indices: s.indices,
        });
        if (isDrivable) drivable.push(part);
        all.push(part);
    }
    entry.roadColliderParts = { drivable, all };
    return entry.roadColliderParts;
}

function isEntryWithinRadius(entry, x, z, radiusM) {
    return !(x + radiusM < entry.offsetX - 24
        || x - radiusM > entry.offsetX + entry.decoded.spanX + 24
        || z + radiusM < entry.offsetZ - 24
        || z - radiusM > entry.offsetZ + entry.decoded.spanZ + 24);
}

export function bakedCityRoadSurfaceRevision(x, z, radiusM) {
    if (!active) return 0;
    if (!Number.isFinite(x) || !Number.isFinite(z) || !(radiusM > 0)) {
        return active.roadSurfaceRevision || 1;
    }
    // Scope revision locally so distant tiles streaming 800 m away never abort an
    // in-progress local Rapier ground collider preparation.
    let hash = 2166136261;
    const mix = (n) => {
        hash ^= (n | 0);
        hash = Math.imul(hash, 16777619);
    };
    for (const entry of active.resident.values()) {
        if (!isEntryWithinRadius(entry, x, z, radiusM)) continue;
        mix(entry.loadSeq || 1);
    }
    for (const m of active.models || []) {
        if (m.civil?.role !== 'bespoke-civil' || !m.civilColliderParts) continue;
        const reach = (m.radiusM || 60) + radiusM + 24;
        if (Math.abs(x - m.sceneX) > reach || Math.abs(z - m.sceneZ) > reach) continue;
        mix(m.civilColliderSeq || 1);
    }
    return (hash >>> 0) || 1;
}

export function bakedCityRoadSurfacePartsNear(x, z, radiusM, { drivableOnly = false } = {}) {
    if (!active || !Number.isFinite(x) || !Number.isFinite(z) || !(radiusM > 0)) return [];
    const out = [];
    for (const entry of active.resident.values()) {
        if (!isEntryWithinRadius(entry, x, z, radiusM)) continue;
        const cached = getEntryRoadColliderParts(entry);
        const list = drivableOnly ? cached.drivable : cached.all;
        for (let i = 0; i < list.length; i += 1) {
            const p = list[i];
            const b = p.bounds;
            if (x + radiusM < b.minX || x - radiusM > b.maxX || z + radiusM < b.minZ || z - radiusM > b.maxZ) {
                continue;
            }
            out.push(p);
        }
    }
    // Export bespoke-civil landmark 3D support slabs (raised bridge sidewalks,
    // shoulders, medians, ramp aprons) and exact 3D sloped barriers (railings,
    // parapets, piers, under-deck girders) directly into the local Rapier bubble.
    for (const m of active.models || []) {
        if (m.civil?.role !== 'bespoke-civil' || !m.civilColliderParts) continue;
        const { support, barriers } = m.civilColliderParts;
        for (const p of [support, barriers]) {
            if (!p) continue;
            const b = p.bounds;
            if (x + radiusM < b.minX || x - radiusM > b.maxX || z + radiusM < b.minZ || z - radiusM > b.maxZ) {
                continue;
            }
            out.push(p);
        }
    }
    return out;
}

function createTerrainReferenceAdapter(state, ctx) {
    const sampleGround = (x, z) => {
        const y = bakedCityTerrainHeightAtLocal(x, z);
        if (Number.isFinite(y)) return y;
        const sup = bakedCitySupportYAtLocal(x, z, { drivableOnly: true });
        return Number.isFinite(sup) ? sup : null;
    };
    const evidenceSceneYAt = (lat, lon) => {
        if (!active || !Number.isFinite(lat) || !Number.isFinite(lon)) return null;
        const p = geoToLocal(lon, lat, active.anchorLon, active.anchorLat);
        return sampleGround(p.x, p.z);
    };
    const captureReadSnapshot = () => {
        // Freeze the currently resident tile list so Rapier collider sampling
        // reads an immutable set of decoded ground meshes across cooperative steps.
        // Using `collision.groundYAt` respects carved tunnel mouths (returning null
        // inside open portal cutouts so terrain never walls off an underpass) and
        // avoids lifting coarse 8 m height-grid vertices above recessed road asphalt.
        const entries = active ? Array.from(active.resident.values()) : [];
        const rev = active ? (active.nearTerrainRevision || entries.length) : 0;
        const evidenceSceneYAtLocal = (x, z) => {
            // Pass 1: query exact triangulated ground (recessed asphalt, sidewalk, etc.)
            // across ALL containing/bordering tiles before falling back to coarse heightGrid
            // so a neighboring tile's un-recessed heightGrid never shadows an adjacent road.
            let fallbackEntry = null;
            let fallbackLx = 0;
            let fallbackLz = 0;
            for (let i = 0; i < entries.length; i += 1) {
                const entry = entries[i];
                const lx = x - entry.offsetX;
                const lz = z - entry.offsetZ;
                if (lx >= -0.5 && lx <= entry.decoded.spanX + 0.5
                    && lz >= -0.5 && lz <= entry.decoded.spanZ + 0.5) {
                    const exact = entry.collision?.groundYAt?.(x, z, Infinity);
                    if (Number.isFinite(exact)) return exact;
                    const inside = lx >= 0 && lx <= entry.decoded.spanX
                        && lz >= 0 && lz <= entry.decoded.spanZ;
                    if (!fallbackEntry || inside) {
                        fallbackEntry = entry;
                        fallbackLx = lx;
                        fallbackLz = lz;
                    }
                }
            }
            if (!fallbackEntry) return null;
            // Inside a tile where `exact` is null, the surface was intentionally
            // carved open (a tunnel/underpass mouth) — return null so the terrain
            // collider leaves the opening clear for vehicles entering the bore.
            if (fallbackLx >= 0.5 && fallbackLx <= fallbackEntry.decoded.spanX - 0.5
                && fallbackLz >= 0.5 && fallbackLz <= fallbackEntry.decoded.spanZ - 0.5
                && fallbackEntry.decoded?.tunnelMarkers?.length) {
                return null;
            }
            const g = sampleTileHeightGrid(fallbackEntry.decoded, fallbackLx, fallbackLz);
            return Number.isFinite(g) ? g : null;
        };
        const exactTerrainPartsForBounds = (bounds) => {
            if (!bounds || entries.length === 0) return null;
            const out = [];
            let coveredTiles = 0;
            for (let i = 0; i < entries.length; i += 1) {
                const entry = entries[i];
                const minX = entry.offsetX;
                const maxX = entry.offsetX + entry.decoded.spanX;
                const minZ = entry.offsetZ;
                const maxZ = entry.offsetZ + entry.decoded.spanZ;
                if (maxX < bounds.minX || minX > bounds.maxX || maxZ < bounds.minZ || minZ > bounds.maxZ) {
                    continue;
                }
                coveredTiles += 1;
                const parts = getEntryTerrainColliderParts(entry);
                for (let j = 0; j < parts.length; j += 1) out.push(parts[j]);
            }
            return coveredTiles > 0 ? out : null;
        };
        return ownReadSnapshot({
            contract: 'station3d-ground-read-snapshot-v1',
            revision: rev,
            bounded: true,
            anchorHeightM: 0,
            isAvailable: true,
            evidenceSceneYAtLocal,
            sceneYAtLocal: evidenceSceneYAtLocal,
            exactTerrainPartsForBounds,
            absoluteToSceneY: (absY) => absY,
            sampleStepMAtLocal: () => 2,
            sampleStepMForBounds: () => 4,
        }, []);
    };
    return Object.freeze({
        get revision() { return active === state ? (state.nearTerrainRevision || state.resident.size) : 0; },
        anchorHeightM: 0,
        isAvailable: true,
        sceneYAtLocal: sampleGround,
        evidenceSceneYAtLocal: sampleGround,
        evidenceSceneYAt,
        heightAtLocal: sampleGround,
        absoluteToSceneY: (absY) => absY,
        sampleStepMAtLocal: () => 2,
        sampleStepMForBounds: () => 4,
        onChange(listener) {
            if (typeof listener !== 'function' || !state?.terrainListeners) return () => {};
            state.terrainListeners.add(listener);
            return () => { state.terrainListeners.delete(listener); };
        },
        setRailFormation(model) {
            if (active !== state) return;
            state.railFormation = model || null;
            ctx?.onRailFormationPublished?.(model || null);
            updateBakedProjectCutoutsFromRailFormation(model || null);
            recomputeAllTileReplacements(state);
        },
        captureReadSnapshot,
    });
}

function getCameraForwardXZ() {
    if (!camera || typeof camera.getWorldDirection !== 'function') return null;
    camera.getWorldDirection(_camDirTmp);
    const len = Math.hypot(_camDirTmp.x, _camDirTmp.z);
    if (len < 1e-4) return null;
    return { x: _camDirTmp.x / len, z: _camDirTmp.z / len };
}

function detectTileSeaEdges(decoded) {
    const water = (decoded?.surfaces || []).find(s => s?.kind === 'water' && s.positions?.length);
    if (!water) return null;
    const pos = water.positions;
    const spanX = decoded.spanX || 0;
    const spanZ = decoded.spanZ || 0;
    const margin = 12;
    const edges = {
        north: { min: Infinity, max: -Infinity },
        south: { min: Infinity, max: -Infinity },
        west: { min: Infinity, max: -Infinity },
        east: { min: Infinity, max: -Infinity },
    };
    let seaVerts = 0;
    for (let i = 0; i < pos.length; i += 3) {
        const y = pos[i + 1];
        if (y < -0.25 || y > 0.25) continue;
        seaVerts += 1;
        const x = pos[i];
        const z = pos[i + 2];
        if (z <= margin) {
            if (x < edges.north.min) edges.north.min = x;
            if (x > edges.north.max) edges.north.max = x;
        }
        if (z >= spanZ - margin) {
            if (x < edges.south.min) edges.south.min = x;
            if (x > edges.south.max) edges.south.max = x;
        }
        if (x <= margin) {
            if (z < edges.west.min) edges.west.min = z;
            if (z > edges.west.max) edges.west.max = z;
        }
        if (x >= spanX - margin) {
            if (z < edges.east.min) edges.east.min = z;
            if (z > edges.east.max) edges.east.max = z;
        }
    }
    if (seaVerts < 3) return null;
    const pick = (e) => (e.max - e.min >= 4 ? [e.min, e.max] : null);
    const north = pick(edges.north);
    const south = pick(edges.south);
    const west = pick(edges.west);
    const east = pick(edges.east);
    if (!north && !south && !west && !east) return null;
    return { north, south, west, east };
}

function appendSubdividedSeaQuad(positions, normals, indices, x0, x1, z0, z1, y, divs = 4) {
    if (!(x1 > x0) || !(z1 > z0)) return;
    const base = positions.length / 3;
    const cols = divs + 1;
    for (let r = 0; r <= divs; r += 1) {
        const z = z0 + (z1 - z0) * (r / divs);
        for (let c = 0; c <= divs; c += 1) {
            const x = x0 + (x1 - x0) * (c / divs);
            positions.push(x, y, z);
            normals.push(0, 1, 0);
        }
    }
    for (let r = 0; r < divs; r += 1) {
        for (let c = 0; c < divs; c += 1) {
            const a = base + r * cols + c;
            const b = a + 1;
            const d = a + cols;
            const e = d + 1;
            indices.push(a, d, b, b, d, e);
        }
    }
}

// Extends the exact same `materials.surfaces.water` shader seamlessly past the outer edges
// of coastal sea tiles (y = 0 m) all the way past the fog horizon, while never adding water
// behind inland/mountain sides or in inland cities.
function rebuildSeaHorizon(state) {
    if (!state) return;
    state.seaHorizonDirty = false;
    if (state.seaHorizon) {
        state.seaHorizon.mesh.parent?.remove(state.seaHorizon.mesh);
        state.seaHorizon.geo.dispose();
        state.seaHorizon = null;
    }
    const positions = [];
    const normals = [];
    const indices = [];
    const ext = SEA_HORIZON_EXTENT_M;
    const ov = SEA_HORIZON_OVERLAP_M;
    const y = SEA_HORIZON_Y_M;

    for (const entry of state.resident.values()) {
        const sea = entry.seaEdges;
        if (!sea) continue;
        const { z: tz, x: tx, y: ty } = entry.tile;
        const ox = entry.offsetX;
        const oz = entry.offsetZ;
        const sx = entry.decoded.spanX;
        const sz = entry.decoded.spanZ;

        const openN = Boolean(sea.north) && !state.resident.has(tileKey(tz, tx, ty - 1));
        const openS = Boolean(sea.south) && !state.resident.has(tileKey(tz, tx, ty + 1));
        const openW = Boolean(sea.west) && !state.resident.has(tileKey(tz, tx - 1, ty));
        const openE = Boolean(sea.east) && !state.resident.has(tileKey(tz, tx + 1, ty));

        if (openN) appendSubdividedSeaQuad(positions, normals, indices, ox + sea.north[0], ox + sea.north[1], oz - ext, oz + ov, y);
        if (openS) appendSubdividedSeaQuad(positions, normals, indices, ox + sea.south[0], ox + sea.south[1], oz + sz - ov, oz + sz + ext, y);
        if (openW) appendSubdividedSeaQuad(positions, normals, indices, ox - ext, ox + ov, oz + sea.west[0], oz + sea.west[1], y);
        if (openE) appendSubdividedSeaQuad(positions, normals, indices, ox + sx - ov, ox + sx + ext, oz + sea.east[0], oz + sea.east[1], y);

        // Fill diagonal open-ocean quadrants at outer corners where two perpendicular sea edges meet.
        if (openN && openW && sea.north[0] <= 16 && sea.west[0] <= 16) {
            appendSubdividedSeaQuad(positions, normals, indices, ox - ext, ox + ov, oz - ext, oz + ov, y);
        }
        if (openN && openE && sea.north[1] >= sx - 16 && sea.east[0] <= 16) {
            appendSubdividedSeaQuad(positions, normals, indices, ox + sx - ov, ox + sx + ext, oz - ext, oz + ov, y);
        }
        if (openS && openW && sea.south[0] <= 16 && sea.west[1] >= sz - 16) {
            appendSubdividedSeaQuad(positions, normals, indices, ox - ext, ox + ov, oz + sz - ov, oz + sz + ext, y);
        }
        if (openS && openE && sea.south[1] >= sx - 16 && sea.east[1] >= sz - 16) {
            appendSubdividedSeaQuad(positions, normals, indices, ox + sx - ov, ox + sx + ext, oz + sz - ov, oz + sz + ext, y);
        }
    }

    if (indices.length === 0 || !state.materials?.surfaces?.water) return;
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(Float32Array.from(positions), 3));
    geo.setAttribute('normal', new THREE.BufferAttribute(Float32Array.from(normals), 3));
    geo.setIndex(new THREE.BufferAttribute(Uint32Array.from(indices), 1));
    geo.computeBoundingSphere();

    const mesh = new THREE.Mesh(geo, state.materials.surfaces.water);
    mesh.name = 'BakedSeaHorizon';
    mesh.receiveShadow = false;
    mesh.castShadow = false;
    mesh.frustumCulled = false;
    mesh.matrixAutoUpdate = false;
    mesh.updateMatrix();
    state.root.add(mesh);
    state.seaHorizon = { mesh, geo };
}

function updateTileLods(state, px, pz, camFwd = null) {
    if (!state) return;
    const fwd = camFwd || getCameraForwardXZ();
    for (const entry of state.resident.values()) {
        // Distance from player to closest point on this tile's XZ AABB
        const minX = entry.offsetX;
        const maxX = entry.offsetX + entry.decoded.spanX;
        const minZ = entry.offsetZ;
        const maxZ = entry.offsetZ + entry.decoded.spanZ;
        const qx = Math.max(minX, Math.min(px, maxX));
        const qz = Math.max(minZ, Math.min(pz, maxZ));
        const dx = qx - px;
        const dz = qz - pz;
        const dist = Math.hypot(dx, dz);

        let lookingAtTile = false;
        if (fwd && dist > 1) {
            const dotClosest = (dx * fwd.x + dz * fwd.z) / dist;
            const cx = (minX + maxX) * 0.5 - px;
            const cz = (minZ + maxZ) * 0.5 - pz;
            const cDist = Math.hypot(cx, cz) || 1;
            const dotCenter = (cx * fwd.x + cz * fwd.z) / cDist;
            lookingAtTile = Math.max(dotClosest, dotCenter) >= LOOK_LOD_MIN_DOT;
        }

        if (entry.treeNearGroup && entry.treeFarGroup) {
            const wasNear = entry.treeNear !== false;
            const isNear = wasNear ? dist <= TREE_LOD_FAR_M : dist < TREE_LOD_NEAR_M;
            if (entry.treeNear !== isNear) {
                entry.treeNear = isNear;
                entry.treeNearGroup.visible = isNear;
                entry.treeFarGroup.visible = !isNear;
            }
        }
        if (entry.detailNearGroup) {
            const wasNear = entry.detailNear !== false;
            const nearLim = lookingAtTile ? DETAIL_LOD_LOOK_NEAR_M : DETAIL_LOD_NEAR_M;
            const farLim = lookingAtTile ? DETAIL_LOD_LOOK_FAR_M : DETAIL_LOD_FAR_M;
            const isNear = wasNear ? dist <= farLim : dist < nearLim;
            if (entry.detailNear !== isNear) {
                entry.detailNear = isNear;
                entry.detailNearGroup.visible = isNear;
            }
        }
        if (entry.groundNearGroup && entry.groundFarMesh) {
            const wasNear = entry.groundNear !== false;
            const nearLim = lookingAtTile ? GROUND_LOD_LOOK_NEAR_M : GROUND_LOD_NEAR_M;
            const farLim = lookingAtTile ? GROUND_LOD_LOOK_FAR_M : GROUND_LOD_FAR_M;
            const isNear = wasNear ? dist <= farLim : dist < nearLim;
            if (entry.groundNear !== isNear) {
                entry.groundNear = isNear;
                entry.groundNearGroup.visible = isNear;
                entry.groundFarMesh.visible = !isNear;
            }
        }
        if (entry.buildingMesh) {
            // Only tiles near the directional shadow frustum cast shadows — avoids
            // rendering distant tile building triangles a second time into the shadow map.
            const shouldCast = dist <= 220;
            if (entry.buildingMesh.castShadow !== shouldCast) {
                entry.buildingMesh.castShadow = shouldCast;
            }
        }
    }
}

// Once the link's designs are known: their land is cleared and their buildings are added in every tile
// as it arrives, a modelled building they take is not drawn, and today's ground is hidden where their
// own is drawn.
async function applyDesigns(state) {
    await proposalsReady();
    const clearance = active === state ? getDesignClearance() : null;
    if (clearance) {
        state.designClearance = compileDesignClearance(clearance, state.anchorLon, state.anchorLat);
        state.models = state.models.filter(model => model.civil || !insideRegions(state.designClearance.buildings, model.sceneX, model.sceneZ));
        onDesignGroundDrawn((drawn) => {
            if (active !== state) return;
            setBakedDesignGround(state.designClearance.ground.filter((_, i) => drawn(clearance.ground[i].outer)));
            updateBakedProjectCutoutsFromRailFormation(state.railFormation);
        });
        const features = getDesignBuildings();
        if (features.length) {
            const { buildBuildingsFromGeoJson } = await import('../core/baked-city-builder.js');
            state.designBuildings = { features, compile: buildBuildingsFromGeoJson };
        }
    }
}

// Designs that cannot be applied cost the designs, never the city.
function settleDesigns(state) {
    return applyDesigns(state)
        .catch(error => console.error('[baked-city] the designs could not be applied', error))
        .finally(() => { state.designsReady = null; });
}

function publishDecodedTile(state, key, decoded) {
    if (active !== state) return;
    const offset = geoToLocal(decoded.originLon, decoded.originLat, state.anchorLon, state.anchorLat);
    const {
        group,
        surfaceMeshes,
        buildingMesh,
        buildingBaseIndexAttr,
        tunnelMarkerMeshes,
        ownedGeometries,
        ownedMaterials,
        ownedTextures,
        lampHaloMesh,
        treeNearGroup,
        treeFarGroup,
        groundNearGroup,
        groundFarMesh,
        detailNearGroup,
        breakables,
    } = buildTileGroup(
        decoded, offset.x, offset.z, state.materials, state.propGeos,
    );
    state.root.add(group);
    const collision = createBakedTileCollision(decoded, offset.x, offset.z);
    const entry = {
        key,
        tile: decoded.tile,
        offsetX: offset.x,
        offsetZ: offset.z,
        decoded,
        group,
        surfaceMeshes,
        buildingMesh,
        buildingBaseIndexAttr,
        tunnelMarkerMeshes,
        ghostGroup: null,
        ghostGeometries: [],
        portalCapMeshes: new Map(),
        replacementResult: null,
        lastRetiredMarkerCount: 0,
        ownedGeometries,
        ownedMaterials,
        ownedTextures,
        lampHaloMesh,
        treeNearGroup,
        treeFarGroup,
        treeNear: null,
        groundNearGroup,
        groundFarMesh,
        groundNear: null,
        detailNearGroup,
        detailNear: null,
        breakables,
        seaEdges: detectTileSeaEdges(decoded),
        collision,
    };
    state.resident.set(key, entry);
    applyReplacementsToTile(state, entry);
    syncReplacementUiAndDemolitions(state);
    state.minimapRevision = (state.minimapRevision || 0) + 1;
    state.roadSurfaceRevision = (state.roadSurfaceRevision || 1) + 1;
    entry.loadSeq = state.roadSurfaceRevision;
    if (!Number.isFinite(state.lastPlayerX) || !Number.isFinite(state.lastPlayerZ)
        || isEntryWithinRadius(entry, state.lastPlayerX, state.lastPlayerZ, 380)) {
        state.nearTerrainRevision = (state.nearTerrainRevision || 1) + 1;
    }
    state.seaHorizonDirty = true;
    if (state.terrainListeners?.size) {
        state.pendingTerrainBounds.push({
            minX: entry.offsetX,
            maxX: entry.offsetX + decoded.spanX,
            minZ: entry.offsetZ,
            maxZ: entry.offsetZ + decoded.spanZ,
        });
    }
    if (Number.isFinite(state.lastPlayerX) && Number.isFinite(state.lastPlayerZ)) {
        updateTileLods(state, state.lastPlayerX, state.lastPlayerZ);
    }
}

async function fetchAndDecodeTile(state, tile, { immediate = false } = {}) {
    const key = tileKey(tile.z, tile.x, tile.y);
    if (state.resident.has(key) || state.inFlight.has(key) || state.missing.has(key)) return;
    if (state.availableKeys && !state.availableKeys.has(key)) {
        state.missing.add(key);
        return;
    }
    const retryAt = state.retryAfter?.get(key) || 0;
    if (!immediate && retryAt > performance.now()) return;
    const controller = new AbortController();
    state.inFlight.set(key, controller);
    try {
        const url = resolveTileUrl(state, tile.z, tile.x, tile.y);
        const askedAt = performance.now();
        const res = await fetch(url, { signal: controller.signal });
        if (res.status === 404) {
            state.missing.add(key);
            return;
        }
        if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
        state.lastTileMs = performance.now() - askedAt;
        const buffer = await res.arrayBuffer();
        state.totalBytesDownloaded += buffer.byteLength;
        state.retryAfter?.delete(key);
        const decoded = await state.decoder.decode(buffer, controller.signal, {
            type: 'tile',
            anchorLat: state.anchorLat,
            anchorLon: state.anchorLon,
        });
        if (state.designsReady) await state.designsReady;
        if (active !== state || controller.signal.aborted) return;
        if (state.designClearance) {
            const offset = geoToLocal(decoded.originLon, decoded.originLat, state.anchorLon, state.anchorLat);
            clearDesignLand(decoded, state.designClearance, offset.x, offset.z);
            if (state.designBuildings) {
                // Compiled in the tile's own metres, then fitted to the session's as the tile itself was.
                const frame = tileLocalFrame(tile.z, tile.x, tile.y);
                const scaleX = decoded.spanX / frame.spanX;
                const scaleZ = decoded.spanZ / frame.spanZ;
                addDesignBuildings(decoded, state.designBuildings.compile(
                    state.designBuildings.features,
                    frame,
                    (x, z) => sampleTileHeightGrid(decoded, x * scaleX, z * scaleZ) ?? decoded.baseY,
                ), scaleX, scaleZ);
            }
        }
        if (immediate) {
            publishDecodedTile(state, key, decoded);
        } else {
            state.uploadQueue.push({ key, decoded });
        }
    } catch (error) {
        if (error?.name !== 'AbortError') {
            state.retryAfter?.set(key, performance.now() + 8000);
            console.warn(`[baked-city] failed tile ${key}:`, error?.message || error);
        }
    } finally {
        state.inFlight.delete(key);
        state.streamDirty = true;
    }
}

function resolveModelUrl(state, record, level) {
    return resolveBakedModelUrl({
        modelUrlTemplate: state.modelUrlTemplate,
        directModelUrlTemplate: state.directModelUrlTemplate,
        manifestBaseUrl: state.manifestBaseUrl,
        record,
        level,
    });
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
    if (decoded.triangleCount > 0) {
        record.levelTriangles[level] = decoded.triangleCount;
    }
    // Prefer 'coarse' for lightweight solid wall/roof collision, or use whatever arrived first
    // (including direct startup 'fine' meshes) so buildings are immediately solid.
    if (level === 'coarse' || !record.collision) {
        record.collision = buildLandmarkCollision(decoded);
        record.collisionLevel = level;
    }
    if (record.civil?.role === 'bespoke-civil' && (level === 'coarse' || !record.civilColliderParts)) {
        record.civilColliderParts = extractCivilLandmarkCollisionParts(decoded, record.id);
        state.roadSurfaceRevision = (state.roadSurfaceRevision || 1) + 1;
        record.civilColliderSeq = state.roadSurfaceRevision;
    }
    if (shouldAdoptArrivedModelLevel(record.wanted, record.drawn, level)) {
        setModelDrawnLevel(record, level);
    }
    if (record.wanted && level === record.wanted) {
        state.loadedModelCount = (state.loadedModelCount || 0) + 1;
        state.pendingModelCount = Math.max(0, (state.pendingModelCount || 0) - 1);
    }
    state.modelPlanDirty = true;
}

async function fetchAndDecodeModel(state, record, level, { immediate = false, needCollision = false } = {}) {
    const reqKey = `${record.id}:${level}`;
    if (record.levels[level] || state.modelInFlight.has(reqKey) || state.modelMissing.has(reqKey)) return;
    const controller = new AbortController();
    state.modelInFlight.set(reqKey, controller);
    try {
        const url = resolveModelUrl(state, record, level);
        if (!url) return;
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
            needCollision: shouldPrepareModelCollisionInWorker(level, Boolean(record.collision), needCollision),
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
        state.modelPlanDirty = true;
    }
}

function trimKeptModels(state) {
    const cap = state.modelBudgetTriangles * resolveModelKeepMultiplier();
    const toEvict = selectModelLevelsToEvict(state.models, cap);
    for (const item of toEvict) {
        const slot = item.record.levels[item.level];
        if (!slot) continue;
        slot.mesh.parent?.remove(slot.mesh);
        slot.geometry.dispose();
        item.record.levels[item.level] = null;
    }
}

function pumpModels(state, playerX, playerZ, camFwd = null, playerY = null) {
    if (state.designsReady || !state.models.length || (!state.modelUrlTemplate && !state.directModelUrlTemplate)) {
        state.pendingModelCount = 0;
        state.loadedModelCount = 0;
        return;
    }
    state.modelClock += 1;
    const fwd = camFwd || getCameraForwardXZ();
    const planned = planBakedModels({
        models: state.models,
        playerX,
        playerZ,
        playerY,
        camFwdX: fwd?.x,
        camFwdZ: fwd?.z,
        budgetTriangles: state.modelBudgetTriangles,
    });
    const wantedIds = new Set();
    const fetchBuckets = [[], [], []]; // priority 0: immediate fine/target, 1: far silhouettes, 2: coarse/fine upgrades
    let loadedTarget = 0;
    let pendingTarget = 0;

    for (const entry of planned) {
        const record = entry.model;
        wantedIds.add(record.id);
        record.used = state.modelClock;
        record.wanted = entry.level;
        const targetRank = MODEL_LEVELS.indexOf(entry.level);
        // Display the highest already-loaded level <= target, or fall back upward to
        // an already-loaded higher-detail mesh so landmarks never vanish while a
        // lighter LOD downloads.
        const bestLoaded = selectBestLoadedModelLevel(record.levels, entry.level);
        setModelDrawnLevel(record, bestLoaded);
        if (bestLoaded && record.levels[bestLoaded]?.mesh) {
            const distM = Math.hypot(record.sceneX - playerX, record.sceneZ - playerZ) - (record.radiusM || 0);
            record.levels[bestLoaded].mesh.castShadow = distM <= 200;
        }
        const targetKey = `${record.id}:${entry.level}`;
        if (bestLoaded === entry.level || state.modelMissing.has(targetKey)) {
            loadedTarget += 1;
            continue;
        }
        pendingTarget += 1;
        // Foreground buildings wanting 'fine' jump straight to 'fine' without wasting
        // bandwidth on intermediate 'far'/'coarse' downloads. Distant/mid buildings fetch
        // a quick 'far' silhouette first if nothing is drawn yet, then upgrade directly.
        if (entry.level === 'fine' && entry.edgeDist <= 135) {
            if (!state.modelInFlight.has(targetKey)) {
                fetchBuckets[0].push({ record, level: 'fine', needCollision: !record.collision });
            }
        } else if (!bestLoaded) {
            const farKey = `${record.id}:far`;
            if (!state.modelInFlight.has(farKey) && !state.modelMissing.has(farKey)) {
                fetchBuckets[1].push({ record, level: 'far', needCollision: false });
            } else if (!state.modelInFlight.has(targetKey)) {
                fetchBuckets[2].push({ record, level: entry.level, needCollision: !record.collision });
            }
        } else if (!state.modelInFlight.has(targetKey)) {
            fetchBuckets[2].push({ record, level: entry.level, needCollision: !record.collision });
        }
    }

    for (const record of state.models) {
        if (!wantedIds.has(record.id)) {
            record.wanted = null;
            setModelDrawnLevel(record, null);
        }
    }

    state.modelPlanDirty = false;
    state.loadedModelCount = loadedTarget;
    state.pendingModelCount = pendingTarget;

    const queue = fetchBuckets.flat();
    const tilesWaiting = state.inFlight.size + state.pendingTileCount > 0;
    const slots = Math.max(0, modelFetchLimit(state.lastTileMs, tilesWaiting, MAX_CONCURRENT_MODEL_FETCHES) - state.modelInFlight.size);
    for (let i = 0; i < Math.min(slots, queue.length); i += 1) {
        const item = queue[i];
        fetchAndDecodeModel(state, item.record, item.level, {
            immediate: false,
            needCollision: item.needCollision,
        });
    }
    trimKeptModels(state);
}

// Where the player is going: the way they moved over the last stretch, or where they look before
// they have moved. Scene x is east and z is south, as tile numbers grow.
const TRAVEL_STRETCH_M = 12;

function updateTravelHeading(state, x, z) {
    const dx = x - state.travelFromX;
    const dz = z - state.travelFromZ;
    if (Math.hypot(dx, dz) >= TRAVEL_STRETCH_M) {
        state.travelHeading = { x: dx, y: dz };
        state.travelFromX = x;
        state.travelFromZ = z;
    } else if (state.travelFromX === 0 && state.travelFromZ === 0) {
        const forward = getCameraForwardXZ();
        if (forward) state.travelHeading = { x: forward.x, y: forward.z };
    }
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
            state.minimapRevision = (state.minimapRevision || 0) + 1;
            state.roadSurfaceRevision = (state.roadSurfaceRevision || 1) + 1;
            if (!Number.isFinite(state.lastPlayerX) || !Number.isFinite(state.lastPlayerZ)
                || isEntryWithinRadius(entry, state.lastPlayerX, state.lastPlayerZ, 380)) {
                state.nearTerrainRevision = (state.nearTerrainRevision || 1) + 1;
            }
            state.seaHorizonDirty = true;
        }
    }

    // The road ahead first, then the rest by distance.
    const now = performance.now();
    const wanted = orderBakedTiles(fractionalTile(lon, lat, state.zoom), state.travelHeading, radius)
        .map(tile => ({ z: state.zoom, x: tile.x, y: tile.y }))
        .filter(({ x, y }) => {
            const key = tileKey(state.zoom, x, y);
            if (state.resident.has(key) || state.inFlight.has(key) || state.missing.has(key)) return false;
            if (state.availableKeys && !state.availableKeys.has(key)) return false;
            return (state.retryAfter?.get(key) || 0) <= now;
        });

    state.streamDirty = false;
    const slots = Math.max(0, tileFetchLimit(state.lastTileMs) - state.inFlight.size);
    const launchCount = Math.min(slots, wanted.length);
    state.pendingTileCount = Math.max(0, wanted.length - launchCount);
    for (let i = 0; i < launchCount; i += 1) {
        fetchAndDecodeTile(state, wanted[i], { immediate: false });
    }
}

const STREET_SIGN_MAX_VISIBLE = 24;
const STREET_SIGN_RANGE_M = 240;
const STREET_SIGN_REPICK_M = 22;
const STREET_SIGN_FLOAT_M = 34;

function createBakedStreetSigns(rawLabels, anchorLon, anchorLat, root) {
    if (!Array.isArray(rawLabels) || rawLabels.length === 0 || typeof document === 'undefined') return null;
    const anchors = [];
    for (const item of rawLabels) {
        if (!item?.name || !Number.isFinite(item.lon) || !Number.isFinite(item.lat)) continue;
        const pos = geoToLocal(item.lon, item.lat, anchorLon, anchorLat);
        anchors.push({
            name: String(item.name).trim(),
            x: pos.x,
            z: pos.z,
            y: Number.isFinite(item.y) ? item.y : null,
        });
    }
    if (!anchors.length) return null;

    const cols = 2;
    const rows = 12; // 24 slots
    const cellW = 512;
    const cellH = 84;
    const canvas = document.createElement('canvas');
    canvas.width = cols * cellW;
    canvas.height = rows * cellH;
    const ctx2d = canvas.getContext('2d');
    const texture = new THREE.CanvasTexture(canvas);
    texture.colorSpace = THREE.SRGBColorSpace;
    texture.minFilter = THREE.LinearMipmapLinearFilter;
    texture.magFilter = THREE.LinearFilter;
    texture.generateMipmaps = true;

    const material = new THREE.MeshBasicMaterial({
        map: texture,
        transparent: true,
        side: THREE.DoubleSide,
        depthWrite: false,
    });
    material.name = 'BakedStreetSigns';

    const maxQuads = STREET_SIGN_MAX_VISIBLE;
    const positions = new Float32Array(maxQuads * 4 * 3);
    const uvs = new Float32Array(maxQuads * 4 * 2);
    const indices = new Uint16Array(maxQuads * 6);
    for (let i = 0; i < maxQuads; i += 1) {
        indices[i * 6] = i * 4;
        indices[i * 6 + 1] = i * 4 + 1;
        indices[i * 6 + 2] = i * 4 + 2;
        indices[i * 6 + 3] = i * 4;
        indices[i * 6 + 4] = i * 4 + 2;
        indices[i * 6 + 5] = i * 4 + 3;
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geometry.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
    geometry.setIndex(new THREE.BufferAttribute(indices, 1));
    geometry.setDrawRange(0, 0);

    const mesh = new THREE.Mesh(geometry, material);
    mesh.name = 'BakedStreetSigns';
    mesh.frustumCulled = false;
    mesh.renderOrder = 2;
    root.add(mesh);

    let visible = true;
    let activeSigns = [];
    let lastSig = '';
    let lastPickX = Infinity;
    let lastPickZ = Infinity;
    let lastAimX = Infinity;
    let lastAimZ = Infinity;

    const onKeyDown = (e) => {
        if (e.code !== 'KeyU' || e.metaKey || e.ctrlKey || e.altKey) return;
        const tag = e.target?.tagName;
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || e.target?.isContentEditable) return;
        visible = !visible;
        mesh.visible = visible;
    };
    window.addEventListener('keydown', onKeyDown);

    function drawAtlas(signs) {
        ctx2d.clearRect(0, 0, canvas.width, canvas.height);
        ctx2d.textAlign = 'center';
        ctx2d.textBaseline = 'middle';
        for (let i = 0; i < signs.length; i += 1) {
            const col = i % cols;
            const row = Math.floor(i / cols);
            const ox = col * cellW;
            const oy = row * cellH;
            const pad = 6;
            const pw = cellW - pad * 2;
            const ph = cellH - pad * 2;
            // Classic European enamel-blue street nameplate with crisp white border
            ctx2d.fillStyle = 'rgba(20, 58, 118, 0.92)';
            ctx2d.beginPath();
            ctx2d.roundRect(ox + pad, oy + pad, pw, ph, 10);
            ctx2d.fill();
            ctx2d.strokeStyle = 'rgba(244, 246, 250, 0.94)';
            ctx2d.lineWidth = 3.5;
            ctx2d.stroke();

            const text = signs[i].name;
            let fontPx = 36;
            ctx2d.font = `700 ${fontPx}px system-ui, -apple-system, sans-serif`;
            while (fontPx > 20 && ctx2d.measureText(text).width > pw - 28) {
                fontPx -= 2;
                ctx2d.font = `700 ${fontPx}px system-ui, -apple-system, sans-serif`;
            }
            ctx2d.fillStyle = '#ffffff';
            ctx2d.fillText(text, ox + cellW * 0.5, oy + cellH * 0.5 + 1);

            const u0 = (ox + pad) / canvas.width;
            const u1 = (ox + cellW - pad) / canvas.width;
            const vTop = 1 - (oy + pad) / canvas.height;
            const vBot = 1 - (oy + cellH - pad) / canvas.height;
            const uOff = i * 8;
            uvs[uOff] = u0; uvs[uOff + 1] = vBot;
            uvs[uOff + 2] = u1; uvs[uOff + 3] = vBot;
            uvs[uOff + 4] = u1; uvs[uOff + 5] = vTop;
            uvs[uOff + 6] = u0; uvs[uOff + 7] = vTop;
        }
        geometry.attributes.uv.needsUpdate = true;
        texture.needsUpdate = true;
    }

    function updateQuadPositions(viewX, viewZ) {
        const count = activeSigns.length;
        for (let i = 0; i < count; i += 1) {
            const s = activeSigns[i];
            const groundY = s.y ?? bakedCityTerrainHeightAtLocal(s.x, s.z) ?? 0;
            const cy = groundY + STREET_SIGN_FLOAT_M;
            const dx = viewX - s.x;
            const dz = viewZ - s.z;
            const dist = Math.hypot(dx, dz) || 1;
            // Viewer's right vector: cross(viewerForward, up) = (dz, 0, -dx)
            const rx = dz / dist;
            const rz = -dx / dist;
            const halfW = Math.max(4.8, Math.min(11.0, 2.4 + s.name.length * 0.36));
            const halfH = 1.15;
            const pOff = i * 12;
            positions[pOff] = s.x - rx * halfW;
            positions[pOff + 1] = cy - halfH;
            positions[pOff + 2] = s.z - rz * halfW;
            positions[pOff + 3] = s.x + rx * halfW;
            positions[pOff + 4] = cy - halfH;
            positions[pOff + 5] = s.z + rz * halfW;
            positions[pOff + 6] = s.x + rx * halfW;
            positions[pOff + 7] = cy + halfH;
            positions[pOff + 8] = s.z + rz * halfW;
            positions[pOff + 9] = s.x - rx * halfW;
            positions[pOff + 10] = cy + halfH;
            positions[pOff + 11] = s.z - rz * halfW;
        }
        geometry.attributes.position.needsUpdate = true;
        geometry.setDrawRange(0, count * 6);
    }

    return {
        update(playerX, playerZ, force = false) {
            if (!visible) return;
            const pickMoved = Math.hypot(playerX - lastPickX, playerZ - lastPickZ);
            let rebuilt = false;
            if (force || pickMoved >= STREET_SIGN_REPICK_M) {
                lastPickX = playerX;
                lastPickZ = playerZ;
                const nearestByName = new Map();
                const rangeSq = STREET_SIGN_RANGE_M * STREET_SIGN_RANGE_M;
                for (const a of anchors) {
                    const dSq = (a.x - playerX) ** 2 + (a.z - playerZ) ** 2;
                    if (dSq > rangeSq) continue;
                    const prev = nearestByName.get(a.name);
                    if (!prev || dSq < prev.dSq) nearestByName.set(a.name, { anchor: a, dSq });
                }
                const picked = [...nearestByName.values()]
                    .sort((a, b) => a.dSq - b.dSq)
                    .slice(0, maxQuads)
                    .map(entry => entry.anchor);
                const sig = picked.map(s => s.name).join('|');
                activeSigns = picked;
                if (sig !== lastSig) {
                    lastSig = sig;
                    drawAtlas(activeSigns);
                }
                rebuilt = true;
            }
            const viewX = Number.isFinite(camera?.position?.x) ? camera.position.x : playerX;
            const viewZ = Number.isFinite(camera?.position?.z) ? camera.position.z : playerZ;
            if (rebuilt || Math.hypot(viewX - lastAimX, viewZ - lastAimZ) >= 6) {
                lastAimX = viewX;
                lastAimZ = viewZ;
                updateQuadPositions(viewX, viewZ);
            }
        },
        dispose() {
            window.removeEventListener('keydown', onKeyDown);
            mesh.parent?.remove(mesh);
            geometry.dispose();
            material.dispose();
            texture.dispose();
        },
    };
}

function buildDistantHorizonMesh(payload, anchorLon, anchorLat, { onDemandTiles = false } = {}) {
    if (!payload?.heightsDmBase64 || !payload?.bounds || !(payload.width >= 4) || !(payload.height >= 4)) return null;
    const rawStr = atob(payload.heightsDmBase64);
    const bytes = new Uint8Array(rawStr.length);
    for (let i = 0; i < rawStr.length; i += 1) bytes[i] = rawStr.charCodeAt(i);
    const dm = new Int16Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 2);
    const w = payload.width;
    const h = payload.height;
    const b = payload.bounds;
    const inner = payload.innerBounds || null;
    const count = w * h;
    const positions = new Float32Array(count * 3);
    const colors = new Float32Array(count * 3);

    // Find baseline valley height near anchor so elevation coloring adapts to any city!
    let baseH = 0;
    const midIdx = Math.floor(h / 2) * w + Math.floor(w / 2);
    if (midIdx >= 0 && midIdx < dm.length) baseH = dm[midIdx] * 0.1;

    const cValley = new THREE.Color(0xaba395);
    const cFoothill = new THREE.Color(0x6f875c);
    const cForest = new THREE.Color(0x41603c);
    const cRidge = new THREE.Color(0x526b4a);
    const tmp = new THREE.Color();

    const insideInner = new Uint8Array(count);
    for (let row = 0; row < h; row += 1) {
        const v = row / (h - 1);
        const lat = b.north - v * (b.north - b.south);
        for (let col = 0; col < w; col += 1) {
            const u = col / (w - 1);
            const lon = b.west + u * (b.east - b.west);
            const idx = row * w + col;
            const local = geoToLocal(lon, lat, anchorLon, anchorLat);
            let y = dm[idx] * 0.1;
            const relH = y - baseH;
            // Cut a clean hole across the detailed S3T1 bbox so coarse ~160 m horizon
            // triangles can NEVER bridge across interior valleys or float over streets.
            if (inner && lon >= inner.west && lon <= inner.east
                && lat >= inner.south && lat <= inner.north) {
                insideInner[idx] = 1;
                y -= 45.0;
            } else {
                y -= onDemandTiles ? 4.5 : 2.0;
            }
            positions[idx * 3] = local.x;
            positions[idx * 3 + 1] = y;
            positions[idx * 3 + 2] = local.z;
            if (relH < 35) tmp.copy(cValley).lerp(cFoothill, Math.max(0, relH / 35) * 0.45);
            else if (relH < 160) tmp.copy(cFoothill).lerp(cForest, (relH - 35) / 125);
            else tmp.copy(cForest).lerp(cRidge, Math.min(1, (relH - 160) / 450));
            colors[idx * 3] = tmp.r;
            colors[idx * 3 + 1] = tmp.g;
            colors[idx * 3 + 2] = tmp.b;
        }
    }

    const indexList = [];
    for (let row = 0; row < h - 1; row += 1) {
        for (let col = 0; col < w - 1; col += 1) {
            const a = row * w + col;
            const bIdx = a + 1;
            const c = a + w;
            const d = c + 1;
            // Omit every quad wholly inside the detailed baked-tile footprint.
            if (insideInner[a] && insideInner[bIdx] && insideInner[c] && insideInner[d]) continue;
            indexList.push(a, c, bIdx, bIdx, c, d);
        }
    }
    const indices = Uint32Array.from(indexList);

    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
    geo.setIndex(new THREE.BufferAttribute(indices, 1));
    geo.computeVertexNormals();

    const horizonUniforms = {
        uHorizonFogColor: { value: new THREE.Color(0x9ab8d4) },
    };
    const mat = new THREE.MeshLambertMaterial({ vertexColors: true, fog: false });
    mat.name = 'BakedDistantHorizon';
    mat.onBeforeCompile = (shader) => {
        shader.uniforms.uHorizonFogColor = horizonUniforms.uHorizonFogColor;
        shader.vertexShader = shader.vertexShader
            .replace('#include <common>', '#include <common>\nvarying float vHorizonDist;')
            .replace(
                '#include <project_vertex>',
                '#include <project_vertex>\nvHorizonDist = length(mvPosition.xyz);',
            );
        shader.fragmentShader = shader.fragmentShader
            .replace('#include <common>', '#include <common>\nuniform vec3 uHorizonFogColor;\nvarying float vHorizonDist;')
            .replace(
                '#include <dithering_fragment>',
                [
                    'float hHaze = clamp((vHorizonDist - 1100.0) / 14500.0, 0.0, 0.58);',
                    'gl_FragColor.rgb = mix(gl_FragColor.rgb, uHorizonFogColor, hHaze);',
                    '#include <dithering_fragment>',
                ].join('\n'),
            );
    };
    mat.customProgramCacheKey = () => 'baked-distant-horizon-v1';
    const mesh = new THREE.Mesh(geo, mat);
    mesh.name = 'BakedDistantHorizon';
    mesh.receiveShadow = false;
    mesh.castShadow = false;
    mesh.frustumCulled = false;
    mesh.matrixAutoUpdate = false;
    mesh.updateMatrix();
    return { mesh, geo, mat, uniforms: horizonUniforms };
}

function prewarmBakedCityShaders(materials) {
    if (!renderer || typeof renderer.compileAsync !== 'function' || !camera || !scene || !materials) return;
    const prewarmGroup = new THREE.Group();
    prewarmGroup.name = 'BakedCityShaderPrewarm';
    const dummyGeo = new THREE.BufferGeometry();
    dummyGeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array([0, 0, 0, 1, 0, 0, 0, 0, 1]), 3));
    dummyGeo.setAttribute('normal', new THREE.BufferAttribute(new Float32Array([0, 1, 0, 0, 1, 0, 0, 1, 0]), 3));
    dummyGeo.setAttribute('uv', new THREE.BufferAttribute(new Float32Array([0, 0, 1, 0, 0, 1]), 2));
    dummyGeo.setAttribute('color', new THREE.BufferAttribute(new Uint8Array([255, 255, 255, 255, 255, 255, 255, 255, 255]), 3, true));
    dummyGeo.setAttribute('aBakedWall', new THREE.BufferAttribute(new Float32Array([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]), 4));
    dummyGeo.setAttribute('aBakedStyle', new THREE.BufferAttribute(new Float32Array([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]), 4));
    dummyGeo.setAttribute('aBakedColor', new THREE.BufferAttribute(new Uint8Array(12), 4, true));
    dummyGeo.setAttribute('aBakedGlass', new THREE.BufferAttribute(new Float32Array([0, 0, 0]), 1));
    dummyGeo.setIndex(new THREE.BufferAttribute(new Uint16Array([0, 1, 2]), 1));

    const addMesh = (mat, { castShadow = false, receiveShadow = true, instanced = false, instancedColor = false } = {}) => {
        if (!mat) return;
        let m;
        if (instanced) {
            m = new THREE.InstancedMesh(dummyGeo, mat, 1);
            m.setMatrixAt(0, new THREE.Matrix4());
            if (instancedColor) m.setColorAt(0, new THREE.Color(0xffffff));
        } else {
            m = new THREE.Mesh(dummyGeo, mat);
        }
        m.castShadow = castShadow;
        m.receiveShadow = receiveShadow;
        m.frustumCulled = false;
        prewarmGroup.add(m);
    };

    addMesh(materials.building, { castShadow: true, receiveShadow: true });
    for (const mat of Object.values(materials.surfaces || {})) {
        addMesh(mat, { castShadow: false, receiveShadow: true });
    }
    addMesh(materials.landmarkOpaque, { castShadow: true, receiveShadow: true });
    addMesh(materials.landmarkGlazed, { castShadow: true, receiveShadow: true });
    addMesh(materials.treeTrunk, { castShadow: false, receiveShadow: true, instanced: true, instancedColor: true });
    addMesh(materials.treeTrunkFar, { castShadow: false, receiveShadow: false, instanced: true, instancedColor: true });
    addMesh(materials.treeCrown, { castShadow: true, receiveShadow: true, instanced: true, instancedColor: true });
    addMesh(materials.treeCrownFar, { castShadow: false, receiveShadow: false, instanced: true, instancedColor: true });
    addMesh(materials.treeConifer, { castShadow: true, receiveShadow: true, instanced: true, instancedColor: true });
    addMesh(materials.lampPole, { castShadow: false, receiveShadow: true, instanced: true });
    addMesh(materials.lampBulb, { castShadow: false, receiveShadow: false, instanced: true });
    addMesh(materials.lampHalo, { castShadow: false, receiveShadow: false, instanced: true });
    addMesh(materials.propOpaque, { castShadow: false, receiveShadow: true, instanced: true });
    addMesh(materials.propGlass, { castShadow: false, receiveShadow: false, instanced: true });

    const dummyFarTex = new THREE.DataTexture(new Uint8Array([128, 128, 128, 255]), 1, 1);
    dummyFarTex.colorSpace = THREE.SRGBColorSpace;
    dummyFarTex.needsUpdate = true;
    const dummyFarMat = new THREE.MeshLambertMaterial({ map: dummyFarTex, side: THREE.DoubleSide });
    addMesh(dummyFarMat, { castShadow: false, receiveShadow: false });

    renderer.compileAsync(prewarmGroup, camera, scene)
        .catch(() => {})
        .finally(() => {
            dummyGeo.dispose();
            dummyFarMat.dispose();
            dummyFarTex.dispose();
        });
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
    if (u.uBakedTime) u.uBakedTime.value = state.simTimeSec || 0;
    if (state.horizon?.uniforms?.uHorizonFogColor && scene.fog?.color) {
        state.horizon.uniforms.uHorizonFogColor.value.copy(scene.fog.color);
    }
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

        const { manifest, url: manifestUrl } = settledBakedTiles();
        const apiBase = getWorldProvider()?.apiBaseUrl;

        const rawLoc = getLocation();
        const loc = rawLoc?.styleCityId
            ? rawLoc
            : (rawLoc ? resolveRegionalLocation(rawLoc, ctx.anchorLat, ctx.anchorLon) : null);
        const styleLocationId = loc?.styleCityId || loc?.regionalLocationId || loc?.id;
        const roofStyle = getPitchedRoofStyle(styleLocationId, loc?.architecture);
        const lowRiseStone = getLowRiseFacadeStyle(styleLocationId, 2, loc?.architecture);
        const useStoneFacade = Boolean(lowRiseStone || roofStyle?.profile === 'kanalica');
        const facadeTheme = useStoneFacade
            ? {
                stoneFacade: true,
                roofTile: roofStyle?.palette?.[0] ?? 0xc65f36,
                roofTileDark: roofStyle?.palette?.[5] ?? 0xa54829,
            }
            : null;

        const materials = createBakedCityMaterials({ facadeTheme });
        const ghostFillMaterial = new THREE.MeshBasicMaterial({
            color: 0xff7a45,
            transparent: true,
            opacity: 0.16,
            depthWrite: false,
            side: THREE.DoubleSide,
        });
        ghostFillMaterial.name = 'BakedReplacementGhostFill';
        const ghostEdgeMaterial = new THREE.LineBasicMaterial({
            color: 0xff9a72,
            transparent: true,
            opacity: 0.62,
            depthWrite: false,
        });
        ghostEdgeMaterial.name = 'BakedReplacementGhostEdges';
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
                groundM: finiteOrNull(m.groundM),
                triangles: Number(m.triangles) || 1000,
                levelTriangles: m.levelTriangles || {},
                civil: m.civil || null,
                levels: { far: null, coarse: null, fine: null },
                drawn: null,
                wanted: null,
                collision: null,
                collisionLevel: null,
                civilColliderParts: null,
                civilColliderSeq: 0,
                used: 0,
            };
        });

        const projectTracks = Array.isArray(ctx.customTrackCorridors) ? ctx.customTrackCorridors : [];
        const replacementDecisions = compileReplacementDecisions({
            decisions: ctx.replacementDecisions,
            projectTracks,
            anchorLon: ctx.anchorLon,
            anchorLat: ctx.anchorLat,
        });
        const onDemandTiles = Boolean(cfg.onDemandTiles || manifest.onDemandTiles);
        const state = {
            anchorLat: ctx.anchorLat,
            anchorLon: ctx.anchorLon,
            zoom: Number(cfg.zoom || manifest.zoom || 16),
            streamRadius: Number(cfg.radius ?? DEFAULT_STREAM_RADIUS),
            keepRadius: Number(cfg.keepRadius ?? DEFAULT_KEEP_RADIUS),
            manifestBaseUrl: new URL('./', manifestUrl).href,
            tileUrlTemplate: cfg.tileUrlTemplate || manifest.tileUrlTemplate || 'tiles/{z}/{x}/{y}.s3t1',
            modelUrlTemplate: cfg.modelUrlTemplate || manifest.modelUrlTemplate || null,
            directModelUrlTemplate: cfg.directModelUrlTemplate || manifest.directModelUrlTemplate || null,
            onDemandTiles,
            availableKeys: (!onDemandTiles && Array.isArray(manifest.tiles)) ? new Set(manifest.tiles) : null,
            root,
            modelGroup,
            materials,
            ghostFillMaterial,
            ghostEdgeMaterial,
            propGeos,
            replacementDecisions,
            proposalImpactIndex: null,
            clearanceRuns: [],
            ghostVisibility: 'orange',
            displaceCoBoredSiding: true,
            coBoredDisplacedOsmIds: new Set(),
            ghostedBuildingCount: 0,
            activePortalCapCount: 0,
            streetSigns: createBakedStreetSigns(manifest.streetLabels, ctx.anchorLon, ctx.anchorLat, root),
            debris: createBakedDebrisSystem(root),
            cityLife: null,
            lifeAbort: new AbortController(),
            halosVisible: null,
            decoder: createWorkerDecoder(),
            resident: new Map(),
            inFlight: new Map(),
            missing: new Set(),
            retryAfter: new Map(),
            uploadQueue: [],
            models,
            modelBudgetTriangles: Number(cfg.modelBudgetTriangles) || DEFAULT_MODEL_TRIANGLE_BUDGET,
            modelInFlight: new Map(),
            modelMissing: new Set(),
            modelUploadQueue: [],
            modelClock: 0,
            lastModelPlanX: Infinity,
            lastModelPlanZ: Infinity,
            lastModelFwdX: NaN,
            lastModelFwdZ: NaN,
            pendingTileCount: 0,
            pendingModelCount: 0,
            loadedModelCount: 0,
            cityLifeLoading: false,
            horizonLoading: false,
            unregisterActivityReaders: [],
            totalBytesDownloaded: 0,
            initialRevealMs: null,
            lastCenterKey: '',
            lastTileMs: 0,
            conversationCityId: pedestrianConversationCity(loc),
            travelHeading: null,
            travelFromX: 0,
            travelFromZ: 0,
            simTimeSec: 0,
            terrainListeners: new Set(),
            pendingTerrainBounds: [],
            lastTerrainNotifyMs: 0,
            railFormation: null,
            designClearance: null,
            designBuildings: null,
            designsReady: null,
        };
        active = state;
        if (ctx.hasDesigns) state.designsReady = settleDesigns(state);
        if (projectTracks.length > 0) {
            state.proposalImpactIndex = new ProposalTrackImpactIndex({
                anchorLat: ctx.anchorLat,
                anchorLon: ctx.anchorLon,
                features: projectTracks,
                halfWidthForFeature: (feature) => getTrackbedHalfWidthMeters(
                    feature?.properties || {},
                ) + 0.75,
                railFormation: () => state.railFormation || ctx.railFormation || null,
                absoluteToSceneY: (absY) => absY,
            });
        }
        clearBakedProjectCutouts();
        resetTrackDemolitions();
        hideGhostVisibilityToggle();
        hideCoBoredReplacementNotice({ resetDismissed: true });
        ctx.terrain = createTerrainReferenceAdapter(state, ctx);
        ctx.terrainSource = ctx.terrain;
        ctx.captureSurfaceBuildGround = function* captureBakedSurfaceBuildGround() {
            const terrain = ctx.terrain.captureReadSnapshot();
            const railModel = state.railFormation || ctx.railFormation || null;
            let railFormation = null;
            let handedOff = false;
            try {
                if (railModel && typeof railModel.captureReadSnapshotSteps === 'function') {
                    railFormation = yield* railModel.captureReadSnapshotSteps({
                        baseSceneYAtLocal: railModel.baseSceneYAtLocal,
                    });
                } else {
                    railFormation = railModel;
                }
                const dependencies = [terrain];
                if (railFormation && typeof railFormation.retain === 'function') {
                    dependencies.push(railFormation);
                }
                handedOff = true;
                return ownReadSnapshot({
                    terrain,
                    civilGround: ctx.civilGround || null,
                    railFormation,
                    roadFormation: null,
                    verticalAlignments: null,
                    mappedWater: null,
                    isCurrent: () => active === state
                        && (state.railFormation || ctx.railFormation || null) === railModel,
                }, dependencies);
            } finally {
                if (!handedOff) {
                    railFormation?.release?.();
                    terrain?.release?.();
                }
            }
        };
        if (typeof window !== 'undefined') {
            window.__bakedCityStats = bakedCityStats;
            window.__bakedCityReplacementControls = {
                setGhostVisibility: setBakedCityGhostVisibility,
                toggleGhostVisibility: toggleBakedCityGhostVisibility,
                setCoBoredDisplacement: setBakedCityCoBoredDisplacement,
            };
        }

        // Report all asynchronous baked tiles, landmark LODs, and city-life loading to the
        // shared background-activity registry so the HUD status dot stays amber until ready.
        state.unregisterActivityReaders = [
            registerBackgroundActivityReader(() => {
                if (active !== state) return null;
                const fetching = state.inFlight.size;
                const building = state.uploadQueue.length;
                const retrying = state.retryAfter?.size || 0;
                const pending = fetching + building + (state.pendingTileCount || 0);
                return {
                    kind: 'stream',
                    label: 'tiles',
                    loaded: state.resident.size,
                    fetching,
                    building,
                    pending,
                    retrying,
                };
            }),
            registerBackgroundActivityReader(() => {
                if (active !== state) return null;
                const fetching = state.modelInFlight.size;
                const building = state.modelUploadQueue.length;
                const pending = Math.max(fetching + building, state.pendingModelCount || 0);
                return {
                    kind: 'build',
                    label: 'buildings',
                    loaded: state.loadedModelCount || 0,
                    fetching,
                    building,
                    pending,
                };
            }),
            registerBackgroundActivityReader(() => {
                if (active !== state) return null;
                const activeLoads = (state.cityLifeLoading ? 1 : 0)
                    + (state.horizonLoading ? 1 : 0)
                    + (state.cityLife?.isLoading?.() ? 1 : 0);
                return {
                    kind: 'load',
                    label: 'scene',
                    fetching: activeLoads,
                    pending: activeLoads,
                };
            }),
        ];

        // Startup waits for the player's own 4 touching tiles and, where they are ready-made, the best planned LOD
        // ('fine' for immediate surroundings, 'coarse' for mid-range) of the closest landmark
        // buildings so the scene opens crisp instead of popping in from crude far silhouettes.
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
        const startupModels = ((state.modelUrlTemplate || state.directModelUrlTemplate) && state.models.length > 0)
            ? planBakedModels({
                models: state.models,
                playerX: 0,
                playerZ: 0,
                maxRangeM: 220,
                budgetTriangles: state.modelBudgetTriangles,
            }).slice(0, 16)
            : [];
        let totalStartupJobs = initialTiles.length;
        const reportProgress = (done, total) => {
            ctx.onBakedCityProgress?.({
                done,
                total,
                mb: state.totalBytesDownloaded / 1048576,
            });
        };
        let doneStartup = 0;
        const markStartupDone = () => {
            doneStartup += 1;
            reportProgress(doneStartup, totalStartupJobs);
        };
        reportProgress(0, totalStartupJobs);
        const startupJobs = initialTiles.map(t => fetchAndDecodeTile(state, t, { immediate: true })
            .finally(markStartupDone));
        // A server that has to bake the ground first would bake these buildings at the same time and
        // finish both late: then the world opens on its ground and the buildings follow.
        await Promise.race(startupJobs);
        if (active !== state) return;
        if (startupModels.length > 0 && state.lastTileMs <= SLOW_TILE_MS) {
            totalStartupJobs += startupModels.length;
            reportProgress(doneStartup, totalStartupJobs);
            let nextIdx = 0;
            const workers = Math.min(MAX_CONCURRENT_MODEL_FETCHES, startupModels.length);
            for (let w = 0; w < workers; w += 1) {
                startupJobs.push((async () => {
                    while (nextIdx < startupModels.length && active === state) {
                        const entry = startupModels[nextIdx++];
                        entry.model.wanted = entry.level;
                        await fetchAndDecodeModel(state, entry.model, entry.level, {
                            immediate: true,
                            needCollision: true,
                        }).finally(markStartupDone);
                    }
                })());
            }
        }
        await Promise.all(startupJobs);
        if (active !== state) return;
        if (state.resident.size === 0) {
            throw new Error(`No baked city tiles available near ${ctx.anchorLat.toFixed(4)}, ${ctx.anchorLon.toFixed(4)}`);
        }
        state.initialRevealMs = Math.round(performance.now() - startedAt);
        syncAtmosphere(state);
        state.streetSigns?.update(0, 0, true);
        prewarmBakedCityShaders(state.materials);

        // Kick off surrounding tiles, detailed model LODs, and dynamic city life asynchronously.
        // The first frame asks for the surrounding tiles, once it knows which way the player faces.
        state.streamDirty = true;
        pumpModels(state, 0, 0);
        state.lastModelPlanX = 0;
        state.lastModelPlanZ = 0;

        if (manifest.horizonUrl) {
            state.horizonLoading = true;
            const hUrl = new URL(manifest.horizonUrl, state.manifestBaseUrl).href;
            fetch(hUrl, { signal: state.lifeAbort.signal })
                .then(r => (r.ok ? r.json() : null))
                .then((payload) => {
                    if (!payload || active !== state) return;
                    const hb = payload.bounds;
                    if (hb && (state.anchorLon < hb.west - 0.5 || state.anchorLon > hb.east + 0.5
                        || state.anchorLat < hb.south - 0.5 || state.anchorLat > hb.north + 0.5)) {
                        return;
                    }
                    const built = buildDistantHorizonMesh(payload, state.anchorLon, state.anchorLat, {
                        onDemandTiles: state.onDemandTiles,
                    });
                    if (!built) return;
                    state.horizon = built;
                    state.root.add(built.mesh);
                    if (camera && camera.far < 18000) {
                        state.prevCameraFar = camera.far;
                        camera.far = 18000;
                        camera.updateProjectionMatrix();
                    }
                })
                .catch(() => {})
                .finally(() => {
                    state.horizonLoading = false;
                });
        }

function networkCoversAnchor(network, anchorLon, anchorLat) {
    if (!network) return false;
    const b = network.bounds;
    if (b && Number.isFinite(b.west) && Number.isFinite(b.east) && Number.isFinite(b.south) && Number.isFinite(b.north)) {
        return anchorLon >= b.west - 0.01 && anchorLon <= b.east + 0.01
            && anchorLat >= b.south - 0.01 && anchorLat <= b.north + 0.01;
    }
    // Fallback when prebaked network.json omits bounds: verify at least one road, tram,
    // or train edge actually lies within ~4 km of the active session anchor.
    const lists = [
        network.roadGraph?.edges,
        network.roads,
        network.tramGraph?.edges,
        network.trams,
        network.trains,
    ];
    for (const list of lists) {
        if (!Array.isArray(list)) continue;
        for (let i = 0; i < list.length; i += 1) {
            const pts = Array.isArray(list[i]) ? list[i] : (list[i]?.coords || list[i]?.pts);
            const p = pts?.[0];
            if (!p || !Number.isFinite(p[0]) || !Number.isFinite(p[1])) continue;
            if (Math.abs(p[0] - anchorLon) <= 0.05 && Math.abs(p[1] - anchorLat) <= 0.05) {
                return true;
            }
        }
    }
    return false;
}

async function fetchLocalSynthesizedNetwork(apiBase, anchorLon, anchorLat, signal) {
    if (!apiBase) return null;
    // Keep bbox tight (~1.6 km × 1.6 km around anchor) so dense cities never hit API row caps
    // and sort roads/walks nearest-first so streets around the player always have full traffic.
    const dLon = 0.010;
    const dLat = 0.0075;
    const bbox = [anchorLon - dLon, anchorLat - dLat, anchorLon + dLon, anchorLat + dLat]
        .map(v => v.toFixed(5)).join(',');
    const base = String(apiBase).replace(/\/+$/, '');
    const laneTopoEndpoint = getLaneTopologyEndpoint(getWorldProvider());
    const [res, topoBody] = await Promise.all([
        fetch(`${base}/roads/cab?bbox=${bbox}`, { signal }),
        laneTopoEndpoint
            ? fetch(`${base}/${laneTopoEndpoint}?bbox=${bbox}`, { signal })
                .then(r => (r.ok ? r.json() : null))
                .catch(() => null)
            : Promise.resolve(null),
    ]);
    if (!res.ok) return null;
    const fc = await res.json();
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
    const DRIVABLE = new Set(['primary', 'secondary', 'tertiary', 'residential', 'unclassified', 'living_street', 'trunk', 'primary_link', 'secondary_link']);
    const WALKABLE = new Set(['footway', 'pedestrian', 'path', 'living_street', 'residential', 'tertiary']);
    const dist2ToAnchor = (pts) => {
        const m = pts[Math.floor(pts.length / 2)];
        const dx = (m[0] - anchorLon) * 0.72;
        const dy = m[1] - anchorLat;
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
        const isTunnel = regime === 'tunnel';
        const isOneWay = String(props.tags?.oneway || props.oneway || '').toLowerCase() === 'yes';
        const isTopoCovered = props.osm_id != null && coveredWayIds.has(String(props.osm_id));
        for (const raw of lines) {
            if (!Array.isArray(raw) || raw.length < 2) continue;
            const pts = raw.map(c => [Number(c[0]), Number(c[1])]).filter(c => Number.isFinite(c[0]) && Number.isFinite(c[1]));
            if (pts.length < 2) continue;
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
                rawTrams.push({ pts, oneway: isOneWay, isBridge, d2: dist2ToAnchor(pts) });
            } else if (!isTunnel && DRIVABLE.has(hwType) && !isTopoCovered) {
                rawRoads.push({ pts, hw: hwType, oneway: isOneWay, isBridge, d2: dist2ToAnchor(pts) });
            } else if (!isTunnel && WALKABLE.has(hwType)) {
                rawWalks.push({ pts, isBridge, d2: dist2ToAnchor(pts) });
            }
        }
    }
    rawRoads.sort((a, b) => a.d2 - b.d2);
    rawWalks.sort((a, b) => a.d2 - b.d2);
    const roads = rawRoads.slice(0, 650);
    const walks = rawWalks.slice(0, 360).map(w => ({ coords: w.pts, isBridge: Boolean(w.isBridge) }));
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
                coords: lane.points.map(toGeoPair),
                hw: lane.highway || 'secondary',
                isBridge: Boolean(lane.tags?.bridge && lane.tags.bridge !== 'no'),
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
    const pushDirEdge = (pts, hw, isBridge) => {
        const idx = roadEdges.length;
        const startK = nodeKey(pts[0]);
        const endK = nodeKey(pts[pts.length - 1]);
        roadEdges.push({ coords: pts, hw, isBridge: Boolean(isBridge), next: [], _endK: endK });
        let list = outgoingByNode.get(startK);
        if (!list) outgoingByNode.set(startK, list = []);
        list.push(idx);
    };
    for (const r of roads) {
        pushDirEdge(r.pts, r.hw, r.isBridge);
        if (!r.oneway) pushDirEdge(r.pts.slice().reverse(), r.hw, r.isBridge);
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
    const pushTramEdge = (coords, isBridge) => {
        if (!Array.isArray(coords) || coords.length < 2) return;
        const idx = tramEdges.length;
        const startK = nodeKey(coords[0]);
        const endK = nodeKey(coords[coords.length - 1]);
        tramEdges.push({ coords, isBridge: Boolean(isBridge), next: [], _endK: endK });
        let list = outgoingTramByNode.get(startK);
        if (!list) outgoingTramByNode.set(startK, list = []);
        list.push(idx);
    };
    rawTrams.sort((a, b) => a.d2 - b.d2);
    for (const tr of rawTrams.slice(0, 480)) {
        pushTramEdge(tr.pts, tr.isBridge);
        if (!tr.oneway) pushTramEdge(tr.pts.slice().reverse(), tr.isBridge);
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
        trams: tramEdges,
        trains,
        roadGraph: { edges: roadEdges },
        roads: roadEdges,
        walks,
        topology: compiledTopology,
    };
}

        if (cfg.life !== false && (manifest.networkUrl || apiBase)) {
            state.cityLifeLoading = true;
            const netUrl = manifest.networkUrl ? new URL(manifest.networkUrl, state.manifestBaseUrl).href : null;
            const tramModelsUrl = manifest.tramModelsUrl
                ? new URL(manifest.tramModelsUrl, state.manifestBaseUrl).href
                : null;
            Promise.all([
                netUrl
                    ? fetch(netUrl, { signal: state.lifeAbort.signal }).then(r => (r.ok ? r.json() : null)).catch(() => null)
                    : Promise.resolve(null),
                tramModelsUrl
                    ? fetch(tramModelsUrl, { signal: state.lifeAbort.signal }).then(r => (r.ok ? r.json() : null)).catch(() => null)
                    : Promise.resolve(null),
            ])
                .then(async ([prebakedNetwork, tramModels]) => {
                    if (active !== state) return;
                    let network = prebakedNetwork;
                    if (!networkCoversAnchor(network, state.anchorLon, state.anchorLat)) {
                        network = await fetchLocalSynthesizedNetwork(
                            apiBase,
                            state.anchorLon,
                            state.anchorLat,
                            state.lifeAbort.signal,
                        ).catch(() => null);
                    }
                    if (!network || active !== state) return;
                    const activeNetwork = filterAmbientNetworkForReplacements(state, network);
                    state.compiledTopology = network.topology || null;
                    state.cityLife = createBakedCityLife({
                        network: activeNetwork,
                        tramModels,
                        tramGaugeM: manifest.tramGaugeM,
                        anchorLon: state.anchorLon,
                        anchorLat: state.anchorLat,
                        root: state.root,
                        facadeUniforms: state.materials.facadeUniforms,
                        sampleGroundY: bakedCityTerrainHeightAtLocal,
                        sampleBridgeY: (x, z, maxY = Infinity) => queryRoofAcrossResident(active, x, z, maxY, { bridgeOnly: true }),
                        sampleRailY: (x, z, maxY = Infinity, isTunnel = false, isBridge = false) => {
                            const hit = findEntryAtLocal(active, x, z);
                            const exactY = hit ? hit.entry.collision.groundYAt(x, z, maxY, 'rail') : null;
                            // Underground tunnel tracks ride strictly on the baked tunnel floor (`bridgeDeck`),
                            // never snapping up onto the surface street or hillside roof overhead!
                            if (isTunnel) {
                                const tunY = queryRoofAcrossResident(active, x, z, maxY, { bridgeOnly: true });
                                if (Number.isFinite(tunY)) return tunY;
                            }
                            // Elevated rail bridges ride on the baked rail bridgeDeck.
                            if (isBridge) {
                                const brY = queryRoofAcrossResident(active, x, z, maxY, { bridgeOnly: true });
                                if (Number.isFinite(brY)) return brY;
                            }
                            // At-grade rail tracks MUST stay on their ground ballast bed (`exactY`) even
                            // when passing underneath a road overpass (`bridgeDeck` overhead)! Only fall
                            // back to `bridgeOnly` when `exactY` is carved/missing (e.g. tunnel mouth).
                            let best = (Number.isFinite(exactY) && exactY <= maxY) ? exactY : -Infinity;
                            if (best === -Infinity) {
                                const brY = queryRoofAcrossResident(active, x, z, maxY, { bridgeOnly: true });
                                if (Number.isFinite(brY) && brY <= maxY) best = brY;
                            }
                            if (isBridge && active?.models?.length && Number.isFinite(exactY) && exactY <= maxY) {
                                for (const m of active.models) {
                                    if (!m.collision) continue;
                                    const r = (m.radiusM || 40) + 6;
                                    if (Math.abs(x - m.sceneX) > r || Math.abs(z - m.sceneZ) > r) continue;
                                    const lmY = m.collision.roofYAt(x, z, Math.min(maxY, exactY + 14));
                                    if (Number.isFinite(lmY) && lmY > best && lmY <= Math.min(maxY, exactY + 14)) best = lmY;
                                }
                            }
                            if (best === -Infinity) {
                                const fallbackY = Number.isFinite(exactY)
                                    ? exactY
                                    : (hit ? sampleTileHeightGrid(hit.entry.decoded, hit.lx, hit.lz) : null);
                                if (Number.isFinite(fallbackY)) best = fallbackY;
                            }
                            return best > -Infinity ? best : null;
                        },
                        getNearbyProps: bakedCityPropsNear,
                        getExternalVehiclesNear: getExternalControlledOrParkedVehiclesNear,
                        sampleWaterY: bakedCityWaterYAtLocal,
                        conversationCityId: state.conversationCityId,
                        signal: state.lifeAbort.signal,
                    });
                })
                .catch(() => {})
                .finally(() => {
                    state.cityLifeLoading = false;
                });
        }
    },

    onFrame(pose, local, dt) {
        const state = active;
        if (!state) return;
        const simDt = Number.isFinite(dt) ? Math.max(0, Math.min(0.1, dt)) : null;
        state.simTimeSec += simDt !== null ? simDt : 0.016;
        if (state.horizon && camera && camera.far < 18000) {
            if (state.prevCameraFar == null) state.prevCameraFar = camera.far;
            camera.far = 18000;
            camera.updateProjectionMatrix();
        }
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

        // Upload at most MAX_MODEL_UPLOADS_PER_FRAME decoded custom models per frame,
        // and never stack a tile upload and a custom model upload in the same frame.
        let modelUploaded = 0;
        while (uploaded === 0 && state.modelUploadQueue.length > 0 && modelUploaded < MAX_MODEL_UPLOADS_PER_FRAME) {
            const next = state.modelUploadQueue.shift();
            publishDecodedModel(state, next.record, next.level, next.decoded);
            modelUploaded += 1;
        }

        const lon = Number.isFinite(pose?.lon)
            ? pose.lon
            : (Number.isFinite(local?.x) ? localToGeo(local.x, local.z, state.anchorLon, state.anchorLat).lon : state.anchorLon);
        const lat = Number.isFinite(pose?.lat)
            ? pose.lat
            : (Number.isFinite(local?.z) ? localToGeo(local.x, local.z, state.anchorLon, state.anchorLat).lat : state.anchorLat);
        const playerPos = geoToLocal(lon, lat, state.anchorLon, state.anchorLat);
        state.lastPlayerX = playerPos.x;
        state.lastPlayerZ = playerPos.z;
        updateTravelHeading(state, playerPos.x, playerPos.z);
        const center = lonLatToTile(lon, lat, state.zoom);
        const centerKey = tileKey(center.z, center.x, center.y);
        if (centerKey !== state.lastCenterKey || state.streamDirty || (state.inFlight.size < tileFetchLimit(state.lastTileMs) && state.uploadQueue.length === 0 && state.pendingTileCount > 0)) {
            state.lastCenterKey = centerKey;
            pumpStreaming(state, lon, lat);
        }
        const lodMoved = Math.hypot(playerPos.x - (state.lastTreeLodX ?? 1e9), playerPos.z - (state.lastTreeLodZ ?? 1e9));
        const curFwd = getCameraForwardXZ();
        const lodTurned = Boolean(curFwd && (
            !Number.isFinite(state.lastLodFwdX)
            || (curFwd.x * state.lastLodFwdX + curFwd.z * state.lastLodFwdZ) < 0.985
        ));
        if (lodMoved >= 12 || lodTurned) {
            state.lastTreeLodX = playerPos.x;
            state.lastTreeLodZ = playerPos.z;
            if (curFwd) {
                state.lastLodFwdX = curFwd.x;
                state.lastLodFwdZ = curFwd.z;
            }
            updateTileLods(state, playerPos.x, playerPos.z, curFwd);
        }
        if (state.seaHorizonDirty) {
            rebuildSeaHorizon(state);
        }
        if (state.pendingTerrainBounds.length > 0 && state.terrainListeners?.size) {
            const settled = state.inFlight.size === 0 && state.uploadQueue.length === 0;
            if (settled) {
                const bounds = state.pendingTerrainBounds.splice(0);
                state.nearTerrainRevision = (state.nearTerrainRevision || 1) + 1;
                state.lastTerrainNotifyMs = performance.now();
                const event = state.railFormation ? { bounds } : {};
                for (const listener of state.terrainListeners) {
                    try { listener(state.nearTerrainRevision, event); } catch { /* listener error isolated */ }
                }
            }
        }
        const playerY = Number.isFinite(local?.y) ? local.y : (Number.isFinite(camera?.position?.y) ? camera.position.y : null);
        const movedM = Math.hypot(playerPos.x - state.lastModelPlanX, playerPos.z - state.lastModelPlanZ);
        const modelTurned = Boolean(curFwd && (
            !Number.isFinite(state.lastModelFwdX)
            || (curFwd.x * state.lastModelFwdX + curFwd.z * state.lastModelFwdZ) < 0.95
        ));
        if (movedM >= 15 || modelTurned || (state.modelPlanDirty && state.modelInFlight.size < MAX_CONCURRENT_MODEL_FETCHES && state.modelUploadQueue.length === 0)) {
            state.lastModelPlanX = playerPos.x;
            state.lastModelPlanZ = playerPos.z;
            if (curFwd) {
                state.lastModelFwdX = curFwd.x;
                state.lastModelFwdZ = curFwd.z;
            }
            pumpModels(state, playerPos.x, playerPos.z, curFwd, playerY);
        }
        state.streetSigns?.update(playerPos.x, playerPos.z, false);
        state.debris?.update(simDt !== null ? simDt : 0.016, (dx, dz, dy) => bakedCitySupportYAtLocal(dx, dz, { maxY: dy + 1.5 }));
        state.cityLife?.update(playerPos.x, playerPos.z, simDt, playerY);
    },

    endSession() {
        const state = active;
        if (!state) return;
        active = null;
        setBakedDesignGround([]);
        clearBakedProjectCutouts();
        resetTrackDemolitions();
        hideGhostVisibilityToggle();
        hideCoBoredReplacementNotice({ resetDismissed: true });
        state.terrainListeners?.clear();
        state.railFormation = null;
        for (const unreg of state.unregisterActivityReaders || []) unreg();
        state.unregisterActivityReaders = [];
        state.lifeAbort?.abort();
        state.cityLife?.dispose();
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
        state.streetSigns?.dispose();
        state.debris?.dispose();
        if (state.seaHorizon) {
            state.seaHorizon.mesh.parent?.remove(state.seaHorizon.mesh);
            state.seaHorizon.geo.dispose();
            state.seaHorizon = null;
        }
        if (state.horizon) {
            state.horizon.mesh.parent?.remove(state.horizon.mesh);
            state.horizon.geo.dispose();
            state.horizon.mat.dispose();
            state.horizon = null;
        }
        if (state.prevCameraFar != null && camera) {
            camera.far = state.prevCameraFar;
            camera.updateProjectionMatrix();
            state.prevCameraFar = null;
        }
        state.root.parent?.remove(state.root);
        state.ghostFillMaterial?.dispose?.();
        state.ghostEdgeMaterial?.dispose?.();
        state.materials.dispose();
        state.propGeos.dispose();
    },
};
