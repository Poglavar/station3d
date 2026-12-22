// GPU-instanced moving city life layer (articulated trams, road traffic cars,
// and animated walking pedestrians) running on top of pre-baked S3T1 city tiles.
// Uses only 7 draw calls total and zero per-frame object allocations.

import * as THREE from 'three';
import { geoToLocal } from '../core/math.js';
import { sampleLocalPolyline } from '../core/baked-traffic-network.js';

const MAX_TRAMS = 32;
const TRAM_SECTIONS = 3;
const TRAM_SECTION_SPACING_M = 10.0;
const TRAM_ACTIVE_RADIUS_M = 460;

const MAX_CARS = 110;
const CAR_ACTIVE_RADIUS_M = 340;
const CAR_MIN_HEADWAY_M = 11.5;

const MAX_PEDS = 180;
const PED_ACTIVE_RADIUS_M = 165;

const CAR_PALETTE = [
    0xd8dce0, 0x3b4048, 0xf2f4f6, 0x264166, 0x8f2c2c,
    0x6e7782, 0x2e4a3e, 0xb8b2a6, 0xd8a82e, 0x4e5b6e,
].map(c => new THREE.Color(c));

const PED_PALETTE = [
    0x2c3e55, 0x7c3832, 0x3f5b44, 0x50555d, 0x8b6e4e,
    0x33475b, 0x9b7e3c, 0x593e52, 0xc7bfb2, 0x2e2f33,
].map(c => new THREE.Color(c));

function createColoredBox(w, h, d, tx, ty, tz, hexColor) {
    const g = new THREE.BoxGeometry(w, h, d);
    g.translate(tx, ty, tz);
    return [g, hexColor];
}

