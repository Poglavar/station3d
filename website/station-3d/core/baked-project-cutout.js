// Dynamic GPU + CPU surface cutouts for user-drawn transit projects overlaid on
// baked S3T1 city tiles. Opens baked ground/road meshes for:
//   1. Open-cut rail trenches (from RailFormationModel.profiles terrain excavations)
//   2. Oriented 3D tunnel portal mouths (keeping the hillside above the crown intact)
//   3. Planner ramp trenches and underground station stairwells (at any ASL height)
//   4. The ground applied designs lay themselves (parks, squares, lakes, streets)

import * as THREE from 'three';
import { bindRenderOriginShader } from './render-origin.js';
import { formationTerrainCutoutMaskRegions } from './road-formation.js';
import {
    getPlannerEntranceCutUniforms,
    getPlannerSurfaceCutoutUniforms,
    PLANNER_ENTRANCE_CUT_MAX,
} from '../world/planner-surface-cutout.js';

export const BAKED_PORTAL_CUT_MAX = 16;
const DEFAULT_PORTAL_CROWN_M = 7.4;

const fallbackMask = new THREE.DataTexture(new Uint8Array([0, 0, 0, 255]), 1, 1);
fallbackMask.needsUpdate = true;

const railCutUniforms = {
    uBakedRailCutMask: { value: fallbackMask },
    uBakedRailCutCenter: { value: new THREE.Vector2() },
    uBakedRailCutHalfSize: { value: 1 },
    uBakedRailCutEnabled: { value: 0 },
};

// Each oriented portal box is stored in three vec4 slots:
//   boxA = (mouthX, mouthZ, tangentX, tangentZ)
//   boxB = (beforeM, afterM, halfWidthM, minY)
//   boxC = (maxY, 0, 0, 0)
const portalCutUniforms = {
    uBakedPortalA: { value: Array.from({ length: BAKED_PORTAL_CUT_MAX }, () => new THREE.Vector4()) },
    uBakedPortalB: { value: Array.from({ length: BAKED_PORTAL_CUT_MAX }, () => new THREE.Vector4()) },
    uBakedPortalMaxY: { value: new Float32Array(BAKED_PORTAL_CUT_MAX) },
    uBakedPortalCount: { value: 0 },
};

let activeRailCutTexture = null;
let activeRailCutRegions = [];
// Drawn over by a design's own ground: hidden, but still what one stands on.
let designGroundRegions = [];
let activePortalBoxes = [];
// What drawn structures open under themselves (stairs built into a slope, a sunken fountain).
let structureOpenings = [];

function pointInRing(x, z, ring) {
    if (!Array.isArray(ring) || ring.length < 3) return false;
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
        const xi = ring[i].x;
        const zi = ring[i].z;
        const xj = ring[j].x;
        const zj = ring[j].z;
        const intersects = ((zi > z) !== (zj > z))
            && (x < ((xj - xi) * (z - zi)) / ((zj - zi) || 1e-12) + xi);
        if (intersects) inside = !inside;
    }
    return inside;
}

function pointInRegion(x, z, region) {
    const b = region.bounds;
    if (b && (x < b.minX || x > b.maxX || z < b.minZ || z > b.maxZ)) return false;
    if (!pointInRing(x, z, region.ring)) return false;
    if (Array.isArray(region.clipRings) && region.clipRings.length > 0) {
        for (const clip of region.clipRings) {
            if (pointInRing(x, z, clip)) return true;
        }
        return false;
    }
    return true;
}

function resolvePortalVerticalRange(opening, tunnelRuns) {
    const ox = Number(opening?.x);
    const oz = Number(opening?.z);
    let bestRun = null;
    let bestMouth = null;
    let bestDistSq = Infinity;
    for (const run of tunnelRuns || []) {
        const samples = run?.samples;
        if (!Array.isArray(samples) || samples.length === 0) continue;
        const candidates = [samples[0], samples[samples.length - 1]];
        for (const s of candidates) {
            if (!Number.isFinite(s?.x) || !Number.isFinite(s?.z)) continue;
            const dSq = (s.x - ox) ** 2 + (s.z - oz) ** 2;
            if (dSq < bestDistSq) {
                bestDistSq = dSq;
                bestRun = run;
                bestMouth = s;
            }
        }
    }
    const railY = Number.isFinite(bestMouth?.railY) ? bestMouth.railY : null;
    if (railY === null) return null;
    const crownM = Number.isFinite(bestRun?.tunnelPortalCrownM) && bestRun.tunnelPortalCrownM > 2
        ? bestRun.tunnelPortalCrownM
        : DEFAULT_PORTAL_CROWN_M;
    return {
        minY: railY - 1.5,
        maxY: railY + crownM,
    };
}

