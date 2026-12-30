// Shared static geometry for the Blender TMK, skinned to its three sections, with the
// bellows between them. Doors and gameplay handles stay in tram.js; the generator fits
// this body to that factory's physical contract.
import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { registerShared, unregisterShared } from '../../core/dispose.js';
import { TRAM_JOINT_M } from '../../core/tram-bend.js';
import { TMK_2400_FLEET_GEOMETRY as source } from './tmk-2400-fleet-geometry.js';

let prepared = null;
let probeMaterial = null;
const farCache = new Map();

function materialRole(name) {
    if (name === 'Paint_zet') return 'body';
    if (name === 'Glass') return 'glass';
    if (name === 'Lamp') return 'headlight';
    if (name === 'TailLamp') return 'taillight';
    return 'details';
}

// The source shell is one piece with a pinched groove at each joint. The part between
// these distances from the middle is taken out of it, and the bellows fill that gap.
const GAP_START_M = 3.28;
const GAP_END_M = 2 * TRAM_JOINT_M - GAP_START_M;
const SHELL_IN_GAP = new Set(['Paint_zet', 'Paint_zet_accent', 'Glass']);
const BELLOWS_FOLDS = 5;
const BELLOWS_FOLD_DEPTH = 0.06;
const BELLOWS_COLOR = [0.048, 0.049, 0.053];
const OUTLINE_CENTRE_Y = 1.9;
const FLOOR_Y = 0.5;

// The outline of the shell where the gap starts, in order around it: [x, y] pairs.
function shellOutline() {
    const outline = new Map();
    for (const { material, positions } of source.groups) {
        if (!SHELL_IN_GAP.has(material) || material === 'Paint_zet_accent') continue;
        for (let i = 0; i < positions.length; i += 3) {
            const [x, y, z] = positions.slice(i, i + 3);
            if (Math.abs(z - GAP_START_M) < 0.006) outline.set(`${x.toFixed(2)},${y.toFixed(2)}`, [x, y]);
        }
    }
    const angle = ([x, y]) => Math.atan2(y - OUTLINE_CENTRE_Y, x);
    return [...outline.values()].sort((a, b) => angle(a) - angle(b));
}

function bellowsGeometry() {
    const outline = shellOutline();
    const positions = [], indices = [];
    const addBand = (z0, z1, scale0, scale1, inward) => {
        for (let i = 0; i < outline.length; i += 1) {
            const [a, b] = [outline[i], outline[(i + 1) % outline.length]];
            const at = positions.length / 3;
            for (const [[x, y], z, scale] of [[a, z0, scale0], [b, z0, scale0], [b, z1, scale1], [a, z1, scale1]]) {
                // The folds do not reach up through the floor.
                positions.push(x * scale, y < FLOOR_Y ? y : OUTLINE_CENTRE_Y + (y - OUTLINE_CENTRE_Y) * scale, z);
            }
            indices.push(...(inward ? [at, at + 2, at + 1, at, at + 3, at + 2] : [at, at + 1, at + 2, at, at + 2, at + 3]));
        }
    };
    for (const start of [-GAP_END_M, GAP_START_M]) {
        const bands = BELLOWS_FOLDS * 2;
        const zAt = band => start + (GAP_END_M - GAP_START_M) * band / bands;
        const scaleAt = band => (band % 2 ? 1 - BELLOWS_FOLD_DEPTH : 1);
        for (let band = 0; band < bands; band += 1) {
            addBand(zAt(band), zAt(band + 1), scaleAt(band), scaleAt(band + 1), false);
        }
        // The lining inside, one shallow fold.
        const middle = bands / 2;
        addBand(zAt(0), zAt(middle), 0.995, 0.98 - BELLOWS_FOLD_DEPTH, true);
        addBand(zAt(middle), zAt(bands), 0.98 - BELLOWS_FOLD_DEPTH, 0.995, true);
    }
    return { positions, indices };
}

