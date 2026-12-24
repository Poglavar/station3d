// GPU-instanced diverse pedestrian archetypes (men, women with skirts/coats,
// women with ponytails/buns, children with backpacks) and multi-breed leashed
// dogs (small terrier/dachshund, medium retriever, tall shepherd/husky).
// Uses per-instance skin/hair/coat shader attributes to maximize visual variety
// in just a handful of shared draw calls.

import * as THREE from 'three';

export const PED_SKIN_PALETTE = [
    0xf5cfb0, 0xe8bfa0, 0xd8a882, 0xb88159, 0x8d5a3b, 0xf2d5be,
].map(c => new THREE.Color(c));

export const PED_HAIR_PALETTE = [
    0x1d1816, 0x3b2a20, 0x5c3c24, 0x8a5c34, 0xc79e58, 0x7c3b24, 0x9aa0a6, 0x2a2422,
].map(c => new THREE.Color(c));

export const PED_ADULT_OUTFIT_PALETTE = [
    0x2c3e55, 0x7c3832, 0x3f5b44, 0x50555d, 0x8b6e4e,
    0x33475b, 0x9b7e3c, 0x593e52, 0xc7bfb2, 0x2e2f33,
    0x284b63, 0x6b3e3e, 0x8f4f5c, 0x39686b, 0xa85b42,
    0x494066, 0xd4c8b4, 0x265c4b,
].map(c => new THREE.Color(c));

export const PED_CHILD_OUTFIT_PALETTE = [
    0xd64545, 0x2d7dd2, 0xe8a838, 0x38a169, 0xd96b98,
    0x7c5cbf, 0xe67e22, 0x28a3a3,
].map(c => new THREE.Color(c));

export const DOG_COAT_PALETTE = [
    0xc4955a, 0x8c5933, 0x4b3426, 0x242324, 0xd9ccb8,
    0xa66f3e, 0x7a7672, 0xe3d6c1, 0x5e422e,
].map(c => new THREE.Color(c));

// Part tags stored in vertex attribute `aPedPart`:
//   0 = skin (uses per-instance aSkinRgb)
//   1 = hair (uses per-instance aHairRgb)
//   2 = primary garment / jacket / dress / hoodie (multiplied by instanceColor)
//   3 = fixed detail (trousers, shoes, backpack, eyes, collar)
const PART_SKIN = 0;
const PART_HAIR = 1;
const PART_OUTFIT = 2;
const PART_FIXED = 3;

function partBox(w, h, d, tx, ty, tz, hexColor, part = PART_FIXED, rotX = 0, rotY = 0, rotZ = 0) {
    const g = new THREE.BoxGeometry(w, h, d);
    if (rotX) g.rotateX(rotX);
    if (rotY) g.rotateY(rotY);
    if (rotZ) g.rotateZ(rotZ);
    g.translate(tx, ty, tz);
    return [g, hexColor, part];
}

function partCyl(rt, rb, h, segs, tx, ty, tz, hexColor, part = PART_FIXED, sx = 1, sy = 1, sz = 1, rotZ = 0) {
    const g = new THREE.CylinderGeometry(rt, rb, h, segs);
    if (rotZ) g.rotateZ(rotZ);
    if (sx !== 1 || sy !== 1 || sz !== 1) g.scale(sx, sy, sz);
    g.translate(tx, ty, tz);
    return [g, hexColor, part];
}

function partSphere(r, ws, hs, tx, ty, tz, hexColor, part = PART_FIXED, sx = 1, sy = 1, sz = 1) {
    const g = new THREE.SphereGeometry(r, ws, hs);
    if (sx !== 1 || sy !== 1 || sz !== 1) g.scale(sx, sy, sz);
    g.translate(tx, ty, tz);
    return [g, hexColor, part];
}

