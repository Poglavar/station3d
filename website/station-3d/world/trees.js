// Every tree Station3D draws from a description (where it stands, how tall, what kind): the city's own
// street trees and the trees of a plan. A better tree made here is better in both.
// core/tree-description.js turns descriptions into the numbers buildTreeInstances() takes.

import * as THREE from 'three';
import { createTreeMaterials } from '../core/baked-facade-material.js';
import { registerShared, unregisterShared } from '../core/dispose.js';
import { TREE_STRIDE } from '../core/tree-description.js';
import { createColoredCyl, mergeColoredGeometries } from './colored-geometry.js';

const TREE_LOD_NEAR_M = 150;
const TREE_LOD_FAR_M = 185;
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
const HIDDEN = new THREE.Matrix4().makeScale(0, 0, 0);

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

function createTreeGeometries() {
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
    return { trunkGeo, crownGeoA, crownGeoB, coniferGeo, trunkFarGeo, crownFarGeo, coniferFarGeo };
}

let kit = null;
let kitUsers = 0;

/** The one set of tree shapes and materials, shared by everyone who draws trees; give it back with releaseTreeKit(). */
export function acquireTreeKit() {
    if (!kit) {
        kit = { geometries: createTreeGeometries(), materials: createTreeMaterials() };
        registerShared(...Object.values(kit.geometries), ...kit.materials.all, ...kit.materials.textures);
    }
    kitUsers += 1;
    return kit;
}

export function releaseTreeKit() {
    if (kitUsers === 0) return;
    kitUsers -= 1;
    if (kitUsers > 0) return;
    const owned = [...Object.values(kit.geometries), ...kit.materials.all, ...kit.materials.textures];
    unregisterShared(...owned);
    for (const resource of owned) resource?.dispose();
    kit = null;
}

/**
 * Draws packed trees (TREE_STRIDE numbers each, see core/tree-description.js) as instanced meshes:
 * leafy ones in `near`, cheap ones in `far`. hide(i) removes one tree.
 */
export function buildTreeInstances(trees, { geometries, materials }, name) {
    const treeCount = Math.floor(trees.length / TREE_STRIDE);
    const near = new THREE.Group();
    near.name = `${name}sNear`;
    near.matrixAutoUpdate = false;
    near.updateMatrix();
    const far = new THREE.Group();
    far.name = `${name}sFar`;
    far.visible = false;
    far.matrixAutoUpdate = false;
    far.updateMatrix();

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
        const off = i * TREE_STRIDE;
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

    const trunks = new THREE.InstancedMesh(geometries.trunkGeo, materials.treeTrunk, treeCount);
    trunks.name = `${name}Trunks`;
    trunks.castShadow = false;
    trunks.receiveShadow = true;
    trunks.matrixAutoUpdate = false;
    for (let i = 0; i < treeCount; i += 1) {
        const off = i * TREE_STRIDE;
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
    near.add(trunks);

    // Far-LOD trunks share the exact matrix & color buffers (zero extra RAM, 22x fewer tris)
    const trunksFar = new THREE.InstancedMesh(geometries.trunkFarGeo, materials.treeTrunkFar, treeCount);
    trunksFar.name = `${name}TrunksFar`;
    trunksFar.castShadow = false;
    trunksFar.receiveShadow = false;
    trunksFar.matrixAutoUpdate = false;
    trunksFar.instanceMatrix = trunks.instanceMatrix;
    trunksFar.instanceColor = trunks.instanceColor;
    trunksFar.boundingSphere = trunks.boundingSphere;
    trunksFar.updateMatrix();
    far.add(trunksFar);

    const addBroadleafBatch = (indices, geo, mat, batchName, yFrac, syFrac, targetGroup, castShadow) => {
        if (indices.length === 0) return;
        const crowns = new THREE.InstancedMesh(geo, mat, indices.length);
        crowns.name = batchName;
        crowns.castShadow = castShadow;
        crowns.receiveShadow = castShadow;
        crowns.matrixAutoUpdate = false;
        for (let k = 0; k < indices.length; k += 1) {
            const off = indices[k] * TREE_STRIDE;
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
    const crownsMeshA = addBroadleafBatch(broadleafA, geometries.crownGeoA, materials.treeCrown, `${name}CrownsA`, 0.62, 0.42, near, true);
    const crownsMeshB = addBroadleafBatch(broadleafB, geometries.crownGeoB, materials.treeCrown, `${name}CrownsB`, 0.60, 0.44, near, true);
    const crownsMeshFar = addBroadleafBatch(broadleafAll, geometries.crownFarGeo, materials.treeCrownFar, `${name}CrownsFar`, 0.61, 0.42, far, false);

    let conesMesh = null;
    if (conifers.length > 0) {
        const cones = new THREE.InstancedMesh(geometries.coniferGeo, materials.treeConifer, conifers.length);
        conesMesh = cones;
        cones.name = `${name}ConiferCrowns`;
        cones.castShadow = true;
        cones.receiveShadow = true;
        cones.matrixAutoUpdate = false;
        for (let k = 0; k < conifers.length; k += 1) {
            const off = conifers[k] * TREE_STRIDE;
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
        near.add(cones);

        const conesFar = new THREE.InstancedMesh(geometries.coniferFarGeo, materials.treeCrownFar, conifers.length);
        conesFar.name = `${name}ConiferCrownsFar`;
        conesFar.castShadow = false;
        conesFar.receiveShadow = false;
        conesFar.matrixAutoUpdate = false;
        conesFar.instanceMatrix = cones.instanceMatrix;
        conesFar.instanceColor = cones.instanceColor;
        conesFar.boundingSphere = cones.boundingSphere;
        conesFar.updateMatrix();
        far.add(conesFar);
    }

    const hideSlot = (mesh, index) => {
        if (!mesh || !(index >= 0)) return;
        mesh.setMatrixAt(index, HIDDEN);
        mesh.instanceMatrix.needsUpdate = true;
    };
    return {
        near,
        far,
        crownColorHex(i) {
            const tone = Math.round(trees[i * TREE_STRIDE + 5]);
            return tone >= 4
                ? CONIFER_TONE_COLORS[(tone - 4) % CONIFER_TONE_COLORS.length].getHex()
                : TREE_TONE_COLORS[(tone * 2) % TREE_TONE_COLORS.length].getHex();
        },
        hide(i) {
            hideSlot(trunks, i);
            const slot = treeBatchSlot[i];
            if (slot?.kind === 'conifer') return hideSlot(conesMesh, slot.idx);
            hideSlot(slot?.kind === 'broadA' ? crownsMeshA : crownsMeshB, slot?.idx);
            hideSlot(crownsMeshFar, slot?.allIdx);
        },
    };
}

/** Shows the leafy or the cheap trees for a distance, with some slack so they do not flicker; returns whether the leafy ones show. */
export function drawTreesAtDistance(near, far, distM, wasNear) {
    const isNear = wasNear !== false ? distM <= TREE_LOD_FAR_M : distM < TREE_LOD_NEAR_M;
    if (wasNear !== isNear) {
        near.visible = isNear;
        far.visible = !isNear;
    }
    return isNear;
}