// Cuts the triangles that run across an edge of a gap there, so that they can fold.
function cutAtGaps({ material, positions, indices }) {
    let triangles = [];
    for (let i = 0; i < indices.length; i += 3) {
        triangles.push(indices.slice(i, i + 3).map(index => positions.slice(index * 3, index * 3 + 3)));
    }
    for (const cutZ of [-GAP_END_M, -GAP_START_M, GAP_START_M, GAP_END_M]) {
        triangles = triangles.flatMap((triangle) => {
            const side = triangle.map(point => (Math.abs(point[2] - cutZ) < 1e-4 ? 0 : Math.sign(point[2] - cutZ)));
            if (!side.includes(1) || !side.includes(-1)) return [triangle];
            const halves = { 1: [], [-1]: [] };
            triangle.forEach((from, i) => {
                const to = triangle[(i + 1) % 3];
                const [here, there] = [side[i], side[(i + 1) % 3]];
                if (here >= 0) halves[1].push(from);
                if (here <= 0) halves[-1].push(from);
                if (here * there >= 0) return;
                const t = (cutZ - from[2]) / (to[2] - from[2]);
                const cut = [from[0] + (to[0] - from[0]) * t, from[1] + (to[1] - from[1]) * t, cutZ];
                halves[1].push(cut);
                halves[-1].push(cut);
            });
            return [halves[1], halves[-1]].flatMap(polygon => (
                polygon.slice(2).map((point, i) => [polygon[0], polygon[i + 1], point])));
        });
    }
    if (SHELL_IN_GAP.has(material)) {
        triangles = triangles.filter((triangle) => {
            const distM = Math.abs(triangle[0][2] + triangle[1][2] + triangle[2][2]) / 3;
            return distM <= GAP_START_M || distM >= GAP_END_M;
        });
    }
    return { positions: triangles.flat(2), indices: triangles.flat().map((_, index) => index) };
}

// Front, middle and rear section are bones 0, 1 and 2. In the gap a point belongs partly
// to both sides, so what crosses it stretches and folds.
function addSectionSkin(geometry) {
    const { array, count } = geometry.getAttribute('position');
    const skinIndex = new Uint16Array(count * 4), skinWeight = new Float32Array(count * 4);
    for (let i = 0; i < count; i += 1) {
        const z = array[i * 3 + 2];
        const outer = Math.max(0, Math.min(1, (Math.abs(z) - GAP_START_M) / (GAP_END_M - GAP_START_M)));
        skinIndex[i * 4] = z < 0 ? 0 : 2;
        skinIndex[i * 4 + 1] = 1;
        skinWeight[i * 4] = outer;
        skinWeight[i * 4 + 1] = 1 - outer;
    }
    geometry.setAttribute('skinIndex', new THREE.BufferAttribute(skinIndex, 4));
    geometry.setAttribute('skinWeight', new THREE.BufferAttribute(skinWeight, 4));
}

function geometries() {
    if (prepared) return prepared;
    const buckets = new Map();
    for (const sourceGroup of source.groups) {
        const role = materialRole(sourceGroup.material);
        const group = sourceGroup.material === 'Rubber' ? bellowsGeometry() : cutAtGaps(sourceGroup);
        const geometry = new THREE.BufferGeometry();
        geometry.setAttribute('position', new THREE.Float32BufferAttribute(group.positions, 3));
        geometry.setIndex(group.indices);
        geometry.computeVertexNormals();
        addSectionSkin(geometry);
        if (role === 'details') {
            const color = sourceGroup.material === 'Rubber' ? BELLOWS_COLOR : source.materials[sourceGroup.material].color;
            const colors = new Float32Array(group.positions.length);
            for (let index = 0; index < colors.length; index += 3) colors.set(color, index);
            geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3));
        }
        if (!buckets.has(role)) buckets.set(role, []);
        buckets.get(role).push(geometry);
    }
    prepared = new Map();
    for (const [role, parts] of buckets) {
        const geometry = mergeGeometries(parts, false);
        for (const part of parts) part.dispose();
        if (!geometry) throw new Error(`Cannot batch TMK ${role}`);
        geometry.computeBoundingBox();
        geometry.computeBoundingSphere();
        registerShared(geometry);
        prepared.set(role, geometry);
    }
    return prepared;
}

