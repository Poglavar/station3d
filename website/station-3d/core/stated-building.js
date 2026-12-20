// Detached geometry for modelled buildings. No mesh, picking record or walk
// surface is published until the whole part is ready.
import * as THREE from 'three';
import { DEG_TO_RAD, EARTH_RADIUS_M } from './math.js';
import { localizeGdiFaceCooperative } from './gdi-face-localization.js';
import { meshPositionSteps } from './indexed-building-mesh.js';
import { boxProjectedUvs } from './brick-texture.js';
import { landmarkWalkIndexSteps } from './landmark-walk-surfaces.js';
import { depthLiftSteps } from './mesh-depth.js';
import { markCrownSteps, writePane } from './window-occupancy.js';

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
    zMin, anchorLat, anchorLon, liftY, color, texture, walkable, depthLiftMm, windowProfile, finish,
    compactNormals = false,
}) {
    const raw = yield* statedPositions(geometry, zMin, anchorLat, anchorLon);
    if (!raw.length) return null;
    const depthLift = yield* depthLiftSteps(depthLiftMm, raw.length / 9);
    const position = new Float32Array(raw.length);
    const colors = finish ? null : new Float32Array(raw.length);
    const statedFinish = finish ? new Float32Array(raw.length / 3 * 2) : null;
    let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity;
    const normal = compactNormals ? new Int16Array(raw.length) : new Float32Array(raw.length);
    const uv = texture || windowProfile ? new Float32Array(raw.length / 3 * 2) : null;
    const metres = DEG_TO_RAD * EARTH_RADIUS_M;
    const originZ = -anchorLat * metres;
    let highestPane = 0;
    const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3();
    // Independent triangles have one flat normal each. Match Three's cross
    // product and intermediate Float32 write before normalization, without
    // constructing buffer attributes or normalizing three times per face.
    for (let start = 0; start < raw.length; start += TRIANGLES_PER_STEP * 9) {
        const end = Math.min(raw.length, start + TRIANGLES_PER_STEP * 9);
        const vertices = raw.subarray ? raw.subarray(start, end) : raw.slice(start, end);
        position.set(vertices, start);
        for (let i = start; i < end; i += 9) {
            a.fromArray(position, i);
            b.fromArray(position, i + 3);
            c.fromArray(position, i + 6);
            c.sub(b).cross(a.sub(b));
            c.set(Math.fround(c.x), Math.fround(c.y), Math.fround(c.z)).normalize();
            if (windowProfile && !texture) {
                // Use a world grid. Re-anchoring a session must not reshuffle rooms.
                const midZ = (Math.min(raw[i + 2], raw[i + 5], raw[i + 8])
                    + Math.max(raw[i + 2], raw[i + 5], raw[i + 8])) * 0.5;
                const originX = anchorLon * metres * Math.cos((originZ + midZ) / EARTH_RADIUS_M);
                writePane(uv, raw, i, c.y, windowProfile, originX, originZ);
                if (uv[i / 3 * 2 + 1]) highestPane = Math.max(highestPane, raw[i + 1], raw[i + 4], raw[i + 7]);
            }
            // Only the unit direction sent to the shader can use signed
            // normalized shorts. Keep pane classification, UVs and physical
            // queries on the original positions and full-precision normal.
            if (compactNormals) c.multiplyScalar(32767).round();
            for (let j = i; j < i + 9; j += 3) {
                c.toArray(normal, j);
                if (finish) {
                    statedFinish[j / 3 * 2] = finish[0];
                    statedFinish[j / 3 * 2 + 1] = finish[1];
                    minX = Math.min(minX, position[j]); maxX = Math.max(maxX, position[j]);
                    minZ = Math.min(minZ, position[j + 2]); maxZ = Math.max(maxZ, position[j + 2]);
                } else {
                    colors[j] = color.r; colors[j + 1] = color.g; colors[j + 2] = color.b;
                }
            }
        }
        // UV projection still uses the original double precision.
        if (texture) uv.set(boxProjectedUvs(vertices, Number(texture.scale) || 1.8), start / 3 * 2);
        if (end < raw.length) yield 'landmark-attributes';
    }
    if (highestPane) yield* markCrownSteps(uv, raw, windowProfile, highestPane);
    const index = walkable ? yield* landmarkWalkIndexSteps(position, { liftY }) : null;
    // Keep material sharing local. A single block-wide draw can otherwise
    // bring hundreds of thousands of offscreen triangles into each pass.
    const cellM = 32;
    const cell = finish ? Math.floor((minX + maxX) * 0.5 / cellM) + '_'
        + Math.floor((minZ + maxZ) * 0.5 / cellM) : null;
    return { position, colors, normal, uv, index, depthLift, statedFinish, cell };
}