function rasterizeCutoutRegions(regions, {
    createCanvas = () => (typeof document !== 'undefined' ? document.createElement('canvas') : null),
    maxSizePx = 2048,
    metresPerPixel = 0.5,
} = {}) {
    if (!regions.length) return null;
    let minX = Infinity;
    let minZ = Infinity;
    let maxX = -Infinity;
    let maxZ = -Infinity;
    for (const region of regions) {
        const ring = region.ring;
        for (const p of ring) {
            if (!Number.isFinite(p?.x) || !Number.isFinite(p?.z)) continue;
            if (p.x < minX) minX = p.x;
            if (p.z < minZ) minZ = p.z;
            if (p.x > maxX) maxX = p.x;
            if (p.z > maxZ) maxZ = p.z;
        }
    }
    if (!(minX < maxX) || !(minZ < maxZ)) return null;
    const centerX = (minX + maxX) * 0.5;
    const centerZ = (minZ + maxZ) * 0.5;
    const halfSizeM = Math.max(16, Math.ceil(Math.max(maxX - minX, maxZ - minZ) * 0.5 + 4));
    const canvas = createCanvas();
    if (!canvas) return null;
    const sizePx = Math.min(maxSizePx, Math.max(256, 2 ** Math.ceil(Math.log2((halfSizeM * 2) / metresPerPixel))));
    canvas.width = sizePx;
    canvas.height = sizePx;
    const ctx2d = canvas.getContext('2d');
    if (!ctx2d) return null;

    ctx2d.fillStyle = '#000';
    ctx2d.fillRect(0, 0, sizePx, sizePx);
    ctx2d.fillStyle = '#fff';
    const px = x => ((x - centerX + halfSizeM) / (2 * halfSizeM)) * sizePx;
    const pz = z => ((z - centerZ + halfSizeM) / (2 * halfSizeM)) * sizePx;

    const traceRing = (ring) => {
        ctx2d.moveTo(px(ring[0].x), pz(ring[0].z));
        for (let i = 1; i < ring.length; i += 1) ctx2d.lineTo(px(ring[i].x), pz(ring[i].z));
        ctx2d.closePath();
    };

    for (const region of regions) {
        if (!Array.isArray(region.ring) || region.ring.length < 3) continue;
        ctx2d.save();
        if (Array.isArray(region.clipRings) && region.clipRings.length > 0) {
            ctx2d.beginPath();
            for (const clip of region.clipRings) {
                if (Array.isArray(clip) && clip.length >= 3) traceRing(clip);
            }
            ctx2d.clip();
        }
        ctx2d.beginPath();
        traceRing(region.ring);
        const holes = (region.holes || []).filter(hole => hole.length >= 3);
        holes.forEach(traceRing);
        ctx2d.fill(holes.length ? 'evenodd' : 'nonzero');
        ctx2d.restore();
    }

    const texture = new THREE.CanvasTexture(canvas);
    texture.name = 'BakedProjectRailCutoutMask';
    texture.flipY = false;
    texture.wrapS = THREE.ClampToEdgeWrapping;
    texture.wrapT = THREE.ClampToEdgeWrapping;
    texture.minFilter = THREE.LinearFilter;
    texture.magFilter = THREE.LinearFilter;
    texture.generateMipmaps = false;
    texture.needsUpdate = true;
    return { texture, centerX, centerZ, halfSizeM };
}

export function clearBakedProjectCutouts() {
    if (activeRailCutTexture) {
        activeRailCutTexture.dispose();
        activeRailCutTexture = null;
    }
    railCutUniforms.uBakedRailCutMask.value = fallbackMask;
    railCutUniforms.uBakedRailCutCenter.value.set(0, 0);
    railCutUniforms.uBakedRailCutHalfSize.value = 1;
    railCutUniforms.uBakedRailCutEnabled.value = 0;
    portalCutUniforms.uBakedPortalCount.value = 0;
    activeRailCutRegions = [];
    activePortalBoxes = [];
}

// regions: [{ ring, holes }] in scene metres; takes effect with the next update from the rail formation.
export function setBakedDesignGround(regions) {
    designGroundRegions = regions || [];
}

// boxes: as an active portal's, in scene metres; takes effect with the next update from the rail formation.
export function setBakedStructureOpenings(boxes) {
    structureOpenings = boxes || [];
}