// A bend moves the outline by less than this, so culling need not look at the bones.
const BEND_MARGIN_M = 2;

export function addTramFleetBody(group, materials, skeleton) {
    for (const [role, geometry] of geometries()) {
        const mesh = new THREE.SkinnedMesh(geometry, materials[role]);
        mesh.bind(skeleton, new THREE.Matrix4());
        mesh.boundingSphere = geometry.boundingSphere.clone();
        mesh.boundingSphere.radius += BEND_MARGIN_M;
        mesh.name = `TramFleet_${role}`;
        mesh.castShadow = role === 'body' || role === 'details';
        mesh.receiveShadow = true;
        mesh.matrixAutoUpdate = false;
        group.add(mesh);
    }
    group.userData.fleetStudy = source.id;
}

// Mount the destination plate and enemy markings on the actual new shell.
// These few factory-time probes never read terrain or session state.
export function tramFleetSurface(origin, direction) {
    probeMaterial ||= new THREE.MeshBasicMaterial();
    const ray = new THREE.Raycaster(origin, direction);
    let closest = null;
    for (const role of ['body', 'glass']) {
        const mesh = new THREE.Mesh(geometries().get(role), probeMaterial);
        const hit = ray.intersectObject(mesh, false)[0];
        if (hit && (!closest || hit.distance < closest.distance)) closest = hit;
    }
    if (!closest) throw new Error('No TMK mounting surface');
    return { point: closest.point, normal: closest.face.normal.clone() };
}

export function tramFleetFarGeometry(bodyColor) {
    const key = bodyColor.getHex();
    if (farCache.has(key)) return farCache.get(key);
    const parts = [];
    const add = (geometry, color) => {
        if (geometry.index) {
            const original = geometry;
            geometry = original.toNonIndexed();
            original.dispose();
        }
        geometry.deleteAttribute('uv');
        const colors = new Float32Array(geometry.attributes.position.count * 3);
        const rgb = color.toArray();
        for (let index = 0; index < colors.length; index += 3) colors.set(rgb, index);
        geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3));
        parts.push(geometry);
    };
    const dark = new THREE.Color(0x222c35);
    const shape = new THREE.Shape();
    const outline = [[-.75,-10.4],[.75,-10.4],[1.2,-8.05],[1.2,8.05],
        [.75,10.4],[-.75,10.4],[-1.2,8.05],[-1.2,-8.05]];
    outline.forEach(([x, z], index) => index ? shape.lineTo(x, -z) : shape.moveTo(x, -z));
    shape.closePath();
    const body = new THREE.ExtrudeGeometry(shape, { depth: 3, bevelEnabled: false, curveSegments: 1 });
    body.rotateX(-Math.PI / 2);
    body.translate(0, .4, 0);
    add(body, bodyColor);
    const box = (w, h, l, x, y, z, color = dark) => {
        add(new THREE.BoxGeometry(w, h, l).translate(x, y, z), color);
    };
    box(2.25, .28, 16.1, 0, 3.54, 0);
    box(1.95, .4, 19.8, 0, .2, 0);
    for (const side of [-1, 1]) {
        box(.015, 1.1, 16, side * 1.202, 2.3, 0);
        box(1.2, .8, .015, 0, 2.25, side * 10.405);
    }
    box(.08, 2.0, .08, 0, 4.72, 0);
    box(1.8, .06, .18, 0, 5.72, 0);
    const geometry = mergeGeometries(parts, false);
    for (const part of parts) part.dispose();
    if (!geometry) throw new Error('Cannot batch distant TMK');
    geometry.computeBoundingBox();
    geometry.computeBoundingSphere();
    registerShared(geometry);
    farCache.set(key, geometry);
    return geometry;
}

export function disposeTramFleetGeometry() {
    for (const geometry of [...(prepared?.values() || []), ...farCache.values()]) {
        unregisterShared(geometry);
        geometry.dispose();
    }
    prepared = null;
    farCache.clear();
    probeMaterial?.dispose();
    probeMaterial = null;
}
