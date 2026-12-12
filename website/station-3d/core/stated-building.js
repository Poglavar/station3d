// Detached geometry for modelled buildings. No mesh, picking record or walk
// surface is published until the whole part is ready.
import * as THREE from 'three';
import { DEG_TO_RAD, EARTH_RADIUS_M } from './math.js';
import { localizeGdiFaceCooperative } from './gdi-face-localization.js';
import { meshPositionSteps } from './indexed-building-mesh.js';
import { boxProjectedUvs } from './brick-texture.js';
import { landmarkWalkIndexSteps } from './landmark-walk-surfaces.js';

const TRIANGLES_PER_STEP = 128;

function* statedPositions(geometry, zMin, aLat, aLon) {
    const projected = yield* meshPositionSteps(geometry, zMin, aLat, aLon);
    if (projected) return projected;
    const scaleLat = DEG_TO_RAD * EARTH_RADIUS_M;
    const scaleLon = scaleLat * Math.cos(aLat * DEG_TO_RAD);
    const positions = [];
    let faces = 0;
    for (const polygon of geometry.coordinates) {
        const face = yield* localizeGdiFaceCooperative(polygon, zMin, aLat, aLon, scaleLon, scaleLat);
        // Modelled faces are convex. Keep the original fan and vertex order.
        for (let i = 1; i + 1 < face.length; i++) {
            positions.push(...face[0], ...face[i], ...face[i + 1]);
            if (i % TRIANGLES_PER_STEP === 0) yield 'landmark-fan';
        }
        if (++faces % TRIANGLES_PER_STEP === 0) yield 'landmark-project';
    }
    return positions;
}

export function* statedBuildingSteps(geometry, {
    zMin, anchorLat, anchorLon, liftY, color, texture, walkable,
}) {
    const raw = yield* statedPositions(geometry, zMin, anchorLat, anchorLon);
    if (!raw.length) return null;
    const position = new Float32Array(raw.length);
    const colors = new Float32Array(raw.length);
    const normal = new Float32Array(raw.length);
    const uv = texture ? new Float32Array(raw.length / 3 * 2) : null;
    const chunk = new THREE.BufferGeometry();
    // Independent triangles let Three compute the same flat normals in
    // bounded ranges. UV projection still uses the original double precision.
    for (let start = 0; start < raw.length; start += TRIANGLES_PER_STEP * 9) {
        const end = Math.min(raw.length, start + TRIANGLES_PER_STEP * 9);
        const vertices = raw.subarray ? raw.subarray(start, end) : raw.slice(start, end);
        position.set(vertices, start);
        for (let i = start; i < end; i += 3) {
            colors[i] = color.r; colors[i + 1] = color.g; colors[i + 2] = color.b;
        }
        if (uv) uv.set(boxProjectedUvs(vertices, Number(texture.scale) || 1.8), start / 3 * 2);
        chunk.setAttribute('position', new THREE.BufferAttribute(position.subarray(start, end), 3));
        chunk.setAttribute('normal', new THREE.BufferAttribute(normal.subarray(start, end), 3));
        chunk.computeVertexNormals();
        if (end < raw.length) yield 'landmark-attributes';
    }
    const index = walkable ? yield* landmarkWalkIndexSteps(position, { liftY }) : null;
    return { position, colors, normal, uv, index };
}