export function updateBakedProjectCutoutsFromRailFormation(formation, options = {}) {
    clearBakedProjectCutouts();
    if (!formation && !designGroundRegions.length && !structureOpenings.length) return { cutRegions: 0, portals: 0 };

    const cutRegions = [];
    for (const profile of formation?.profiles || []) {
        const regions = formationTerrainCutoutMaskRegions(profile);
        for (const r of regions) {
            if (Array.isArray(r?.ring) && r.ring.length >= 3) cutRegions.push(r);
        }
    }
    activeRailCutRegions = cutRegions;

    const hidden = [...cutRegions, ...designGroundRegions];
    if (hidden.length > 0) {
        const raster = rasterizeCutoutRegions(hidden, designGroundRegions.length ? { metresPerPixel: 0.2, ...options } : options);
        if (raster) {
            activeRailCutTexture = raster.texture;
            railCutUniforms.uBakedRailCutMask.value = raster.texture;
            railCutUniforms.uBakedRailCutCenter.value.set(raster.centerX, raster.centerZ);
            railCutUniforms.uBakedRailCutHalfSize.value = raster.halfSizeM;
            railCutUniforms.uBakedRailCutEnabled.value = 1;
        }
    }

    const openings = formation?.getTunnelPortalTerrainOpenings?.() || [];
    const tunnelRuns = formation?.getTunnelRuns?.() || [];
    const portals = [];
    for (const opening of openings) {
        if (portals.length >= BAKED_PORTAL_CUT_MAX) break;
        const range = resolvePortalVerticalRange(opening, tunnelRuns);
        if (!range) continue;
        const box = {
            x: Number(opening.x),
            z: Number(opening.z),
            tangentX: Number(opening.tangentX),
            tangentZ: Number(opening.tangentZ),
            beforeM: Math.max(0.5, Number(opening.beforeM) || 2),
            afterM: Math.max(1.0, Number(opening.afterM) || 8),
            halfWidthM: Math.max(1.5, Number(opening.halfWidthM) || 4),
            minY: range.minY,
            maxY: range.maxY,
        };
        if (![box.x, box.z, box.tangentX, box.tangentZ].every(Number.isFinite)) continue;
        portals.push(box);
    }
    portals.push(...structureOpenings.slice(0, BAKED_PORTAL_CUT_MAX - portals.length));
    portals.forEach((box, i) => {
        portalCutUniforms.uBakedPortalA.value[i].set(box.x, box.z, box.tangentX, box.tangentZ);
        portalCutUniforms.uBakedPortalB.value[i].set(box.beforeM, box.afterM, box.halfWidthM, box.minY);
        portalCutUniforms.uBakedPortalMaxY.value[i] = box.maxY;
    });
    portalCutUniforms.uBakedPortalCount.value = portals.length;
    activePortalBoxes = portals;
    return { cutRegions: cutRegions.length, portals: portals.length };
}

export function isPointInsideBakedProjectCutout(x, z, y = null) {
    if (!Number.isFinite(x) || !Number.isFinite(z)) return false;
    for (const region of activeRailCutRegions) {
        if (pointInRegion(x, z, region)) return true;
    }
    for (const box of activePortalBoxes) {
        const dx = x - box.x;
        const dz = z - box.z;
        const along = dx * box.tangentX + dz * box.tangentZ;
        if (along < -box.beforeM || along > box.afterM) continue;
        const across = Math.abs(dx * box.tangentZ - dz * box.tangentX);
        if (across > box.halfWidthM) continue;
        if (!Number.isFinite(y) || (y >= box.minY - 0.5 && y <= box.maxY + 0.5)) return true;
    }
    return false;
}

export function getBakedProjectCutoutState() {
    return {
        railCutEnabled: railCutUniforms.uBakedRailCutEnabled.value > 0,
        railCutRegions: activeRailCutRegions.length,
        portalCount: activePortalBoxes.length,
        portals: activePortalBoxes.map(b => ({ ...b })),
    };
}

