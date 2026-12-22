// GPU-instanced moving city life layer (articulated trams, 2-LOD road traffic
// fleet, and sculpted walking pedestrians) running on top of pre-baked S3T1
// city tiles. Uses shared GPU instancing and zero per-frame allocations.

import * as THREE from 'three';
import { station3dAssetUrl } from '../core/asset-url.js';
import { geoToLocal } from '../core/math.js';
import { sampleLocalPolyline } from '../core/baked-traffic-network.js';
import { TMK_2400_FLEET_GEOMETRY } from '../models/vehicles/tmk-2400-fleet-geometry.js';

const MAX_TRAMS = 28;
const TRAM_ACTIVE_RADIUS_M = 460;
const TRAM_MIN_HEADWAY_M = 44;

const MAX_CARS = 110;
const CAR_ACTIVE_RADIUS_M = 340;
const CAR_DETAIL_RADIUS_M = 145;

const MAX_PEDS = 180;
const PED_ACTIVE_RADIUS_M = 165;

const FALLBACK_TRAM_BLUE_LINEAR = [0.0018, 0.0595, 0.2747];

const ROAD_FLEET_SPECS = [
    { id: 'sedan', lengthM: 4.65, widthM: 1.84, weight: 0.38, isBus: false },
    { id: 'hatchback', lengthM: 4.10, widthM: 1.78, weight: 0.30, isBus: false },
    { id: 'suv', lengthM: 4.70, widthM: 1.94, weight: 0.22, isBus: false },
    { id: 'citybus', lengthM: 12.0, widthM: 2.55, weight: 0.10, isBus: true },
];

const CAR_PALETTE = [
    0xd8dce0, 0x3b4048, 0xf2f4f6, 0x264166, 0x8f2c2c,
    0x6e7782, 0x2e4a3e, 0xb8b2a6, 0x34495e, 0x4e5b6e,
    0x22262b, 0xc4cad0,
].map(c => new THREE.Color(c));

const BUS_PALETTE = [
    0x0a4994, 0x1055a6, 0x0d4f9c, 0xe8edf2,
].map(c => new THREE.Color(c));

const PED_PALETTE = [
    0x2c3e55, 0x7c3832, 0x3f5b44, 0x50555d, 0x8b6e4e,
    0x33475b, 0x9b7e3c, 0x593e52, 0xc7bfb2, 0x2e2f33,
    0x284b63, 0x6b3e3e,
].map(c => new THREE.Color(c));

function createColoredBox(w, h, d, tx, ty, tz, hexColor) {
    const g = new THREE.BoxGeometry(w, h, d);
    g.translate(tx, ty, tz);
    return [g, hexColor];
}

function createColoredCyl(rt, rb, h, segs, tx, ty, tz, hexColor, rotX = 0, sx = 1, sy = 1, sz = 1) {
    const g = new THREE.CylinderGeometry(rt, rb, h, segs);
    if (rotX) g.rotateX(rotX);
    if (sx !== 1 || sy !== 1 || sz !== 1) g.scale(sx, sy, sz);
    g.translate(tx, ty, tz);
    return [g, hexColor];
}

function createColoredSphere(r, ws, hs, tx, ty, tz, hexColor, sx = 1, sy = 1, sz = 1) {
    const g = new THREE.SphereGeometry(r, ws, hs);
    if (sx !== 1 || sy !== 1 || sz !== 1) g.scale(sx, sy, sz);
    g.translate(tx, ty, tz);
    return [g, hexColor];
}