function createColoredCyl(rt, rb, h, segs, tx, ty, tz, hexColor, rotX = 0) {
    const g = new THREE.CylinderGeometry(rt, rb, h, segs);
    if (rotX) g.rotateX(rotX);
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

function createVehicleAndPedGeometries() {
    // Low-floor articulated city tram module (9.6 m long x 2.3 m wide x 3.25 m tall, facing +X).
    const pantoArmA = new THREE.BoxGeometry(1.6, 0.06, 0.06);
    pantoArmA.rotateZ(0.62);
    pantoArmA.translate(0.4, 4.15, 0);
    const pantoArmB = new THREE.BoxGeometry(1.6, 0.06, 0.06);
    pantoArmB.rotateZ(-0.62);
    pantoArmB.translate(-0.4, 4.88, 0);
    const tramBodyGeo = mergeColoredParts([
        // Lower chassis & blue body
        createColoredBox(9.5, 1.05, 2.26, 0, 0.88, 0, 0x1a5ab8),
        // Dark underframe & bogies
        createColoredBox(9.1, 0.36, 2.02, 0, 0.24, 0, 0x262b30),
        // Panoramic window band
        createColoredBox(9.45, 1.18, 2.22, 0, 1.98, 0, 0x1e2c3a),
        // Upper livery stripe & white roof cowling
        createColoredBox(9.5, 0.42, 2.24, 0, 2.76, 0, 0x1a5ab8),
        createColoredBox(9.2, 0.24, 2.08, 0, 3.08, 0, 0xeef2f6),
        // Articulation bellows collar at ends
        createColoredBox(0.32, 2.55, 2.06, -4.85, 1.65, 0, 0x353b42),
        // Roof pantograph rising to 5.45 m contact wire
        [pantoArmA, 0x454d56],
        [pantoArmB, 0x454d56],
        createColoredBox(0.14, 0.06, 1.45, 0.2, 5.40, 0, 0x353b42),
    ]);

    // Emissive headlights + taillights + amber destination display for trams
    const tramLightsGeo = mergeColoredParts([
        createColoredBox(0.12, 0.22, 0.34, 4.78, 0.82, -0.68, 0xfff2cc),
        createColoredBox(0.12, 0.22, 0.34, 4.78, 0.82, 0.68, 0xfff2cc),
        createColoredBox(0.10, 0.24, 1.35, 4.77, 2.74, 0, 0xffb833),
        createColoredBox(0.12, 0.20, 0.28, -4.78, 0.82, -0.68, 0xe8332a),
        createColoredBox(0.12, 0.20, 0.28, -4.78, 0.82, 0.68, 0xe8332a),
    ]);

    // City car body facing +X (uses neutral white body so instanceColor tints the paint cleanly).
    const carBodyGeo = mergeColoredParts([
        createColoredBox(4.25, 0.64, 1.82, 0, 0.62, 0, 0xffffff),
        createColoredBox(2.25, 0.56, 1.56, -0.22, 1.18, 0, 0xf2f4f6),
        // Dark tinted windows (still looks tinted under instanceColor multiplication)
        createColoredBox(2.32, 0.44, 1.60, -0.22, 1.16, 0, 0x26323e),
        // Dark bumpers & 4 wheels
        createColoredBox(4.32, 0.22, 1.76, 0, 0.28, 0, 0x282c30),
        createColoredCyl(0.32, 0.32, 0.22, 8, 1.28, 0.32, -0.88, 0x1d2024, Math.PI / 2),
        createColoredCyl(0.32, 0.32, 0.22, 8, 1.28, 0.32, 0.88, 0x1d2024, Math.PI / 2),
        createColoredCyl(0.32, 0.32, 0.22, 8, -1.28, 0.32, -0.88, 0x1d2024, Math.PI / 2),
        createColoredCyl(0.32, 0.32, 0.22, 8, -1.28, 0.32, 0.88, 0x1d2024, Math.PI / 2),
    ]);

    // Emissive car headlights (front +X) & taillights (rear -X)
    const carLightsGeo = mergeColoredParts([
        createColoredBox(0.08, 0.16, 0.28, 2.14, 0.66, -0.60, 0xfff5d6),
        createColoredBox(0.08, 0.16, 0.28, 2.14, 0.66, 0.60, 0xfff5d6),
        createColoredBox(0.08, 0.15, 0.28, -2.14, 0.68, -0.62, 0xe82820),
        createColoredBox(0.08, 0.15, 0.28, -2.14, 0.68, 0.62, 0xe82820),
    ]);

    // Articulated walking pedestrian (facing +X):
    // Body (torso tinted by instanceColor + skin-tone head + dark hair)
    const pedBodyGeo = mergeColoredParts([
        createColoredBox(0.26, 0.62, 0.42, 0, 1.12, 0, 0xffffff),
        createColoredBox(0.22, 0.24, 0.22, 0.02, 1.58, 0, 0xe6c3a5),
        createColoredBox(0.24, 0.10, 0.24, 0.0, 1.69, 0, 0x3b2e26),
    ]);

    // Swinging limb pair A (pivoted at hip y=0.82): left leg (-y) + left arm (+y) swing naturally opposite
    const pedLimbAGeo = mergeColoredParts([
        createColoredBox(0.14, 0.80, 0.15, 0, -0.40, -0.11, 0x2e3542),
        createColoredBox(0.11, 0.54, 0.11, 0, 0.28, -0.26, 0x525a66),
    ]);

    // Swinging limb pair B (pivoted at hip y=0.82): right leg (-y) + right arm (+y) swing naturally opposite
    const pedLimbBGeo = mergeColoredParts([
        createColoredBox(0.14, 0.80, 0.15, 0, -0.40, 0.11, 0x2e3542),
        createColoredBox(0.11, 0.54, 0.11, 0, 0.28, 0.26, 0x525a66),
    ]);

    return {
        tramBodyGeo,
        tramLightsGeo,
        carBodyGeo,
        carLightsGeo,
        pedBodyGeo,
        pedLimbAGeo,
        pedLimbBGeo,
        dispose() {
            tramBodyGeo.dispose();
            tramLightsGeo.dispose();
            carBodyGeo.dispose();
            carLightsGeo.dispose();
            pedBodyGeo.dispose();
            pedLimbAGeo.dispose();
            pedLimbBGeo.dispose();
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

export function createBakedCityLife({
    network,
    anchorLon,
    anchorLat,
    root,
    facadeUniforms,
    sampleGroundY,
}) {
    if (!network) return null;
    const tramPaths = projectNetworkPaths(network.trams, anchorLon, anchorLat);
    const roadPaths = projectNetworkPaths(network.roads, anchorLon, anchorLat);
    const walkPaths = projectNetworkPaths(network.walks, anchorLon, anchorLat);
    if (!tramPaths.length && !roadPaths.length && !walkPaths.length) return null;

    const geos = createVehicleAndPedGeometries();
    const rng = mulberry32(20261222);

    const opaqueMat = new THREE.MeshLambertMaterial({ vertexColors: true });
    opaqueMat.name = 'BakedLifeOpaque';

    // Emissive vehicle headlights / taillights / tram interior glow synced to uBakedNight.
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

    // 7 InstancedMeshes TOTAL for the entire moving city
    const tramMesh = tramPaths.length
        ? new THREE.InstancedMesh(geos.tramBodyGeo, opaqueMat, MAX_TRAMS * TRAM_SECTIONS)
        : null;
    const tramLightsMesh = tramPaths.length
        ? new THREE.InstancedMesh(geos.tramLightsGeo, lightsMat, MAX_TRAMS * TRAM_SECTIONS)
        : null;
    const carMesh = roadPaths.length
        ? new THREE.InstancedMesh(geos.carBodyGeo, opaqueMat, MAX_CARS)
        : null;
    const carLightsMesh = roadPaths.length
        ? new THREE.InstancedMesh(geos.carLightsGeo, lightsMat, MAX_CARS)
        : null;
    const pedBodyMesh = walkPaths.length
        ? new THREE.InstancedMesh(geos.pedBodyGeo, opaqueMat, MAX_PEDS)
        : null;
    const pedLimbAMesh = walkPaths.length
        ? new THREE.InstancedMesh(geos.pedLimbAGeo, opaqueMat, MAX_PEDS)
        : null;
    const pedLimbBMesh = walkPaths.length
        ? new THREE.InstancedMesh(geos.pedLimbBGeo, opaqueMat, MAX_PEDS)
        : null;

    const allMeshes = [tramMesh, tramLightsMesh, carMesh, carLightsMesh, pedBodyMesh, pedLimbAMesh, pedLimbBMesh].filter(Boolean);
    for (const m of allMeshes) {
        m.frustumCulled = false;
        m.castShadow = false;
        m.receiveShadow = true;
        m.count = 0;
        group.add(m);
    }
    if (tramMesh) tramMesh.name = 'BakedTrams';
    if (tramLightsMesh) tramLightsMesh.name = 'BakedTramLights';
    if (carMesh) carMesh.name = 'BakedCars';
    if (carLightsMesh) carLightsMesh.name = 'BakedCarLights';
    if (pedBodyMesh) pedBodyMesh.name = 'BakedPedBodies';
    if (pedLimbAMesh) pedLimbAMesh.name = 'BakedPedLimbsA';
    if (pedLimbBMesh) pedLimbBMesh.name = 'BakedPedLimbsB';

    // Initialize fixed agent pools
    const trams = [];
    if (tramPaths.length) {
        for (let i = 0; i < MAX_TRAMS; i += 1) {
            const pathIdx = i % tramPaths.length;
            const path = tramPaths[pathIdx];
            trams.push({
                pathIdx,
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
            cars.push({
                pathIdx,
                dist: rng() * path.total,
                speed: 8.5 + rng() * 4.5,
                curSpeed: 8.5,
                color: CAR_PALETTE[Math.floor(rng() * CAR_PALETTE.length)],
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
    const mat4 = new THREE.Matrix4();
    const pos = new THREE.Vector3();
    const quat = new THREE.Quaternion();
    const limbQuat = new THREE.Quaternion();
    const scaleVec = new THREE.Vector3(1, 1, 1);
    const upAxis = new THREE.Vector3(0, 1, 0);
    const zAxis = new THREE.Vector3(0, 0, 1);
    const nearbyIndices = [];
    let lastTimeMs = performance.now();

    function pickNearbyPathAndDist(paths, playerX, playerZ, radius) {
        nearbyIndices.length = 0;
        for (let i = 0; i < paths.length; i += 1) {
            if (pathNearPoint(paths[i], playerX, playerZ, radius)) nearbyIndices.push(i);
        }
        if (!nearbyIndices.length) return null;
        const pathIdx = nearbyIndices[Math.floor(rng() * nearbyIndices.length)];
        const path = paths[pathIdx];
        // Pick a point on the portion of the path near the player so long corridors
        // don't drop vehicles 800 m away off-screen.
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

        // 1. Articulated Trams
        if (tramMesh && tramPaths.length) {
            let drawnSections = 0;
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
                if (t.dwellLeft > 0) {
                    t.dwellLeft -= dt;
                } else {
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

                for (let s = 0; s < TRAM_SECTIONS; s += 1) {
                    const secDist = t.dist - t.dir * (s * TRAM_SECTION_SPACING_M);
                    if (secDist < 0 || secDist > path.total) continue;
                    if (!sampleLocalPolyline(path, secDist, sample)) continue;
                    const gy = sampleGroundY(sample.x, sample.z);
                    if (!Number.isFinite(gy)) continue;
                    const fx = sample.tx * t.dir;
                    const fz = sample.tz * t.dir;
                    const yaw = Math.atan2(-fz, fx);
                    pos.set(sample.x, gy + 0.22, sample.z);
                    quat.setFromAxisAngle(upAxis, yaw);
                    scaleVec.set(1, 1, 1);
                    mat4.compose(pos, quat, scaleVec);
                    tramMesh.setMatrixAt(drawnSections, mat4);
                    tramLightsMesh.setMatrixAt(drawnSections, mat4);
                    drawnSections += 1;
                }
            }
            tramMesh.count = drawnSections;
            tramLightsMesh.count = drawnSections;
            if (drawnSections > 0) {
                tramMesh.instanceMatrix.needsUpdate = true;
                tramLightsMesh.instanceMatrix.needsUpdate = true;
            }
        }

        // 2. Road Traffic Cars (with same-lane headway spacing)
        if (carMesh && roadPaths.length) {
            let drawnCars = 0;
            const rSq = CAR_ACTIVE_RADIUS_M * CAR_ACTIVE_RADIUS_M;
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
                // Check nearest car ahead on same road path for safe headway
                let targetSpeed = c.speed;
                for (let j = 0; j < cars.length; j += 1) {
                    if (i === j || cars[j].pathIdx !== c.pathIdx) continue;
                    const gap = cars[j].dist - c.dist;
                    if (gap > 0 && gap < CAR_MIN_HEADWAY_M) {
                        targetSpeed = Math.min(targetSpeed, cars[j].curSpeed * Math.max(0, (gap - 5.5) / (CAR_MIN_HEADWAY_M - 5.5)));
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
                scaleVec.set(1, 1, 1);
                mat4.compose(pos, quat, scaleVec);
                carMesh.setMatrixAt(drawnCars, mat4);
                carMesh.setColorAt(drawnCars, c.color);
                carLightsMesh.setMatrixAt(drawnCars, mat4);
                drawnCars += 1;
            }
            carMesh.count = drawnCars;
            carLightsMesh.count = drawnCars;
            if (drawnCars > 0) {
                carMesh.instanceMatrix.needsUpdate = true;
                if (carMesh.instanceColor) carMesh.instanceColor.needsUpdate = true;
                carLightsMesh.instanceMatrix.needsUpdate = true;
            }
        }

        // 3. Animated Walking Pedestrians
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
                const swing = Math.sin(p.phase) * 0.44;
                const bob = Math.abs(Math.sin(p.phase)) * 0.035 * s;

                // Torso + head
                pos.set(wx, gy + 0.11 + bob, wz);
                quat.setFromAxisAngle(upAxis, yaw);
                scaleVec.set(s, s, s);
                mat4.compose(pos, quat, scaleVec);
                pedBodyMesh.setMatrixAt(drawnPeds, mat4);
                pedBodyMesh.setColorAt(drawnPeds, p.color);

                // Limb pair A (left leg + right arm)
                pos.set(wx, gy + 0.11 + 0.82 * s + bob, wz);
                limbQuat.setFromAxisAngle(zAxis, swing).premultiply(quat);
                mat4.compose(pos, limbQuat, scaleVec);
                pedLimbAMesh.setMatrixAt(drawnPeds, mat4);

                // Limb pair B (right leg + left arm)
                limbQuat.setFromAxisAngle(zAxis, -swing).premultiply(quat);
                mat4.compose(pos, limbQuat, scaleVec);
                pedLimbBMesh.setMatrixAt(drawnPeds, mat4);

                drawnPeds += 1;
            }
            pedBodyMesh.count = drawnPeds;
            pedLimbAMesh.count = drawnPeds;
            pedLimbBMesh.count = drawnPeds;
            if (drawnPeds > 0) {
                pedBodyMesh.instanceMatrix.needsUpdate = true;
                if (pedBodyMesh.instanceColor) pedBodyMesh.instanceColor.needsUpdate = true;
                pedLimbAMesh.instanceMatrix.needsUpdate = true;
                pedLimbBMesh.instanceMatrix.needsUpdate = true;
            }
        }
    }

    return {
        update,
        stats() {
            return {
                tramSections: tramMesh?.count || 0,
                cars: carMesh?.count || 0,
                pedestrians: pedBodyMesh?.count || 0,
            };
        },
        dispose() {
            group.parent?.remove(group);
            geos.dispose();
            opaqueMat.dispose();
            lightsMat.dispose();
        },
    };
}