export function applyBakedProjectSurfaceCutout(material) {
    if (!material) return material;
    material.userData ||= {};
    if (material.userData.bakedProjectSurfaceCutout) return material;

    const previousCompile = material.onBeforeCompile;
    const previousCacheKey = material.customProgramCacheKey;
    const entranceUniforms = getPlannerEntranceCutUniforms();
    const plannerUniforms = getPlannerSurfaceCutoutUniforms();

    material.onBeforeCompile = (shader, renderer) => {
        if (typeof previousCompile === 'function') previousCompile.call(material, shader, renderer);
        bindRenderOriginShader(shader);
        Object.assign(
            shader.uniforms,
            railCutUniforms,
            portalCutUniforms,
            entranceUniforms,
            plannerUniforms,
        );
        shader.vertexShader = shader.vertexShader
            .replace(
                '#include <common>',
                '#include <common>\nvarying vec3 vBakedProjCutWorldPos;',
            )
            .replace(
                '#include <displacementmap_vertex>',
                `#include <displacementmap_vertex>
vec4 bakedProjCutPos = vec4(transformed, 1.0);
#ifdef USE_BATCHING
    bakedProjCutPos = batchingMatrix * bakedProjCutPos;
#endif
#ifdef USE_INSTANCING
    bakedProjCutPos = instanceMatrix * bakedProjCutPos;
#endif
vBakedProjCutWorldPos = (modelMatrix * bakedProjCutPos).xyz;`,
            );
        shader.fragmentShader = shader.fragmentShader
            .replace(
                '#include <common>',
                `#include <common>
#define BAKED_PORTAL_CUT_MAX ${BAKED_PORTAL_CUT_MAX}
#define PLANNER_ENTRANCE_CUT_MAX ${PLANNER_ENTRANCE_CUT_MAX}
varying vec3 vBakedProjCutWorldPos;
uniform sampler2D uBakedRailCutMask;
uniform vec2 uBakedRailCutCenter;
uniform float uBakedRailCutHalfSize;
uniform float uBakedRailCutEnabled;
uniform vec4 uBakedPortalA[BAKED_PORTAL_CUT_MAX];
uniform vec4 uBakedPortalB[BAKED_PORTAL_CUT_MAX];
uniform float uBakedPortalMaxY[BAKED_PORTAL_CUT_MAX];
uniform int uBakedPortalCount;
uniform sampler2D uPlannerSurfaceCutoutMask;
uniform vec2 uPlannerSurfaceCutoutCenter;
uniform float uPlannerSurfaceCutoutHalfSize;
uniform float uPlannerSurfaceCutoutEnabled;
uniform vec4 uPlannerEntranceCuts[PLANNER_ENTRANCE_CUT_MAX];
uniform float uPlannerEntranceCutRadii[PLANNER_ENTRANCE_CUT_MAX];
uniform int uPlannerEntranceCutCount;`,
            )
            .replace(
                '#include <clipping_planes_fragment>',
                `vec3 bakedCutAbsPos = vBakedProjCutWorldPos;
bakedCutAbsPos.xz += uRenderOriginXZ;
if (uBakedRailCutEnabled > 0.5) {
    vec2 railCutUv = (bakedCutAbsPos.xz - uBakedRailCutCenter) / (2.0 * uBakedRailCutHalfSize) + 0.5;
    if (railCutUv.x >= 0.0 && railCutUv.x <= 1.0 && railCutUv.y >= 0.0 && railCutUv.y <= 1.0) {
        if (texture2D(uBakedRailCutMask, railCutUv).r > 0.5) discard;
    }
}
for (int i = 0; i < BAKED_PORTAL_CUT_MAX; i++) {
    if (i >= uBakedPortalCount) break;
    vec4 pa = uBakedPortalA[i];
    vec4 pb = uBakedPortalB[i];
    if (bakedCutAbsPos.y >= pb.w && bakedCutAbsPos.y <= uBakedPortalMaxY[i]) {
        vec2 rel = bakedCutAbsPos.xz - pa.xy;
        float along = dot(rel, pa.zw);
        if (along >= -pb.x && along <= pb.y) {
            float across = abs(rel.x * pa.w - rel.y * pa.z);
            if (across <= pb.z) discard;
        }
    }
}
if (uPlannerSurfaceCutoutEnabled > 0.5) {
    vec2 plannerUv = (bakedCutAbsPos.xz - uPlannerSurfaceCutoutCenter) / (2.0 * uPlannerSurfaceCutoutHalfSize) + 0.5;
    if (plannerUv.x >= 0.0 && plannerUv.x <= 1.0 && plannerUv.y >= 0.0 && plannerUv.y <= 1.0) {
        if (texture2D(uPlannerSurfaceCutoutMask, plannerUv).r > 0.5) discard;
    }
}
for (int i = 0; i < PLANNER_ENTRANCE_CUT_MAX; i++) {
    if (i >= uPlannerEntranceCutCount) break;
    vec4 ec = uPlannerEntranceCuts[i];
    vec2 axis = ec.zw - ec.xy;
    float lenSq = max(dot(axis, axis), 1e-6);
    float t = clamp(dot(bakedCutAbsPos.xz - ec.xy, axis) / lenSq, 0.0, 1.0);
    if (distance(bakedCutAbsPos.xz, ec.xy + axis * t) <= uPlannerEntranceCutRadii[i]) discard;
}
#include <clipping_planes_fragment>`,
            );
    };
    material.customProgramCacheKey = () => {
        const base = typeof previousCacheKey === 'function' ? previousCacheKey.call(material) : '';
        return `${base}|baked-project-cutout-v1`;
    };
    material.userData.bakedProjectSurfaceCutout = true;
    material.needsUpdate = true;
    return material;
}