function mergeColoredParts(parts) {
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

function mergeLinearColoredParts(parts) {
    let totalVerts = 0;
    let totalIdx = 0;
    for (const [g] of parts) {
        totalVerts += g.attributes.position.count;
        totalIdx += g.index ? g.index.count : g.attributes.position.count;
    }
    const pos = new Float32Array(totalVerts * 3);
    const norm = new Float32Array(totalVerts * 3);
    const col = new Float32Array(totalVerts * 3);
    const idx = totalVerts > 65535 ? new Uint32Array(totalIdx) : new Uint16Array(totalIdx);
    let vOff = 0;
    let iOff = 0;
    for (const [g, rgb] of parts) {
        const count = g.attributes.position.count;
        pos.set(g.attributes.position.array, vOff * 3);
        norm.set(g.attributes.normal.array, vOff * 3);
        for (let i = 0; i < count; i += 1) {
            const c = (vOff + i) * 3;
            col[c] = rgb[0];
            col[c + 1] = rgb[1];
            col[c + 2] = rgb[2];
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

function fromBase64(text) {
    const raw = atob(text);
    const out = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i += 1) out[i] = raw.charCodeAt(i);
    return out;
}

function matchPaletteRgb(rgb, tr, tg, tb) {
    return Math.abs(rgb[0] - tr) < 0.005 && Math.abs(rgb[1] - tg) < 0.005 && Math.abs(rgb[2] - tb) < 0.005;
}

function decodeArticulatedTramModels(body) {
    if (!body || typeof body !== 'object' || !body.models || typeof body.models !== 'object') return [];
    const scale = body.units === 'mm' ? 0.001 : 1;
    const out = [];
    for (const [id, model] of Object.entries(body.models)) {
        if (!Array.isArray(model?.sections) || !model.sections.length || !Array.isArray(model.palette)) continue;
        const palette = model.palette;
        const emitByTone = new Float32Array(palette.length);
        for (let i = 0; i < palette.length; i += 1) {
            const c = palette[i];
            if (!Array.isArray(c) || c.length < 3) continue;
            if (matchPaletteRgb(c, 0.025, 0.035, 0.045)) emitByTone[i] = 1.0; // Glass window
            else if (matchPaletteRgb(c, 0.9, 0.9, 0.86)) emitByTone[i] = 2.0; // Headlight
            else if (matchPaletteRgb(c, 0.46, 0.03, 0.03)) emitByTone[i] = 3.0; // Taillight
        }
        const sections = [];
        let valid = true;
        for (const section of model.sections) {
            if (!section?.positions || !section?.tones || !(Number(section.lengthM) > 0)) {
                valid = false;
                break;
            }
            const posBytes = fromBase64(section.positions);
            const raw = new Int16Array(posBytes.buffer, posBytes.byteOffset, posBytes.byteLength / 2);
            const positions = new Float32Array(raw.length);
            for (let i = 0; i < raw.length; i += 1) positions[i] = raw[i] * scale;
            const tones = fromBase64(section.tones);
            if (tones.length * 9 !== positions.length) {
                valid = false;
                break;
            }
            const vertCount = positions.length / 3;
            const colors = new Float32Array(positions.length);
            const emit = new Float32Array(vertCount);
            for (let tri = 0; tri < tones.length; tri += 1) {
                const tone = tones[tri];
                const rgb = palette[tone] || [0.5, 0.5, 0.5];
                const em = emitByTone[tone] || 0;
                const vBase = tri * 3;
                emit[vBase] = em;
                emit[vBase + 1] = em;
                emit[vBase + 2] = em;
                const cBase = tri * 9;
                for (let k = 0; k < 3; k += 1) {
                    colors[cBase + k * 3] = rgb[0];
                    colors[cBase + k * 3 + 1] = rgb[1];
                    colors[cBase + k * 3 + 2] = rgb[2];
                }
            }
            const geometry = new THREE.BufferGeometry();
            geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
            geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3));
            geometry.setAttribute('aTramEmit', new THREE.BufferAttribute(emit, 1));
            geometry.computeVertexNormals();
            sections.push({ lengthM: Number(section.lengthM), geometry });
        }
        if (!valid || !sections.length) {
            for (const s of sections) s.geometry.dispose();
            continue;
        }
        const couplingGapM = sections.length === 2 && sections[0].lengthM >= 12.5 ? 1.0 : 0;
        const totalLength = sections.reduce((sum, s) => sum + s.lengthM, 0) + couplingGapM * Math.max(0, sections.length - 1);
        out.push({ id, sections, couplingGapM, totalLength });
    }
    return out;
}

function buildRoadFleetGeometries(doc, spec) {
    if (!doc || !Array.isArray(doc.groups) || !(doc.length > 0) || !doc.materials) return null;
    let bodyHalfWidth = 0;
    let bottom = Infinity;
    for (const grp of doc.groups) {
        const p = grp.positions;
        if (!Array.isArray(p) || !p.length || !Array.isArray(grp.indices)) return null;
        const shell = /^(Paint_|White$|RoofGrey$)/.test(grp.material);
        for (let i = 0; i < p.length; i += 3) {
            if (shell) bodyHalfWidth = Math.max(bodyHalfWidth, Math.abs(p[i]));
            if (p[i + 2] < bottom) bottom = p[i + 2];
        }
    }
    if (!(bodyHalfWidth > 0) || !Number.isFinite(bottom)) return null;
    const widthScale = spec.widthM / (bodyHalfWidth * 2);
    const lengthScale = spec.lengthM / doc.length;

    const bodyParts = [];
    const detailParts = [];
    const lightParts = [];

    for (const grp of doc.groups) {
        const srcPos = grp.positions;
        const positions = new Float32Array(srcPos.length);
        // Proper rotation (det = +1, preserves outward winding):
        // Blender +Y nose / +Z up / +X right -> BakedLife +X nose / +Y up / +Z right.
        for (let i = 0; i < srcPos.length; i += 3) {
            positions[i] = srcPos[i + 1] * lengthScale;
            positions[i + 1] = (srcPos[i + 2] - bottom) * lengthScale;
            positions[i + 2] = srcPos[i] * widthScale;
        }
        const g = new THREE.BufferGeometry();
        g.setAttribute('position', new THREE.BufferAttribute(positions, 3));
        g.setIndex(grp.indices);
        g.computeVertexNormals();

        const name = grp.material;
        const rgb = doc.materials[name]?.color || [0.5, 0.5, 0.5];
        if (name.startsWith('Paint_')) {
            bodyParts.push([g, [1, 1, 1]]);
        } else if (name === 'Lamp') {
            lightParts.push([g, [1.0, 0.96, 0.84]]);
        } else if (name === 'TailLamp') {
            lightParts.push([g, [0.95, 0.12, 0.10]]);
        } else if (name === 'Glass') {
            detailParts.push([g, [0.055, 0.085, 0.125]]);
        } else {
            detailParts.push([g, rgb]);
        }
    }
    if (!bodyParts.length || !detailParts.length) {
        for (const [g] of [...bodyParts, ...detailParts, ...lightParts]) g.dispose();
        return null;
    }
    const bodyGeo = mergeLinearColoredParts(bodyParts);
    const detailsGeo = mergeLinearColoredParts(detailParts);
    const lightsGeo = lightParts.length ? mergeLinearColoredParts(lightParts) : null;
    return {
        bodyGeo,
        detailsGeo,
        lightsGeo,
        dispose() {
            bodyGeo.dispose();
            detailsGeo.dispose();
            lightsGeo?.dispose();
        },
    };
}

function buildFallbackTramGeometries() {
    const src = TMK_2400_FLEET_GEOMETRY;
    const opaqueParts = [];
    const glassParts = [];
    const lightParts = [];

    for (const grp of src.groups) {
        const g = new THREE.BufferGeometry();
        g.setAttribute('position', new THREE.Float32BufferAttribute(grp.positions, 3));
        g.setIndex(grp.indices);
        g.computeVertexNormals();
        const rgb = grp.material.startsWith('Paint_')
            ? FALLBACK_TRAM_BLUE_LINEAR
            : (src.materials[grp.material]?.color || [0.5, 0.5, 0.5]);
        if (grp.material === 'Glass') {
            glassParts.push([g, [0.10, 0.16, 0.22]]);
        } else if (grp.material === 'Lamp') {
            lightParts.push([g, [1.0, 0.96, 0.84]]);
        } else if (grp.material === 'TailLamp') {
            lightParts.push([g, [0.95, 0.12, 0.10]]);
        } else {
            opaqueParts.push([g, rgb]);
        }
    }

    // Seal the 4 sliding-door openings on the right boarding side (+X in source frame)
    // with closed double-door panels + inset glass windows.
    const doorBottom = Number(src.doorBottom) || 0.45;
    const doorTop = Number(src.doorTop) || 3.16;
    const doorH = doorTop - doorBottom;
    const doorMidY = doorBottom + doorH * 0.5;
    const doorX = (Number(src.width) || 2.4) * 0.5 - 0.03;
    const frameRgb = [0.05, 0.06, 0.07];
    const glassRgb = [0.10, 0.16, 0.22];
    for (const dz of src.doorCenters || []) {
        const leaf = new THREE.BoxGeometry(0.06, doorH, 1.36);
        leaf.translate(doorX, doorMidY, dz);
        opaqueParts.push([leaf, frameRgb]);
        const win = new THREE.BoxGeometry(0.08, doorH * 0.56, 1.14);
        win.translate(doorX + 0.01, doorBottom + doorH * 0.64, dz);
        glassParts.push([win, glassRgb]);
    }

    const tramBodyGeo = mergeLinearColoredParts(opaqueParts);
    const tramGlassGeo = mergeLinearColoredParts(glassParts);
    const tramLightsGeo = mergeLinearColoredParts(lightParts);

    // Source geometry faces -Z (headlights at z=-10.43, right doors at x=+1.20).
    // Rotate -90 deg around Y so front faces +X and right boarding doors face +Z.
    tramBodyGeo.rotateY(-Math.PI / 2);
    tramGlassGeo.rotateY(-Math.PI / 2);
    tramLightsGeo.rotateY(-Math.PI / 2);

    return { tramBodyGeo, tramGlassGeo, tramLightsGeo };
}

function createVehicleAndPedGeometries(includeFallbackTram) {
    const fallbackTram = includeFallbackTram ? buildFallbackTramGeometries() : null;

    // Lightweight far-LOD city car body facing +X (drawn beyond CAR_DETAIL_RADIUS_M
    // or while the detailed Blender road fleet streams in asynchronously).
    const carBodyGeo = mergeColoredParts([
        createColoredBox(4.25, 0.64, 1.82, 0, 0.62, 0, 0xffffff),
        createColoredBox(2.25, 0.56, 1.56, -0.22, 1.18, 0, 0xf2f4f6),
        createColoredBox(2.32, 0.44, 1.60, -0.22, 1.16, 0, 0x26323e),
        createColoredBox(4.32, 0.22, 1.76, 0, 0.28, 0, 0x282c30),
        createColoredCyl(0.32, 0.32, 0.22, 8, 1.28, 0.32, -0.88, 0x1d2024, Math.PI / 2),
        createColoredCyl(0.32, 0.32, 0.22, 8, 1.28, 0.32, 0.88, 0x1d2024, Math.PI / 2),
        createColoredCyl(0.32, 0.32, 0.22, 8, -1.28, 0.32, -0.88, 0x1d2024, Math.PI / 2),
        createColoredCyl(0.32, 0.32, 0.22, 8, -1.28, 0.32, 0.88, 0x1d2024, Math.PI / 2),
    ]);

    // Emissive far-LOD car headlights (front +X) & taillights (rear -X)
    const carLightsGeo = mergeColoredParts([
        createColoredBox(0.08, 0.16, 0.28, 2.14, 0.66, -0.60, 0xfff5d6),
        createColoredBox(0.08, 0.16, 0.28, 2.14, 0.66, 0.60, 0xfff5d6),
        createColoredBox(0.08, 0.15, 0.28, -2.14, 0.68, -0.62, 0xe82820),
        createColoredBox(0.08, 0.15, 0.28, -2.14, 0.68, 0.62, 0xe82820),
    ]);

    // Sculpted articulated walking pedestrian (facing +X, grounded at y=0).
    // pedBodyMat applies instanceColor only to the torso/jacket band (y in [0.90, 1.44])
    // so hips/trousers, skin neck/head, and hair keep natural colors without extra draws.
    const pedBodyGeo = mergeColoredParts([
        // Pelvis / upper trousers
        createColoredCyl(0.165, 0.155, 0.16, 10, 0, 0.85, 0, 0x353c48, 0, 0.76, 1.0, 1.08),
        // Tapered jacket / torso (white -> tinted by instanceColor)
        createColoredCyl(0.195, 0.155, 0.46, 10, 0, 1.15, 0, 0xffffff, 0, 0.74, 1.0, 1.12),
        // Rounded shoulders cap (tinted by instanceColor)
        createColoredSphere(0.195, 10, 6, 0, 1.36, 0, 0xf6f6f6, 0.70, 0.44, 1.18),
        // Neck
        createColoredCyl(0.052, 0.064, 0.10, 8, 0.005, 1.47, 0, 0xe2ba9a),
        // Smooth rounded head
        createColoredSphere(0.112, 10, 8, 0.012, 1.595, 0, 0xe8c3a5, 0.96, 1.10, 0.90),
        // Sculpted hair crown & back
        createColoredSphere(0.118, 10, 6, -0.012, 1.635, 0, 0x3b2c22, 1.00, 0.90, 0.96),
    ]);

    // Swinging leg A (pivoted at hip y=0.84): left leg + shoe
    const pedLimbAGeo = mergeColoredParts([
        createColoredCyl(0.074, 0.054, 0.75, 8, 0, -0.39, -0.102, 0x2f3644),
        createColoredBox(0.22, 0.08, 0.102, 0.042, -0.795, -0.102, 0x222428),
    ]);

    // Swinging leg B (pivoted at hip y=0.84): right leg + shoe
    const pedLimbBGeo = mergeColoredParts([
        createColoredCyl(0.074, 0.054, 0.75, 8, 0, -0.39, 0.102, 0x2f3644),
        createColoredBox(0.22, 0.08, 0.102, 0.042, -0.795, 0.102, 0x222428),
    ]);

    // Shoulder-pivoted arms (pivoted at y=1.34 so shoulders stay organically connected)
    const pedArmAGeo = mergeColoredParts([
        createColoredCyl(0.052, 0.042, 0.44, 8, 0, -0.22, -0.228, 0x4c5460),
        createColoredSphere(0.042, 6, 5, 0.008, -0.455, -0.228, 0xe4be9e),
    ]);

    const pedArmBGeo = mergeColoredParts([
        createColoredCyl(0.052, 0.042, 0.44, 8, 0, -0.22, 0.228, 0x4c5460),
        createColoredSphere(0.042, 6, 5, 0.008, -0.455, 0.228, 0xe4be9e),
    ]);

    return {
        tramBodyGeo: fallbackTram?.tramBodyGeo || null,
        tramGlassGeo: fallbackTram?.tramGlassGeo || null,
        tramLightsGeo: fallbackTram?.tramLightsGeo || null,
        carBodyGeo,
        carLightsGeo,
        pedBodyGeo,
        pedLimbAGeo,
        pedLimbBGeo,
        pedArmAGeo,
        pedArmBGeo,
        dispose() {
            fallbackTram?.tramBodyGeo.dispose();
            fallbackTram?.tramGlassGeo.dispose();
            fallbackTram?.tramLightsGeo.dispose();
            carBodyGeo.dispose();
            carLightsGeo.dispose();
            pedBodyGeo.dispose();
            pedLimbAGeo.dispose();
            pedLimbBGeo.dispose();
            pedArmAGeo.dispose();
            pedArmBGeo.dispose();
        },
    };
}

function projectNetworkPaths(rawList, anchorLon, anchorLat) {
    const out = [];
    for (const item of rawList || []) {
        const coords = item?.coords;
        if (!Array.isArray(coords) || coords.length < 2) continue;
        const pts = new Float32Array(coords.length * 2);
        const cum = new Float32Array(coords.length);
        let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
        let total = 0;
        for (let i = 0; i < coords.length; i += 1) {
            const p = geoToLocal(coords[i][0], coords[i][1], anchorLon, anchorLat);
            pts[i * 2] = p.x;
            pts[i * 2 + 1] = p.z;
            if (p.x < minX) minX = p.x;
            if (p.x > maxX) maxX = p.x;
            if (p.z < minZ) minZ = p.z;
            if (p.z > maxZ) maxZ = p.z;
            if (i > 0) {
                total += Math.hypot(p.x - pts[(i - 1) * 2], p.z - pts[(i - 1) * 2 + 1]);
            }
            cum[i] = total;
        }
        if (total >= 20) {
            out.push({ pts, cum, total, minX, maxX, minZ, maxZ });
        }
    }
    return out;
}

function mulberry32(seed) {
    let a = seed >>> 0;
    return () => {
        a |= 0;
        a = (a + 0x6d2b79f5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

function pathNearPoint(p, x, z, radius) {
    return x >= p.minX - radius && x <= p.maxX + radius && z >= p.minZ - radius && z <= p.maxZ + radius;
}

function pickWeightedTramModelIndex(count, r) {
    if (count <= 1) return 0;
    if (count === 2) return r < 0.65 ? 0 : 1;
    if (r < 0.42) return 0;
    if (r < 0.64) return 1;
    if (r < 0.78) return 2;
    const rem = count - 3;
    if (rem <= 0) return count - 1;
    return 3 + Math.min(rem - 1, Math.floor(((r - 0.78) / 0.22) * rem));
}

function pickRoadFleetSpecIndex(r) {
    let acc = 0;
    for (let i = 0; i < ROAD_FLEET_SPECS.length; i += 1) {
        acc += ROAD_FLEET_SPECS[i].weight;
        if (r <= acc) return i;
    }
    return 0;
}

export function createBakedCityLife({
    network,
    tramModels = null,
    anchorLon,
    anchorLat,
    root,
    facadeUniforms,
    sampleGroundY,
    signal = null,
}) {
    if (!network) return null;
    const tramPaths = projectNetworkPaths(network.trams, anchorLon, anchorLat);
    const roadPaths = projectNetworkPaths(network.roads, anchorLon, anchorLat);
    const walkPaths = projectNetworkPaths(network.walks, anchorLon, anchorLat);
    if (!tramPaths.length && !roadPaths.length && !walkPaths.length) return null;

    const decodedTrams = tramPaths.length ? decodeArticulatedTramModels(tramModels) : [];
    const useArticulatedTrams = decodedTrams.length > 0;
    const geos = createVehicleAndPedGeometries(!useArticulatedTrams);
    const rng = mulberry32(20261222);

    const opaqueMat = new THREE.MeshLambertMaterial({ vertexColors: true });
    opaqueMat.name = 'BakedLifeOpaque';

    // Pedestrian torso shader: apply instanceColor only to the jacket/shirt band (y in [0.90, 1.44])
    // so skin tones, hair, and hips remain natural without splitting into extra draw calls.
    const pedBodyMat = new THREE.MeshLambertMaterial({ vertexColors: true });
    pedBodyMat.name = 'BakedPedBody';
    pedBodyMat.onBeforeCompile = (shader) => {
        shader.vertexShader = shader.vertexShader.replace(
            '#include <color_vertex>',
            `#include <color_vertex>
            #ifdef USE_INSTANCING_COLOR
                if (position.y < 0.90 || position.y > 1.44) {
                    vColor.rgb = color;
                }
            #endif`,
        );
    };
    pedBodyMat.customProgramCacheKey = () => 'baked-ped-body-v1';

    // Shared material for articulated multi-section trams: glossy glass windows glow warm
    // golden at night, headlights glow warm white, taillights glow red, synced to uBakedNight.
    const tramArticMat = new THREE.MeshStandardMaterial({
        vertexColors: true,
        roughness: 0.40,
        metalness: 0.16,
        side: THREE.DoubleSide,
    });
    tramArticMat.name = 'BakedArticulatedTram';
    tramArticMat.onBeforeCompile = (shader) => {
        shader.uniforms.uBakedNight = facadeUniforms.uBakedNight;
        shader.vertexShader = shader.vertexShader
            .replace('#include <common>', '#include <common>\nattribute float aTramEmit;\nvarying float vTramEmit;')
            .replace('#include <begin_vertex>', '#include <begin_vertex>\nvTramEmit = aTramEmit;');
        shader.fragmentShader = shader.fragmentShader
            .replace('#include <common>', '#include <common>\nuniform float uBakedNight;\nvarying float vTramEmit;')
            .replace(
                '#include <roughnessmap_fragment>',
                `#include <roughnessmap_fragment>
                if (vTramEmit > 0.5 && vTramEmit < 1.5) {
                    roughnessFactor = 0.14;
                }`,
            )
            .replace(
                '#include <emissivemap_fragment>',
                `#include <emissivemap_fragment>
                if (vTramEmit > 0.5 && vTramEmit < 1.5) {
                    totalEmissiveRadiance += vec3(0.95, 0.78, 0.45) * (0.04 + 0.78 * uBakedNight);
                } else if (vTramEmit >= 1.5 && vTramEmit < 2.5) {
                    totalEmissiveRadiance += vec3(1.0, 0.95, 0.80) * (0.28 + 1.35 * uBakedNight);
                } else if (vTramEmit >= 2.5) {
                    totalEmissiveRadiance += vec3(0.95, 0.10, 0.08) * (0.25 + 1.20 * uBakedNight);
                }`,
            );
    };
    tramArticMat.customProgramCacheKey = () => 'baked-artic-tram-v1';

    const tramBodyMat = new THREE.MeshStandardMaterial({
        vertexColors: true,
        roughness: 0.42,
        metalness: 0.16,
        side: THREE.DoubleSide,
    });
    tramBodyMat.name = 'BakedTramBody';

    const tramGlassMat = new THREE.MeshStandardMaterial({
        color: 0x1c2f3f,
        roughness: 0.16,
        metalness: 0.36,
        side: THREE.DoubleSide,
    });
    tramGlassMat.name = 'BakedTramGlass';

    // Detailed road-fleet materials (shared across sedan, hatchback, suv, citybus).
    const fleetBodyMat = new THREE.MeshStandardMaterial({
        vertexColors: true,
        roughness: 0.28,
        metalness: 0.20,
    });
    fleetBodyMat.name = 'BakedRoadFleetBody';

    const fleetDetailsMat = new THREE.MeshStandardMaterial({
        vertexColors: true,
        roughness: 0.42,
        metalness: 0.18,
    });
    fleetDetailsMat.name = 'BakedRoadFleetDetails';

    // Emissive vehicle headlights / taillights synced to uBakedNight.
    const lightsMat = new THREE.MeshBasicMaterial({ vertexColors: true });
    lightsMat.name = 'BakedLifeLights';
    lightsMat.onBeforeCompile = (shader) => {
        shader.uniforms.uBakedNight = facadeUniforms.uBakedNight;
        shader.fragmentShader = shader.fragmentShader
            .replace('#include <common>', '#include <common>\nuniform float uBakedNight;')
            .replace('#include <dithering_fragment>', 'gl_FragColor.rgb *= (0.45 + 1.15 * uBakedNight);\n#include <dithering_fragment>');
    };
    lightsMat.customProgramCacheKey = () => 'baked-life-lights-v1';

    const group = new THREE.Group();
    group.name = 'BakedCityLife';
    root.add(group);

    // Articulated tram InstancedMeshes (1 mesh per model section, sharing 1 shader program)
    // OR single-body fallback if tramModels was not provided.
    const articTramPools = [];
    if (useArticulatedTrams) {
        for (const model of decodedTrams) {
            const sectionMeshes = model.sections.map((sec, sIdx) => {
                const m = new THREE.InstancedMesh(sec.geometry, tramArticMat, MAX_TRAMS);
                m.name = `BakedTram:${model.id}:s${sIdx}`;
                m.frustumCulled = false;
                m.castShadow = false;
                m.receiveShadow = true;
                m.count = 0;
                group.add(m);
                return m;
            });
            articTramPools.push({
                id: model.id,
                sections: model.sections,
                couplingGapM: model.couplingGapM,
                totalLength: model.totalLength,
                meshes: sectionMeshes,
                drawn: 0,
            });
        }
    }

    const tramMesh = (!useArticulatedTrams && tramPaths.length && geos.tramBodyGeo)
        ? new THREE.InstancedMesh(geos.tramBodyGeo, tramBodyMat, MAX_TRAMS)
        : null;
    const tramGlassMesh = (!useArticulatedTrams && tramPaths.length && geos.tramGlassGeo)
        ? new THREE.InstancedMesh(geos.tramGlassGeo, tramGlassMat, MAX_TRAMS)
        : null;
    const tramLightsMesh = (!useArticulatedTrams && tramPaths.length && geos.tramLightsGeo)
        ? new THREE.InstancedMesh(geos.tramLightsGeo, lightsMat, MAX_TRAMS)
        : null;

    const carMesh = roadPaths.length
        ? new THREE.InstancedMesh(geos.carBodyGeo, opaqueMat, MAX_CARS)
        : null;
    const carLightsMesh = roadPaths.length
        ? new THREE.InstancedMesh(geos.carLightsGeo, lightsMat, MAX_CARS)
        : null;
    const pedBodyMesh = walkPaths.length
        ? new THREE.InstancedMesh(geos.pedBodyGeo, pedBodyMat, MAX_PEDS)
        : null;
    const pedLimbAMesh = walkPaths.length
        ? new THREE.InstancedMesh(geos.pedLimbAGeo, opaqueMat, MAX_PEDS)
        : null;
    const pedLimbBMesh = walkPaths.length
        ? new THREE.InstancedMesh(geos.pedLimbBGeo, opaqueMat, MAX_PEDS)
        : null;
    const pedArmAMesh = walkPaths.length
        ? new THREE.InstancedMesh(geos.pedArmAGeo, opaqueMat, MAX_PEDS)
        : null;
    const pedArmBMesh = walkPaths.length
        ? new THREE.InstancedMesh(geos.pedArmBGeo, opaqueMat, MAX_PEDS)
        : null;

    const allMeshes = [
        tramMesh, tramGlassMesh, tramLightsMesh,
        carMesh, carLightsMesh,
        pedBodyMesh, pedLimbAMesh, pedLimbBMesh, pedArmAMesh, pedArmBMesh,
    ].filter(Boolean);
    for (const m of allMeshes) {
        m.frustumCulled = false;
        m.castShadow = false;
        m.receiveShadow = true;
        m.count = 0;
        group.add(m);
    }
    if (tramMesh) tramMesh.name = 'BakedTrams';
    if (tramGlassMesh) tramGlassMesh.name = 'BakedTramGlass';
    if (tramLightsMesh) tramLightsMesh.name = 'BakedTramLights';
    if (carMesh) carMesh.name = 'BakedCarsFar';
    if (carLightsMesh) carLightsMesh.name = 'BakedCarLightsFar';
    if (pedBodyMesh) pedBodyMesh.name = 'BakedPedBodies';
    if (pedLimbAMesh) pedLimbAMesh.name = 'BakedPedLegsA';
    if (pedLimbBMesh) pedLimbBMesh.name = 'BakedPedLegsB';
    if (pedArmAMesh) pedArmAMesh.name = 'BakedPedArmsA';
    if (pedArmBMesh) pedArmBMesh.name = 'BakedPedArmsB';

    // Asynchronously load detailed Blender road-fleet models for near-field LOD (<= 145 m).
    const roadFleetSlots = ROAD_FLEET_SPECS.map(spec => ({
        spec,
        ready: false,
        geos: null,
        bodyMesh: null,
        detailsMesh: null,
        lightsMesh: null,
        drawn: 0,
    }));
    let disposed = false;

    if (roadPaths.length) {
        for (const slot of roadFleetSlots) {
            const url = station3dAssetUrl(`models/vehicles/fleet/${slot.spec.id}.json`);
            fetch(url, { signal })
                .then(res => (res.ok ? res.json() : null))
                .then((doc) => {
                    if (disposed || signal?.aborted || !doc) return;
                    const built = buildRoadFleetGeometries(doc, slot.spec);
                    if (!built) return;
                    if (disposed || signal?.aborted) {
                        built.dispose();
                        return;
                    }
                    const bodyMesh = new THREE.InstancedMesh(built.bodyGeo, fleetBodyMat, MAX_CARS);
                    const detailsMesh = new THREE.InstancedMesh(built.detailsGeo, fleetDetailsMat, MAX_CARS);
                    const lightsMesh = built.lightsGeo
                        ? new THREE.InstancedMesh(built.lightsGeo, lightsMat, MAX_CARS)
                        : null;
                    bodyMesh.name = `BakedFleet:${slot.spec.id}:body`;
                    detailsMesh.name = `BakedFleet:${slot.spec.id}:details`;
                    if (lightsMesh) lightsMesh.name = `BakedFleet:${slot.spec.id}:lights`;
                    for (const m of [bodyMesh, detailsMesh, lightsMesh].filter(Boolean)) {
                        m.frustumCulled = false;
                        m.castShadow = false;
                        m.receiveShadow = true;
                        m.count = 0;
                        group.add(m);
                    }
                    slot.geos = built;
                    slot.bodyMesh = bodyMesh;
                    slot.detailsMesh = detailsMesh;
                    slot.lightsMesh = lightsMesh;
                    slot.ready = true;
                })
                .catch(() => {});
        }
    }

    // Initialize fixed agent pools
    const trams = [];
    if (tramPaths.length) {
        for (let i = 0; i < MAX_TRAMS; i += 1) {
            const pathIdx = i % tramPaths.length;
            const path = tramPaths[pathIdx];
            const modelIdx = useArticulatedTrams
                ? pickWeightedTramModelIndex(articTramPools.length, rng())
                : 0;
            const totalLength = useArticulatedTrams ? articTramPools[modelIdx].totalLength : 20.8;
            trams.push({
                pathIdx,
                modelIdx,
                totalLength,
                dist: rng() * path.total,
                dir: rng() < 0.5 ? 1 : -1,
                speed: 6.5 + rng() * 2.8,
                dwellLeft: 0,
                nextStopDist: 90 + rng() * 140,
            });
        }
    }

    const cars = [];
    if (roadPaths.length) {
        for (let i = 0; i < MAX_CARS; i += 1) {
            const pathIdx = Math.floor(rng() * roadPaths.length);
            const path = roadPaths[pathIdx];
            const specIdx = pickRoadFleetSpecIndex(rng());
            const spec = ROAD_FLEET_SPECS[specIdx];
            const palette = spec.isBus ? BUS_PALETTE : CAR_PALETTE;
            const baseSpeed = spec.isBus ? (6.8 + rng() * 2.5) : (8.5 + rng() * 4.5);
            cars.push({
                pathIdx,
                specIdx,
                lengthM: spec.lengthM,
                widthM: spec.widthM,
                isBus: spec.isBus,
                dist: rng() * path.total,
                speed: baseSpeed,
                curSpeed: baseSpeed,
                color: palette[Math.floor(rng() * palette.length)],
            });
        }
    }

    const peds = [];
    if (walkPaths.length) {
        for (let i = 0; i < MAX_PEDS; i += 1) {
            const pathIdx = Math.floor(rng() * walkPaths.length);
            const path = walkPaths[pathIdx];
            peds.push({
                pathIdx,
                dist: rng() * path.total,
                dir: rng() < 0.5 ? 1 : -1,
                speed: 1.15 + rng() * 0.45,
                phase: rng() * Math.PI * 2,
                scale: 0.90 + rng() * 0.16,
                lateralOff: (rng() - 0.5) * 1.1,
                color: PED_PALETTE[Math.floor(rng() * PED_PALETTE.length)],
            });
        }
    }

    // Reusable per-frame scratch objects (zero GC allocations)
    const sample = { x: 0, z: 0, tx: 1, tz: 0 };
    const bogieFront = { x: 0, z: 0, tx: 1, tz: 0 };
    const bogieRear = { x: 0, z: 0, tx: 1, tz: 0 };
    const mat4 = new THREE.Matrix4();
    const pos = new THREE.Vector3();
    const quat = new THREE.Quaternion();
    const limbQuat = new THREE.Quaternion();
    const scaleVec = new THREE.Vector3(1, 1, 1);
    const upAxis = new THREE.Vector3(0, 1, 0);
    const zAxis = new THREE.Vector3(0, 0, 1);
    const nearbyIndices = [];
    let lastTimeMs = performance.now();
    let drawnTramTotal = 0;
    let drawnCarTotal = 0;

    function pickNearbyPathAndDist(paths, playerX, playerZ, radius) {
        nearbyIndices.length = 0;
        for (let i = 0; i < paths.length; i += 1) {
            if (pathNearPoint(paths[i], playerX, playerZ, radius)) nearbyIndices.push(i);
        }
        if (!nearbyIndices.length) return null;
        const pathIdx = nearbyIndices[Math.floor(rng() * nearbyIndices.length)];
        const path = paths[pathIdx];
        const pts = path.pts;
        const cum = path.cum;
        const n = cum.length;
        let bestIdx = 0;
        let bestDistSq = Infinity;
        for (let k = 0; k < n; k += 1) {
            const dSq = (pts[k * 2] - playerX) ** 2 + (pts[k * 2 + 1] - playerZ) ** 2;
            if (dSq < bestDistSq) { bestDistSq = dSq; bestIdx = k; }
        }
        const spread = Math.min(path.total * 0.45, radius * 0.85);
        const dist = Math.max(0, Math.min(path.total, cum[bestIdx] + (rng() * 2 - 1) * spread));
        return { pathIdx, dist };
    }

    let initializedAroundPlayer = false;

    function update(playerX, playerZ) {
        const now = performance.now();
        const dt = Math.min(0.05, Math.max(0.001, (now - lastTimeMs) * 0.001));
        lastTimeMs = now;

        if (!initializedAroundPlayer) {
            initializedAroundPlayer = true;
            for (const t of trams) {
                const pick = pickNearbyPathAndDist(tramPaths, playerX, playerZ, TRAM_ACTIVE_RADIUS_M * 0.9);
                if (pick) { t.pathIdx = pick.pathIdx; t.dist = pick.dist; }
            }
            for (const c of cars) {
                const pick = pickNearbyPathAndDist(roadPaths, playerX, playerZ, CAR_ACTIVE_RADIUS_M * 0.9);
                if (pick) { c.pathIdx = pick.pathIdx; c.dist = pick.dist; }
            }
            for (const p of peds) {
                const pick = pickNearbyPathAndDist(walkPaths, playerX, playerZ, PED_ACTIVE_RADIUS_M * 0.9);
                if (pick) { p.pathIdx = pick.pathIdx; p.dist = pick.dist; }
            }
        }

        // 1. Articulated Multi-Section Trams (or single-body fallback)
        drawnTramTotal = 0;
        if (tramPaths.length && (useArticulatedTrams || tramMesh)) {
            if (useArticulatedTrams) {
                for (const pool of articTramPools) pool.drawn = 0;
            }
            let drawnFallback = 0;
            const rSq = TRAM_ACTIVE_RADIUS_M * TRAM_ACTIVE_RADIUS_M;
            for (let i = 0; i < trams.length; i += 1) {
                const t = trams[i];
                let path = tramPaths[t.pathIdx];
                if (!pathNearPoint(path, playerX, playerZ, TRAM_ACTIVE_RADIUS_M)) {
                    const pick = pickNearbyPathAndDist(tramPaths, playerX, playerZ, TRAM_ACTIVE_RADIUS_M * 0.85);
                    if (!pick) continue;
                    t.pathIdx = pick.pathIdx;
                    path = tramPaths[t.pathIdx];
                    t.dist = pick.dist;
                }
                let blocked = false;
                for (let j = 0; j < trams.length; j += 1) {
                    if (i === j || trams[j].pathIdx !== t.pathIdx) continue;
                    const gap = (trams[j].dist - t.dist) * t.dir;
                    const minGap = Math.max(TRAM_MIN_HEADWAY_M, trams[j].totalLength + 10);
                    if (gap > 0 && gap < minGap) { blocked = true; break; }
                }
                if (t.dwellLeft > 0) {
                    t.dwellLeft -= dt;
                } else if (!blocked) {
                    t.dist += t.dir * t.speed * dt;
                    if (t.dist > path.total) { t.dist = path.total; t.dir = -1; t.dwellLeft = 1.5; }
                    else if (t.dist < 0) { t.dist = 0; t.dir = 1; t.dwellLeft = 1.5; }
                    t.nextStopDist -= t.speed * dt;
                    if (t.nextStopDist <= 0) {
                        t.dwellLeft = 2.8;
                        t.nextStopDist = 140 + rng() * 140;
                    }
                }
                if (!sampleLocalPolyline(path, t.dist, sample)) continue;
                const dSq = (sample.x - playerX) ** 2 + (sample.z - playerZ) ** 2;
                if (dSq > rSq) {
                    const pick = pickNearbyPathAndDist(tramPaths, playerX, playerZ, TRAM_ACTIVE_RADIUS_M * 0.85);
                    if (pick) { t.pathIdx = pick.pathIdx; t.dist = pick.dist; }
                    continue;
                }

                if (useArticulatedTrams) {
                    const pool = articTramPools[t.modelIdx];
                    const idx = pool.drawn;
                    let cursor = t.dist;
                    let ok = true;
                    // Check head ground first to avoid partial placement outside loaded tiles.
                    const headGy = sampleGroundY(sample.x, sample.z);
                    if (!Number.isFinite(headGy)) continue;
                    scaleVec.set(1, 1, 1);
                    for (let sIdx = 0; sIdx < pool.sections.length; sIdx += 1) {
                        const secLen = pool.sections[sIdx].lengthM;
                        const secCenter = Math.max(0, Math.min(path.total, cursor - t.dir * (secLen * 0.5)));
                        const halfBogie = secLen * 0.34;
                        const dFront = Math.max(0, Math.min(path.total, secCenter + t.dir * halfBogie));
                        const dRear = Math.max(0, Math.min(path.total, secCenter - t.dir * halfBogie));
                        if (!sampleLocalPolyline(path, dFront, bogieFront) || !sampleLocalPolyline(path, dRear, bogieRear)) {
                            ok = false;
                            break;
                        }
                        let cx = (bogieFront.x + bogieRear.x) * 0.5;
                        let cz = (bogieFront.z + bogieRear.z) * 0.5;
                        let fx = bogieFront.x - bogieRear.x;
                        let fz = bogieFront.z - bogieRear.z;
                        const chord = Math.hypot(fx, fz);
                        if (chord < 0.05) {
                            sampleLocalPolyline(path, secCenter, sample);
                            cx = sample.x;
                            cz = sample.z;
                            fx = sample.tx * t.dir;
                            fz = sample.tz * t.dir;
                        }
                        const gy = sampleGroundY(cx, cz);
                        const y = Number.isFinite(gy) ? gy + 0.17 : headGy + 0.17;
                        const yaw = Math.atan2(-fz, fx);
                        pos.set(cx, y, cz);
                        quat.setFromAxisAngle(upAxis, yaw);
                        mat4.compose(pos, quat, scaleVec);
                        pool.meshes[sIdx].setMatrixAt(idx, mat4);
                        cursor -= t.dir * (secLen + pool.couplingGapM);
                    }
                    if (ok) {
                        pool.drawn += 1;
                        drawnTramTotal += 1;
                    }
                } else {
                    const gy = sampleGroundY(sample.x, sample.z);
                    if (!Number.isFinite(gy)) continue;
                    const fx = sample.tx * t.dir;
                    const fz = sample.tz * t.dir;
                    const yaw = Math.atan2(-fz, fx);
                    pos.set(sample.x, gy + 0.19, sample.z);
                    quat.setFromAxisAngle(upAxis, yaw);
                    scaleVec.set(1, 1, 1);
                    mat4.compose(pos, quat, scaleVec);
                    tramMesh.setMatrixAt(drawnFallback, mat4);
                    tramGlassMesh.setMatrixAt(drawnFallback, mat4);
                    tramLightsMesh.setMatrixAt(drawnFallback, mat4);
                    drawnFallback += 1;
                    drawnTramTotal += 1;
                }
            }
            if (useArticulatedTrams) {
                for (const pool of articTramPools) {
                    for (const m of pool.meshes) {
                        m.count = pool.drawn;
                        if (pool.drawn > 0) m.instanceMatrix.needsUpdate = true;
                    }
                }
            } else if (tramMesh) {
                tramMesh.count = drawnFallback;
                tramGlassMesh.count = drawnFallback;
                tramLightsMesh.count = drawnFallback;
                if (drawnFallback > 0) {
                    tramMesh.instanceMatrix.needsUpdate = true;
                    tramGlassMesh.instanceMatrix.needsUpdate = true;
                    tramLightsMesh.instanceMatrix.needsUpdate = true;
                }
            }
        }

        // 2. 2-LOD Road Traffic Fleet (detailed Blender models <= 145 m, far instanced LOD beyond)
        drawnCarTotal = 0;
        if (carMesh && roadPaths.length) {
            let drawnFar = 0;
            for (const slot of roadFleetSlots) slot.drawn = 0;
            const rSq = CAR_ACTIVE_RADIUS_M * CAR_ACTIVE_RADIUS_M;
            const detailRSq = CAR_DETAIL_RADIUS_M * CAR_DETAIL_RADIUS_M;
            for (let i = 0; i < cars.length; i += 1) {
                const c = cars[i];
                let path = roadPaths[c.pathIdx];
                if (!pathNearPoint(path, playerX, playerZ, CAR_ACTIVE_RADIUS_M)) {
                    const pick = pickNearbyPathAndDist(roadPaths, playerX, playerZ, CAR_ACTIVE_RADIUS_M * 0.85);
                    if (!pick) continue;
                    c.pathIdx = pick.pathIdx;
                    path = roadPaths[c.pathIdx];
                    c.dist = pick.dist;
                }
                // Length-aware same-lane headway spacing
                let targetSpeed = c.speed;
                for (let j = 0; j < cars.length; j += 1) {
                    if (i === j || cars[j].pathIdx !== c.pathIdx) continue;
                    const gap = cars[j].dist - c.dist;
                    const minHeadway = 6.5 + (cars[j].lengthM + c.lengthM) * 0.55;
                    const stopDist = (cars[j].lengthM + c.lengthM) * 0.5 + 1.5;
                    if (gap > 0 && gap < minHeadway) {
                        const denom = Math.max(1.0, minHeadway - stopDist);
                        targetSpeed = Math.min(targetSpeed, cars[j].curSpeed * Math.max(0, (gap - stopDist) / denom));
                    }
                }
                c.curSpeed += (targetSpeed - c.curSpeed) * Math.min(1, dt * 4);
                c.dist += c.curSpeed * dt;
                if (c.dist > path.total) {
                    const pick = pickNearbyPathAndDist(roadPaths, playerX, playerZ, CAR_ACTIVE_RADIUS_M * 0.85);
                    if (pick) {
                        c.pathIdx = pick.pathIdx;
                        path = roadPaths[c.pathIdx];
                    }
                    c.dist = 0;
                }
                if (!sampleLocalPolyline(path, c.dist, sample)) continue;
                const dSq = (sample.x - playerX) ** 2 + (sample.z - playerZ) ** 2;
                if (dSq > rSq) {
                    const pick = pickNearbyPathAndDist(roadPaths, playerX, playerZ, CAR_ACTIVE_RADIUS_M * 0.85);
                    if (pick) { c.pathIdx = pick.pathIdx; c.dist = pick.dist; }
                    continue;
                }
                const gy = sampleGroundY(sample.x, sample.z);
                if (!Number.isFinite(gy)) continue;
                const yaw = Math.atan2(-sample.tz, sample.tx);
                pos.set(sample.x, gy + 0.14, sample.z);
                quat.setFromAxisAngle(upAxis, yaw);

                const slot = roadFleetSlots[c.specIdx];
                if (dSq <= detailRSq && slot.ready) {
                    scaleVec.set(1, 1, 1);
                    mat4.compose(pos, quat, scaleVec);
                    const idx = slot.drawn;
                    slot.bodyMesh.setMatrixAt(idx, mat4);
                    slot.bodyMesh.setColorAt(idx, c.color);
                    slot.detailsMesh.setMatrixAt(idx, mat4);
                    if (slot.lightsMesh) slot.lightsMesh.setMatrixAt(idx, mat4);
                    slot.drawn += 1;
                } else {
                    scaleVec.set(c.lengthM / 4.25, c.isBus ? 1.72 : 1, c.widthM / 1.82);
                    mat4.compose(pos, quat, scaleVec);
                    carMesh.setMatrixAt(drawnFar, mat4);
                    carMesh.setColorAt(drawnFar, c.color);
                    carLightsMesh.setMatrixAt(drawnFar, mat4);
                    drawnFar += 1;
                }
                drawnCarTotal += 1;
            }
            for (const slot of roadFleetSlots) {
                if (!slot.ready) continue;
                slot.bodyMesh.count = slot.drawn;
                slot.detailsMesh.count = slot.drawn;
                if (slot.lightsMesh) slot.lightsMesh.count = slot.drawn;
                if (slot.drawn > 0) {
                    slot.bodyMesh.instanceMatrix.needsUpdate = true;
                    if (slot.bodyMesh.instanceColor) slot.bodyMesh.instanceColor.needsUpdate = true;
                    slot.detailsMesh.instanceMatrix.needsUpdate = true;
                    if (slot.lightsMesh) slot.lightsMesh.instanceMatrix.needsUpdate = true;
                }
            }
            carMesh.count = drawnFar;
            carLightsMesh.count = drawnFar;
            if (drawnFar > 0) {
                carMesh.instanceMatrix.needsUpdate = true;
                if (carMesh.instanceColor) carMesh.instanceColor.needsUpdate = true;
                carLightsMesh.instanceMatrix.needsUpdate = true;
            }
        }

        // 3. Sculpted Animated Walking Pedestrians (3 instanced draw calls total)
        if (pedBodyMesh && walkPaths.length) {
            let drawnPeds = 0;
            const rSq = PED_ACTIVE_RADIUS_M * PED_ACTIVE_RADIUS_M;
            for (let i = 0; i < peds.length; i += 1) {
                const p = peds[i];
                let path = walkPaths[p.pathIdx];
                if (!pathNearPoint(path, playerX, playerZ, PED_ACTIVE_RADIUS_M)) {
                    const pick = pickNearbyPathAndDist(walkPaths, playerX, playerZ, PED_ACTIVE_RADIUS_M * 0.85);
                    if (!pick) continue;
                    p.pathIdx = pick.pathIdx;
                    path = walkPaths[p.pathIdx];
                    p.dist = pick.dist;
                }
                p.dist += p.dir * p.speed * dt;
                if (p.dist > path.total) { p.dist = path.total; p.dir = -1; }
                else if (p.dist < 0) { p.dist = 0; p.dir = 1; }
                p.phase += p.speed * dt * 4.8;

                if (!sampleLocalPolyline(path, p.dist, sample)) continue;
                const fx = sample.tx * p.dir;
                const fz = sample.tz * p.dir;
                const wx = sample.x - fz * p.lateralOff;
                const wz = sample.z + fx * p.lateralOff;
                const dSq = (wx - playerX) ** 2 + (wz - playerZ) ** 2;
                if (dSq > rSq) {
                    const pick = pickNearbyPathAndDist(walkPaths, playerX, playerZ, PED_ACTIVE_RADIUS_M * 0.85);
                    if (pick) { p.pathIdx = pick.pathIdx; p.dist = pick.dist; }
                    continue;
                }
                const gy = sampleGroundY(wx, wz);
                if (!Number.isFinite(gy)) continue;

                const yaw = Math.atan2(-fz, fx);
                const s = p.scale;
                const swing = Math.sin(p.phase) * 0.36;
                const bob = Math.abs(Math.sin(p.phase)) * 0.032 * s;

                // Torso + head + hair
                pos.set(wx, gy + 0.11 + bob, wz);
                quat.setFromAxisAngle(upAxis, yaw);
                scaleVec.set(s, s, s);
                mat4.compose(pos, quat, scaleVec);
                pedBodyMesh.setMatrixAt(drawnPeds, mat4);
                pedBodyMesh.setColorAt(drawnPeds, p.color);

                // Hip-pivoted legs
                pos.set(wx, gy + 0.11 + 0.84 * s + bob, wz);
                limbQuat.setFromAxisAngle(zAxis, swing).premultiply(quat);
                mat4.compose(pos, limbQuat, scaleVec);
                pedLimbAMesh.setMatrixAt(drawnPeds, mat4);

                limbQuat.setFromAxisAngle(zAxis, -swing).premultiply(quat);
                mat4.compose(pos, limbQuat, scaleVec);
                pedLimbBMesh.setMatrixAt(drawnPeds, mat4);

                // Shoulder-pivoted arms (swing naturally opposite to ipsilateral leg)
                pos.set(wx, gy + 0.11 + 1.34 * s + bob, wz);
                limbQuat.setFromAxisAngle(zAxis, -swing * 0.85).premultiply(quat);
                mat4.compose(pos, limbQuat, scaleVec);
                pedArmAMesh.setMatrixAt(drawnPeds, mat4);

                limbQuat.setFromAxisAngle(zAxis, swing * 0.85).premultiply(quat);
                mat4.compose(pos, limbQuat, scaleVec);
                pedArmBMesh.setMatrixAt(drawnPeds, mat4);

                drawnPeds += 1;
            }
            pedBodyMesh.count = drawnPeds;
            pedLimbAMesh.count = drawnPeds;
            pedLimbBMesh.count = drawnPeds;
            pedArmAMesh.count = drawnPeds;
            pedArmBMesh.count = drawnPeds;
            if (drawnPeds > 0) {
                pedBodyMesh.instanceMatrix.needsUpdate = true;
                if (pedBodyMesh.instanceColor) pedBodyMesh.instanceColor.needsUpdate = true;
                pedLimbAMesh.instanceMatrix.needsUpdate = true;
                pedLimbBMesh.instanceMatrix.needsUpdate = true;
                pedArmAMesh.instanceMatrix.needsUpdate = true;
                pedArmBMesh.instanceMatrix.needsUpdate = true;
            }
        }
    }

    return {
        update,
        stats() {
            return {
                trams: drawnTramTotal,
                tramModels: articTramPools.length,
                cars: drawnCarTotal,
                carsDetailed: roadFleetSlots.reduce((s, slot) => s + slot.drawn, 0),
                pedestrians: pedBodyMesh?.count || 0,
            };
        },
        dispose() {
            disposed = true;
            group.parent?.remove(group);
            geos.dispose();
            for (const model of decodedTrams) {
                for (const s of model.sections) s.geometry.dispose();
            }
            for (const slot of roadFleetSlots) slot.geos?.dispose();
            opaqueMat.dispose();
            pedBodyMat.dispose();
            tramArticMat.dispose();
            tramBodyMat.dispose();
            tramGlassMat.dispose();
            fleetBodyMat.dispose();
            fleetDetailsMat.dispose();
            lightsMat.dispose();
        },
    };
}