function mergeTaggedParts(parts, attrName = 'aPedPart') {
    let totalVerts = 0;
    let totalIdx = 0;
    for (const [g] of parts) {
        totalVerts += g.attributes.position.count;
        totalIdx += g.index ? g.index.count : g.attributes.position.count;
    }
    const pos = new Float32Array(totalVerts * 3);
    const norm = new Float32Array(totalVerts * 3);
    const col = new Float32Array(totalVerts * 3);
    const tags = new Float32Array(totalVerts);
    const idx = totalVerts > 65535 ? new Uint32Array(totalIdx) : new Uint16Array(totalIdx);
    const tmpColor = new THREE.Color();
    let vOff = 0;
    let iOff = 0;
    for (const [g, hex, tag] of parts) {
        const count = g.attributes.position.count;
        pos.set(g.attributes.position.array, vOff * 3);
        norm.set(g.attributes.normal.array, vOff * 3);
        tmpColor.setHex(hex);
        for (let i = 0; i < count; i += 1) {
            const c = (vOff + i) * 3;
            col[c] = tmpColor.r;
            col[c + 1] = tmpColor.g;
            col[c + 2] = tmpColor.b;
            tags[vOff + i] = tag;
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
    merged.setAttribute(attrName, new THREE.BufferAttribute(tags, 1));
    merged.setIndex(new THREE.BufferAttribute(idx, 1));
    return merged;
}

export function createPedestrianStyleMaterial() {
    const mat = new THREE.MeshLambertMaterial({ vertexColors: true });
    mat.name = 'BakedPedStyle';
    mat.onBeforeCompile = (shader) => {
        shader.vertexShader = shader.vertexShader
            .replace(
                '#include <common>',
                `#include <common>
                attribute float aPedPart;
                attribute vec3 aSkinRgb;
                attribute vec3 aHairRgb;`,
            )
            .replace(
                '#include <color_vertex>',
                `#include <color_vertex>
                if (aPedPart < 0.5) {
                    vColor.rgb = aSkinRgb;
                } else if (aPedPart < 1.5) {
                    vColor.rgb = aHairRgb;
                } else if (aPedPart > 2.5) {
                    vColor.rgb = color;
                }`,
            );
    };
    mat.customProgramCacheKey = () => 'baked-ped-style-v2';
    return mat;
}

export function createDogCoatMaterial() {
    const mat = new THREE.MeshLambertMaterial({ vertexColors: true });
    mat.name = 'BakedDogCoat';
    mat.onBeforeCompile = (shader) => {
        shader.vertexShader = shader.vertexShader
            .replace('#include <common>', '#include <common>\nattribute float aDogPart;')
            .replace(
                '#include <color_vertex>',
                `#include <color_vertex>
                if (aDogPart > 0.5) {
                    vColor.rgb = color;
                }`,
            );
    };
    mat.customProgramCacheKey = () => 'baked-dog-coat-v1';
    return mat;
}

function buildManBodyGeo() {
    return mergeTaggedParts([
        // Pelvis / upper trousers
        partCyl(0.165, 0.155, 0.16, 10, 0, 0.85, 0, 0x353c48, PART_FIXED, 0.76, 1.0, 1.08),
        // Broad tapered jacket / torso
        partCyl(0.20, 0.158, 0.46, 10, 0, 1.15, 0, 0xffffff, PART_OUTFIT, 0.75, 1.0, 1.14),
        partSphere(0.20, 10, 6, 0, 1.36, 0, 0xf6f6f6, PART_OUTFIT, 0.70, 0.44, 1.20),
        // Neck & head + subtle eyes
        partCyl(0.052, 0.064, 0.10, 8, 0.005, 1.47, 0, 0xffffff, PART_SKIN),
        partSphere(0.112, 10, 8, 0.012, 1.595, 0, 0xffffff, PART_SKIN, 0.96, 1.10, 0.90),
        partSphere(0.014, 5, 4, 0.108, 1.612, -0.036, 0x1c1c20, PART_FIXED),
        partSphere(0.014, 5, 4, 0.108, 1.612, 0.036, 0x1c1c20, PART_FIXED),
        // Short sculpted hair crown
        partSphere(0.118, 10, 6, -0.012, 1.635, 0, 0xffffff, PART_HAIR, 1.00, 0.88, 0.96),
    ]);
}

function buildWomanSkirtBodyGeo() {
    return mergeTaggedParts([
        // Flared midi skirt / trench coat hem (tinted by outfit color)
        partCyl(0.145, 0.235, 0.50, 12, 0, 0.72, 0, 0xebebeb, PART_OUTFIT, 0.82, 1.0, 1.04),
        // Slimmer tapered bodice / coat upper
        partCyl(0.172, 0.138, 0.43, 10, 0, 1.15, 0, 0xffffff, PART_OUTFIT, 0.74, 1.0, 1.04),
        partSphere(0.172, 10, 6, 0, 1.35, 0, 0xf6f6f6, PART_OUTFIT, 0.68, 0.42, 1.08),
        // Neck & head + subtle eyes
        partCyl(0.044, 0.054, 0.11, 8, 0.005, 1.46, 0, 0xffffff, PART_SKIN),
        partSphere(0.106, 10, 8, 0.012, 1.585, 0, 0xffffff, PART_SKIN, 0.94, 1.08, 0.88),
        partSphere(0.013, 5, 4, 0.102, 1.602, -0.034, 0x1c1c20, PART_FIXED),
        partSphere(0.013, 5, 4, 0.102, 1.602, 0.034, 0x1c1c20, PART_FIXED),
        // Flowing shoulder-length hair (crown + back fall + side locks)
        partSphere(0.116, 10, 6, -0.010, 1.625, 0, 0xffffff, PART_HAIR, 1.02, 0.92, 1.02),
        partCyl(0.108, 0.128, 0.30, 10, -0.045, 1.46, 0, 0xffffff, PART_HAIR, 0.72, 1.0, 1.05),
        partCyl(0.042, 0.036, 0.24, 6, -0.005, 1.48, -0.095, 0xffffff, PART_HAIR),
        partCyl(0.042, 0.036, 0.24, 6, -0.005, 1.48, 0.095, 0xffffff, PART_HAIR),
    ]);
}

function buildWomanPonytailBodyGeo() {
    return mergeTaggedParts([
        // Slim hips / jeans
        partCyl(0.150, 0.145, 0.16, 10, 0, 0.85, 0, 0x3b4a62, PART_FIXED, 0.76, 1.0, 1.06),
        // Fitted jacket / sweater
        partCyl(0.174, 0.140, 0.44, 10, 0, 1.15, 0, 0xffffff, PART_OUTFIT, 0.74, 1.0, 1.05),
        partSphere(0.175, 10, 6, 0, 1.35, 0, 0xf6f6f6, PART_OUTFIT, 0.68, 0.42, 1.08),
        // Neck & head + subtle eyes
        partCyl(0.044, 0.054, 0.11, 8, 0.005, 1.46, 0, 0xffffff, PART_SKIN),
        partSphere(0.106, 10, 8, 0.012, 1.585, 0, 0xffffff, PART_SKIN, 0.94, 1.08, 0.88),
        partSphere(0.013, 5, 4, 0.102, 1.602, -0.034, 0x1c1c20, PART_FIXED),
        partSphere(0.013, 5, 4, 0.102, 1.602, 0.034, 0x1c1c20, PART_FIXED),
        // Hair crown + sculpted ponytail swooping down behind head
        partSphere(0.114, 10, 6, -0.010, 1.625, 0, 0xffffff, PART_HAIR, 1.00, 0.90, 0.98),
        partSphere(0.052, 8, 6, -0.115, 1.60, 0, 0xffffff, PART_HAIR),
        partCyl(0.042, 0.024, 0.24, 8, -0.155, 1.49, 0, 0xffffff, PART_HAIR, 1.0, 1.0, 1.0, -0.28),
    ]);
}

function buildChildBodyGeo() {
    return mergeTaggedParts([
        // Shorts / trousers hips
        partCyl(0.155, 0.148, 0.16, 10, 0, 0.85, 0, 0x3d4f6b, PART_FIXED, 0.80, 1.0, 1.02),
        // Bright hoodie / jacket
        partCyl(0.180, 0.158, 0.44, 10, 0, 1.14, 0, 0xffffff, PART_OUTFIT, 0.82, 1.0, 1.06),
        partSphere(0.182, 10, 6, 0, 1.34, 0, 0xf6f6f6, PART_OUTFIT, 0.78, 0.46, 1.10),
        // Small school backpack on the back (-X)
        partBox(0.15, 0.32, 0.26, -0.18, 1.16, 0, 0x323b4a, PART_FIXED),
        partBox(0.04, 0.14, 0.20, -0.26, 1.10, 0, 0xe6a135, PART_FIXED),
        // Slightly larger child head proportion + subtle eyes
        partCyl(0.048, 0.058, 0.09, 8, 0.005, 1.45, 0, 0xffffff, PART_SKIN),
        partSphere(0.132, 10, 8, 0.014, 1.59, 0, 0xffffff, PART_SKIN, 0.98, 1.06, 0.94),
        partSphere(0.016, 5, 4, 0.132, 1.606, -0.042, 0x1c1c20, PART_FIXED),
        partSphere(0.016, 5, 4, 0.132, 1.606, 0.042, 0x1c1c20, PART_FIXED),
        partSphere(0.138, 10, 6, -0.010, 1.635, 0, 0xffffff, PART_HAIR, 1.02, 0.92, 0.98),
    ]);
}

// Bent seated legs + shoes + relaxed resting arms for bench-sitting pedestrians
// (origin at ground y=0, hip at y=0.48, shoulders at y=1.00). Embedding the arms
// directly in the seated geometry guarantees every bench sitter always has arms
// regardless of walking-pedestrian pool capacity and costs 0 extra draw calls.
function buildSeatedLegsGeo() {
    return mergeTaggedParts([
        // Thighs extending forward (+X)
        partCyl(0.072, 0.062, 0.40, 8, 0.18, 0.50, -0.105, 0x2f3644, PART_FIXED, 1, 1, 1, Math.PI * 0.5),
        partCyl(0.072, 0.062, 0.40, 8, 0.18, 0.50, 0.105, 0x2f3644, PART_FIXED, 1, 1, 1, Math.PI * 0.5),
        // Shins dropping vertically to ground
        partCyl(0.058, 0.048, 0.44, 8, 0.36, 0.28, -0.105, 0x2f3644, PART_FIXED),
        partCyl(0.058, 0.048, 0.44, 8, 0.36, 0.28, 0.105, 0x2f3644, PART_FIXED),
        // Shoes resting flat on ground
        partBox(0.22, 0.08, 0.10, 0.41, 0.04, -0.105, 0x222428, PART_FIXED),
        partBox(0.22, 0.08, 0.10, 0.41, 0.04, 0.105, 0x222428, PART_FIXED),
        // Shoulders & upper arms descending naturally along torso sides (outfit sleeves)
        partSphere(0.055, 8, 6, 0.01, 0.99, -0.215, 0xf2f2f2, PART_OUTFIT),
        partSphere(0.055, 8, 6, 0.01, 0.99, 0.215, 0xf2f2f2, PART_OUTFIT),
        partCyl(0.048, 0.042, 0.29, 8, 0.04, 0.85, -0.22, 0xf2f2f2, PART_OUTFIT, 1, 1, 1, -0.16),
        partCyl(0.048, 0.042, 0.29, 8, 0.04, 0.85, 0.22, 0xf2f2f2, PART_OUTFIT, 1, 1, 1, -0.16),
        // Forearms & hands resting forward on lap/thighs
        partCyl(0.040, 0.032, 0.27, 8, 0.17, 0.66, -0.17, 0xffffff, PART_SKIN, 1, 1, 1, -1.18),
        partCyl(0.040, 0.032, 0.27, 8, 0.17, 0.66, 0.17, 0xffffff, PART_SKIN, 1, 1, 1, -1.18),
        partSphere(0.038, 6, 5, 0.28, 0.60, -0.13, 0xffffff, PART_SKIN),
        partSphere(0.038, 6, 5, 0.28, 0.60, 0.13, 0xffffff, PART_SKIN),
    ]);
}

// Sculpted city bicycle + leaning cyclist facing +X (grounded at y=0).
// Uses PART_OUTFIT for jersey + frame accents, PART_HAIR for helmet, PART_SKIN for face/hands.
function buildCyclistGeometry() {
    const bikeParts = [
        // Diamond frame tubes (tinted lightly via PART_FIXED dark charcoal + seat + handlebars)
        partCyl(0.022, 0.022, 0.62, 6, 0.02, 0.72, 0, 0x2a313a, PART_FIXED, 1, 1, 1, Math.PI * 0.46),
        partCyl(0.022, 0.022, 0.66, 6, 0.14, 0.54, 0, 0x2a313a, PART_FIXED, 1, 1, 1, -0.68),
        partCyl(0.022, 0.022, 0.58, 6, -0.16, 0.58, 0, 0x2a313a, PART_FIXED, 1, 1, 1, 0.22),
        partCyl(0.020, 0.020, 0.54, 6, 0.45, 0.62, 0, 0x2a313a, PART_FIXED, 1, 1, 1, 0.26),
        // Rear stays
        partCyl(0.016, 0.016, 0.48, 5, -0.38, 0.46, -0.05, 0x3b424c, PART_FIXED, 1, 1, 1, 0.72),
        partCyl(0.016, 0.016, 0.48, 5, -0.38, 0.46, 0.05, 0x3b424c, PART_FIXED, 1, 1, 1, 0.72),
        // Handlebars & saddle
        partBox(0.05, 0.04, 0.56, 0.38, 0.94, 0, 0x1c1f24, PART_FIXED),
        partBox(0.24, 0.06, 0.14, -0.22, 0.92, 0, 0x1e2024, PART_FIXED),
        // Cyclist seated & leaning forward
        partCyl(0.15, 0.14, 0.18, 8, -0.20, 1.00, 0, 0x2b323e, PART_FIXED, 0.85, 1, 1.05),
        partCyl(0.18, 0.14, 0.48, 8, -0.06, 1.26, 0, 0xffffff, PART_OUTFIT, 0.76, 1, 1.08, -0.44),
        // Arms reaching forward to handlebars
        partCyl(0.046, 0.038, 0.48, 6, 0.22, 1.15, -0.22, 0xf2f2f2, PART_OUTFIT, 1, 1, 1, -0.92),
        partCyl(0.046, 0.038, 0.48, 6, 0.22, 1.15, 0.22, 0xf2f2f2, PART_OUTFIT, 1, 1, 1, -0.92),
        // Pedalling legs (asymmetric crank pose)
        partCyl(0.062, 0.048, 0.44, 6, -0.04, 0.72, -0.13, 0x2c3442, PART_FIXED, 1, 1, 1, 0.35),
        partCyl(0.062, 0.048, 0.44, 6, -0.08, 0.62, 0.13, 0x2c3442, PART_FIXED, 1, 1, 1, -0.30),
        // Head + helmet
        partSphere(0.105, 8, 6, 0.09, 1.56, 0, 0xffffff, PART_SKIN),
        partSphere(0.120, 8, 6, 0.08, 1.61, 0, 0xffffff, PART_HAIR, 1.12, 0.78, 1.02),
    ];
    const bikeGeo = mergeTaggedParts(bikeParts);

    // Bicycle wheel (torus tire + spokes) centered at origin in XY plane
    const tire = new THREE.TorusGeometry(0.34, 0.028, 6, 14);
    const hub = new THREE.CylinderGeometry(0.03, 0.03, 0.07, 6);
    hub.rotateX(Math.PI * 0.5);
    const spokeA = new THREE.BoxGeometry(0.64, 0.014, 0.014);
    const spokeB = new THREE.BoxGeometry(0.014, 0.64, 0.014);
    const wheelGeo = mergeTaggedParts([
        [tire, 0x1d2024, PART_FIXED],
        [hub, 0x9aa2ac, PART_FIXED],
        [spokeA, 0x8a929c, PART_FIXED],
        [spokeB, 0x8a929c, PART_FIXED],
    ]);

    return { bikeGeo, wheelGeo };
}

// Builds a sculpted dog facing +X with grounded paws at y=0 (body + head + ears + tail + collar).
// Legs are split into 2 animated trotting instanced pairs so every dog visibly trots!
function buildDogBreedBody({
    bodyLen,
    bodyR,
    bodyY,
    headR,
    snoutLen,
    earMode, // 'perky' | 'floppy' | 'tall'
    tailLen,
    collarHex,
}) {
    const headX = bodyLen * 0.50;
    const headY = bodyY + bodyR * 0.85 + headR * 0.45;
    const parts = [
        // Rounded barrel torso
        partSphere(bodyR, 10, 8, 0, bodyY, 0, 0xffffff, 0, bodyLen / (bodyR * 2), 0.92, 0.82),
        // Neck & head
        partCyl(headR * 0.72, bodyR * 0.76, headY - bodyY + 0.04, 8, headX * 0.78, (bodyY + headY) * 0.5, 0, 0xffffff, 0, 1, 1, 1, -0.45),
        partSphere(headR, 10, 8, headX, headY, 0, 0xffffff, 0, 1.05, 0.96, 0.92),
        // Snout + dark nose
        partSphere(headR * 0.52, 8, 6, headX + headR * 0.92 + snoutLen * 0.35, headY - headR * 0.14, 0, 0xf2f2f2, 0, 1.2 + snoutLen * 2.5, 0.76, 0.76),
        partSphere(headR * 0.24, 6, 5, headX + headR * 1.15 + snoutLen * 0.72, headY - headR * 0.06, 0, 0x1a1a1d, 1),
        // Eyes
        partSphere(headR * 0.15, 6, 4, headX + headR * 0.76, headY + headR * 0.22, -headR * 0.46, 0x18181b, 1),
        partSphere(headR * 0.15, 6, 4, headX + headR * 0.76, headY + headR * 0.22, headR * 0.46, 0x18181b, 1),
        // Bright collar around neck
        partCyl(headR * 0.84, headR * 0.84, 0.055, 10, headX * 0.82, bodyY + bodyR * 0.65, 0, collarHex, 1, 1, 1, 1, -0.45),
        // Raised wagging tail at rear (-X)
        partCyl(0.022, 0.036, tailLen, 6, -bodyLen * 0.48 - tailLen * 0.22, bodyY + bodyR * 0.55 + tailLen * 0.30, 0, 0xffffff, 0, 1, 1, 1, 0.65),
    ];

    if (earMode === 'floppy') {
        parts.push(
            partSphere(headR * 0.42, 6, 5, headX - headR * 0.08, headY - headR * 0.18, -headR * 0.86, 0xdedede, 0, 0.75, 1.55, 0.45),
            partSphere(headR * 0.42, 6, 5, headX - headR * 0.08, headY - headR * 0.18, headR * 0.86, 0xdedede, 0, 0.75, 1.55, 0.45),
        );
    } else if (earMode === 'tall') {
        parts.push(
            partCyl(0.014, headR * 0.32, headR * 1.15, 6, headX - headR * 0.12, headY + headR * 1.05, -headR * 0.52, 0xededed, 0),
            partCyl(0.014, headR * 0.32, headR * 1.15, 6, headX - headR * 0.12, headY + headR * 1.05, headR * 0.52, 0xededed, 0),
        );
    } else {
        // Perky medium-small ears
        parts.push(
            partCyl(0.012, headR * 0.30, headR * 0.82, 6, headX - headR * 0.05, headY + headR * 0.88, -headR * 0.52, 0xf0f0f0, 0),
            partCyl(0.012, headR * 0.30, headR * 0.82, 6, headX - headR * 0.05, headY + headR * 0.88, headR * 0.52, 0xf0f0f0, 0),
        );
    }
    return {
        geometry: mergeTaggedParts(parts, 'aDogPart'),
        collarLocal: { x: headX * 0.86, y: bodyY + bodyR * 0.72, z: 0 },
        hipY: bodyY - bodyR * 0.25,
        legLen: Math.max(0.14, bodyY - bodyR * 0.25),
        frontLegX: bodyLen * 0.28,
        rearLegX: -bodyLen * 0.28,
        legHalfZ: bodyR * 0.52,
    };
}

function buildDogLegPairGeo(frontX, rearX, halfZ, legLen, legR, swapSides) {
    // Diagonal gait pair: front-left + rear-right (or front-right + rear-left) swing together!
    const zFront = swapSides ? halfZ : -halfZ;
    const zRear = swapSides ? -halfZ : halfZ;
    return mergeTaggedParts([
        partCyl(legR, legR * 0.78, legLen, 6, frontX, -legLen * 0.5, zFront, 0xf5f5f5, 0),
        partCyl(legR, legR * 0.78, legLen, 6, rearX, -legLen * 0.5, zRear, 0xf5f5f5, 0),
    ], 'aDogPart');
}

export function createPedestrianAndDogAssets() {
    const manBodyGeo = buildManBodyGeo();
    const womanSkirtBodyGeo = buildWomanSkirtBodyGeo();
    const womanPonytailBodyGeo = buildWomanPonytailBodyGeo();
    const childBodyGeo = buildChildBodyGeo();

    // Shared hip-pivoted legs (y=0.84) & shoulder-pivoted arms (y=1.34)
    const legAGeo = mergeTaggedParts([
        partCyl(0.072, 0.052, 0.75, 8, 0, -0.39, -0.10, 0x2f3644, PART_FIXED),
        partBox(0.22, 0.08, 0.10, 0.042, -0.795, -0.10, 0x222428, PART_FIXED),
    ]);
    const legBGeo = mergeTaggedParts([
        partCyl(0.072, 0.052, 0.75, 8, 0, -0.39, 0.10, 0x2f3644, PART_FIXED),
        partBox(0.22, 0.08, 0.10, 0.042, -0.795, 0.10, 0x222428, PART_FIXED),
    ]);

    // Skirt legs: visible lower calves (skin) + flat shoes (so skirts look authentic!)
    const skirtLegAGeo = mergeTaggedParts([
        partCyl(0.052, 0.040, 0.52, 8, 0, -0.52, -0.092, 0xffffff, PART_SKIN),
        partBox(0.20, 0.07, 0.09, 0.038, -0.80, -0.092, 0x2a2220, PART_FIXED),
    ]);
    const skirtLegBGeo = mergeTaggedParts([
        partCyl(0.052, 0.040, 0.52, 8, 0, -0.52, 0.092, 0xffffff, PART_SKIN),
        partBox(0.20, 0.07, 0.09, 0.038, -0.80, 0.092, 0x2a2220, PART_FIXED),
    ]);

    // Shoulder-pivoted sleeves (tinted by outfit!) + skin hands
    const armAGeo = mergeTaggedParts([
        partCyl(0.050, 0.040, 0.43, 8, 0, -0.215, -0.222, 0xf2f2f2, PART_OUTFIT),
        partSphere(0.040, 6, 5, 0.008, -0.445, -0.222, 0xffffff, PART_SKIN),
    ]);
    const armBGeo = mergeTaggedParts([
        partCyl(0.050, 0.040, 0.43, 8, 0, -0.215, 0.222, 0xf2f2f2, PART_OUTFIT),
        partSphere(0.040, 6, 5, 0.008, -0.445, 0.222, 0xffffff, PART_SKIN),
    ]);

    // 3 distinct dog breeds
    const breedSpecs = [
        {
            id: 'small',
            bodyLen: 0.58, bodyR: 0.125, bodyY: 0.27, headR: 0.115, snoutLen: 0.08,
            earMode: 'perky', tailLen: 0.20, collarHex: 0xd93838, legR: 0.032,
        },
        {
            id: 'medium',
            bodyLen: 0.82, bodyR: 0.175, bodyY: 0.44, headR: 0.145, snoutLen: 0.12,
            earMode: 'floppy', tailLen: 0.34, collarHex: 0x2a6fd6, legR: 0.044,
        },
        {
            id: 'tall',
            bodyLen: 0.94, bodyR: 0.185, bodyY: 0.56, headR: 0.150, snoutLen: 0.15,
            earMode: 'tall', tailLen: 0.38, collarHex: 0xe07a24, legR: 0.046,
        },
    ];
    const dogBreeds = breedSpecs.map((spec) => {
        const built = buildDogBreedBody(spec);
        const legsAGeo = buildDogLegPairGeo(built.frontLegX, built.rearLegX, built.legHalfZ, built.legLen, spec.legR, false);
        const legsBGeo = buildDogLegPairGeo(built.frontLegX, built.rearLegX, built.legHalfZ, built.legLen, spec.legR, true);
        return {
            id: spec.id,
            bodyGeo: built.geometry,
            legsAGeo,
            legsBGeo,
            collarLocal: built.collarLocal,
            hipY: built.hipY,
        };
    });

    const seatedLegsGeo = buildSeatedLegsGeo();
    const { bikeGeo, wheelGeo: bikeWheelGeo } = buildCyclistGeometry();

    // Unit cylinder along +Y from -0.5 to +0.5 for dynamic stretched dog leashes
    const leashGeo = new THREE.CylinderGeometry(0.011, 0.011, 1.0, 5);

    const allDisposable = [
        manBodyGeo, womanSkirtBodyGeo, womanPonytailBodyGeo, childBodyGeo,
        legAGeo, legBGeo, skirtLegAGeo, skirtLegBGeo, armAGeo, armBGeo,
        seatedLegsGeo, bikeGeo, bikeWheelGeo, leashGeo,
        ...dogBreeds.flatMap(b => [b.bodyGeo, b.legsAGeo, b.legsBGeo]),
    ];

    return {
        archetypes: [
            { id: 'man', bodyGeo: manBodyGeo, skirtLegs: false, isChild: false },
            { id: 'womanSkirt', bodyGeo: womanSkirtBodyGeo, skirtLegs: true, isChild: false },
            { id: 'womanPonytail', bodyGeo: womanPonytailBodyGeo, skirtLegs: false, isChild: false },
            { id: 'child', bodyGeo: childBodyGeo, skirtLegs: false, isChild: true },
        ],
        legAGeo,
        legBGeo,
        skirtLegAGeo,
        skirtLegBGeo,
        armAGeo,
        armBGeo,
        seatedLegsGeo,
        bikeGeo,
        bikeWheelGeo,
        dogBreeds,
        leashGeo,
        dispose() {
            for (const g of allDisposable) g.dispose();
        },
    };
}
