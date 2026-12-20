// Detached geometry for modelled buildings. No mesh, picking record or walk
// surface is published until the whole part is ready.
import * as THREE from 'three';
import { DEG_TO_RAD, EARTH_RADIUS_M } from './math.js';
import { localizeGdiFaceCooperative } from './gdi-face-localization.js';
import { indexedMesh, meshPositionSteps } from './indexed-building-mesh.js';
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

// The packet already identifies equal positions. Remember the most recent
// normal at each source point, so coplanar faces can reuse a vertex without
// rounding coordinates or smoothing an edge. A miss just stores another
// vertex. Each part has one flat finish and no UV or depth seams here.
function* compactStatedFaces(part, position, normal, statedFinish) {
    const source = part.indices;
    const count = source.length;
    const last = new Uint32Array(part.local.length / 3);
    const Index = count <= 65535 ? Uint16Array : Uint32Array;
    const drawIndex = new Index(count);
    let unique = 0;
    for (let i = 0; i < count; i++) {
        if (i && i % 1536 === 0) yield 'landmark-reuse';
        const id = source[i], previous = last[id] - 1;
        const from = previous * 3, at = i * 3;
        if (previous >= 0 && normal[from] === normal[at]
            && normal[from + 1] === normal[at + 1] && normal[from + 2] === normal[at + 2]) {
            drawIndex[i] = drawIndex[previous];
        } else {
            last[id] = i + 1;
            drawIndex[i] = unique++;
        }
    }
    // Even in a large aggregate, the removed vertices (26 bytes each)
    // must pay for a 32-bit index per corner.
    if ((count - unique) * 26 <= count * 4) return null;
    const points = new Float32Array(unique * 3);
    const normals = new Int16Array(unique * 3);
    const finishes = new Float32Array(unique * 2);
    for (let i = 0, next = 0; i < count; i++) {
        if (i && i % 1536 === 0) yield 'landmark-compact';
        if (drawIndex[i] !== next) continue;
        for (let k = 0; k < 3; k++) {
            points[next * 3 + k] = position[i * 3 + k];
            normals[next * 3 + k] = normal[i * 3 + k];
        }
        finishes[next * 2] = statedFinish[0];
        finishes[next * 2 + 1] = statedFinish[1];
        next++;
    }
    return { position: points, normal: normals, statedFinish: finishes, drawIndex };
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
    const candidate = compactNormals && indexedMesh(geometry);
    const packet = candidate && candidate.anchorLat === anchorLat && candidate.anchorLon === anchorLon
        ? candidate : null;
    const index = walkable ? yield* landmarkWalkIndexSteps(position, { liftY, packet }) : null;
    // Keep material sharing local. A single block-wide draw can otherwise
    // bring hundreds of thousands of offscreen triangles into each pass.
    const cellM = 32;
    const cell = finish ? Math.floor((minX + maxX) * 0.5 / cellM) + '_'
        + Math.floor((minZ + maxZ) * 0.5 / cellM) : null;
    // Walking and contact tests above always see the original triangle list.
    if (packet && statedFinish && !uv && !depthLift && packet.indices.length >= 96) {
        const compact = yield* compactStatedFaces(packet, position, normal, statedFinish);
        if (compact) return { ...compact, colors, uv, index, depthLift, cell };
    }
    return { position, colors, normal, uv, index, depthLift, statedFinish, cell };
}
