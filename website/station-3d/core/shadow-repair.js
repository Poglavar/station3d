// Update a persistent directional PCF map in place. Depth at a texel is the
// nearest caster. Only a moving caster's OLD footprint can expose farther
// depth. Clear those rectangles, redraw their static contributors and draw
// every mover at its new position. No scissor on draws: repeating unchanged
// depth outside a cleared rectangle leaves the same nearest surface.
import { Matrix4, Object3D, PCFShadowMap, Vector3, Vector4 } from 'three';
import { hasOwnerRangeShadow } from './owner-range-draw.js';
import { isStaticShadowBatch } from './static-batched-mesh.js';

const MAX_CLEARS = 32;

function opaque(material) {
    return material && !material.alphaTest && !material.alphaToCoverage && !material.wireframe
        && !material.displacementMap && !material.clipShadows;
}

function rigid(mesh) {
    return mesh.isMesh && !mesh.isSkinnedMesh
        && !mesh.morphTargetInfluences && !mesh.customDepthMaterial
        && !mesh.geometry.isInstancedBufferGeometry
        && (mesh.isBatchedMesh ? isStaticShadowBatch(mesh)
            : (mesh.onBeforeShadow === Object3D.prototype.onBeforeShadow
            && mesh.onAfterShadow === Object3D.prototype.onAfterShadow) || hasOwnerRangeShadow(mesh))
        && (Array.isArray(mesh.material) ? mesh.material.every(opaque) : opaque(mesh.material));
}

// Track depth inputs by identity and exact value. Even a sub-pixel transform
// may change depth, so a rounded transform hash cannot authorize repair.
function sameShape(row, mesh) {
    const g = mesh.geometry, m = mesh.material, p = g.attributes.position;
    return row.mesh === mesh && row.geometry === g && row.position === p
        && row.positions === (p.isInterleavedBufferAttribute ? p.data.version : p.version)
        && row.index === g.index && row.indices === g.index?.version
        && row.start === g.drawRange.start && row.count === g.drawRange.count
        && row.instances === mesh.instanceMatrix && row.transforms === mesh.instanceMatrix?.version
        && row.instanceCount === mesh.count && row.cull === mesh.frustumCulled
        && row.before === mesh.onBeforeShadow && row.ranges === mesh.userData.ownerRanges
        && row.material === m && row.version === m.version && row.visible === m.visible
        && row.side === m.side && row.shadowSide === m.shadowSide;
}

function capture(row, mesh) {
    const g = mesh.geometry, m = mesh.material, p = g.attributes.position;
    row.mesh = mesh;
    row.geometry = g;
    row.position = p;
    row.positions = p.isInterleavedBufferAttribute ? p.data.version : p.version;
    row.index = g.index;
    row.indices = g.index?.version;
    row.start = g.drawRange.start;
    row.count = g.drawRange.count;
    row.instances = mesh.instanceMatrix;
    row.transforms = mesh.instanceMatrix?.version;
    row.instanceCount = mesh.count;
    row.cull = mesh.frustumCulled;
    row.before = mesh.onBeforeShadow;
    row.ranges = mesh.userData.ownerRanges;
    row.material = m;
    row.version = m.version;
    row.visible = m.visible;
    row.side = m.side;
    row.shadowSide = m.shadowSide;
    row.model.copy(mesh.matrixWorld);
}

// Project a local AABB under the affine light transform. The absolute row
// sums give the same outer limits as projecting all eight corners. Never
// compute a missing box by scanning a mesh on the render thread.
function project(row, clip, local, width, height) {
    const source = row.mesh.isInstancedMesh || row.mesh.isBatchedMesh ? row.mesh : row.geometry;
    const box = source.boundingBox;
    let x, y, z, dx, dy, dz;
    if (box && !box.isEmpty()) {
        const { min, max } = box;
        x = (min.x + max.x) * 0.5; dx = (max.x - min.x) * 0.5;
        y = (min.y + max.y) * 0.5; dy = (max.y - min.y) * 0.5;
        z = (min.z + max.z) * 0.5; dz = (max.z - min.z) * 0.5;
    } else {
        const sphere = source.boundingSphere;
        if (!sphere || sphere.isEmpty()) return false;
        ({ x, y, z } = sphere.center);
        dx = dy = dz = sphere.radius;
    }
    const e = local.multiplyMatrices(clip, row.model).elements;
    // Matrix inversion can leave w one double-precision step off unity.
    // Orthographic GPU uniforms are single precision.
    if (e[3] || e[7] || e[11] || Math.fround(e[15]) !== 1) return false;
    const cx = (x*e[0] + y*e[4] + z*e[8] + e[12] + 1) * width * 0.5;
    const cy = (x*e[1] + y*e[5] + z*e[9] + e[13] + 1) * height * 0.5;
    // Pad both the cleared and contributor rectangles for GPU rounding,
    // rasterization at boundaries and cancellation of large world offsets.
    const pad = 2 + 0.00001 * Math.max(width, height)
        * (1 + Math.abs(e[12]) + Math.abs(e[13])
            + (Math.abs(x) + dx) * (Math.abs(e[0]) + Math.abs(e[1]))
            + (Math.abs(y) + dy) * (Math.abs(e[4]) + Math.abs(e[5]))
            + (Math.abs(z) + dz) * (Math.abs(e[8]) + Math.abs(e[9])));
    const rx = (dx*Math.abs(e[0]) + dy*Math.abs(e[4]) + dz*Math.abs(e[8])) * width * 0.5 + pad;
    const ry = (dx*Math.abs(e[1]) + dy*Math.abs(e[5]) + dz*Math.abs(e[9])) * height * 0.5 + pad;
    if (!Number.isFinite(cx + cy + rx + ry)) return false;
    row.x0 = Math.max(0, Math.floor(cx - rx));
    row.x1 = Math.min(width, Math.ceil(cx + rx));
    row.y0 = Math.max(0, Math.floor(cy - ry));
    row.y1 = Math.min(height, Math.ceil(cy + ry));
    return true;
}

function overlaps(row, dirty) {
    for (let i = 0; i < dirty.length; i++) {
        const b = dirty[i];
        if (row.x0 < b.x1 && row.x1 > b.x0 && row.y0 < b.y1 && row.y1 > b.y0) return true;
    }
    return false;
}

export function createShadowRepair(renderer, scene, light, draw, stats) {
    if (!renderer.isWebGLRenderer || !renderer.capabilities?.reversedDepthBuffer
        || !renderer.state?.scissor || !light.shadow.camera?.isOrthographicCamera) return null;

    const shadowMap = renderer.shadowMap;
    const rows = [], dirty = [], hidden = [];
    const sun = new Matrix4(), target = new Matrix4(), up = new Vector3();
    const view = new Matrix4(), projection = new Matrix4(), clip = new Matrix4(), local = new Matrix4();
    const rect = new Vector4();
    let map, depth, depthVersion, clear, layers, count, epoch = 0;
    let full, moved, unsupported, cleared;
    stats.repairedFrames = 0;

    function reset() {
        map = depth = null;
        rows.length = dirty.length = 0;
    }

    function untracked(lights, camera) {
        reset();
        const result = draw.call(shadowMap, lights, scene, camera);
        stats.renderedFrames++;
        return result;
    }

    function projected(row) {
        if (row.epoch === epoch) return true;
        if (!project(row, clip, local, map.width, map.height)) return false;
        row.epoch = epoch;
        return true;
    }

    function visit(mesh) {
        if (unsupported || !mesh.castShadow || !(mesh.layers.mask & layers)
            || !(mesh.isMesh || mesh.isLine || mesh.isPoints)) return;
        if (!rigid(mesh)) { unsupported = true; return; }
        let row = rows[count++];
        if (!row) {
            row = { model: new Matrix4() };
            rows.push(row);
        }
        row.moving = false;
        if (!sameShape(row, mesh)) {
            full = true;
            capture(row, mesh);
        } else if (Array.isArray(mesh.material) || !row.model.equals(mesh.matrixWorld)) {
            // Treat grouped draws as moving: a group or its material visibility
            // can change independently of the object and geometry versions.
            if (!full) {
                if (!projected(row)) full = true;
                else if (row.x0 < row.x1 && row.y0 < row.y1) {
                    if (dirty.length === MAX_CLEARS) full = true;
                    else dirty.push(row);
                }
            }
            moved = row.moving = true;
            row.model.copy(mesh.matrixWorld);
            row.epoch = -1;
        }
    }

    function clearOldPositions(...args) {
        if (renderer.getRenderTarget() !== map) return clear.apply(renderer, args);
        const state = renderer.state;
        state.setScissorTest(true);
        try {
            for (const b of dirty) {
                state.scissor(rect.set(b.x0, b.y0, b.x1 - b.x0, b.y1 - b.y0));
                clear.apply(renderer, args);
            }
        } finally {
            state.setScissorTest(false);
        }
        // Only alter caster flags once three has bound this exact map.
        // Unknown static bounds always redraw; unknown mover bounds forced
        // a full clear before reaching this point.
        for (const row of rows) {
            if (row.moving || (dirty.length && (!projected(row) || overlaps(row, dirty)))) continue;
            hidden.push(row.mesh);
            row.mesh.castShadow = false;
        }
        cleared = true;
    }

    function render(lights, camera) {
        const shadow = light.shadow, c = shadow.camera, m = shadow.map;
        const viewport = shadow.getViewport(0);
        if (!shadowMap.enabled || shadowMap.type !== PCFShadowMap || !shadow.autoUpdate
            || !c.isOrthographicCamera || c.parent || !c.reversedDepth || !m.depthTexture
            || m.samples || m.scissorTest || m.width !== shadow.mapSize.x || m.height !== shadow.mapSize.y
            || viewport.x !== 0 || viewport.y !== 0 || viewport.z !== 1 || viewport.w !== 1
            || renderer.clippingPlanes.length || !renderer.properties.has(m)) {
            return untracked(lights, camera);
        }
        full = map !== m || depth !== m.depthTexture || depthVersion !== depth.version
            || shadowMap.needsUpdate || shadow.needsUpdate || layers !== camera.layers.mask
            || !sun.equals(light.matrixWorld) || !target.equals(light.target.matrixWorld)
            || !projection.equals(c.projectionMatrix) || !view.equals(c.matrixWorldInverse) || !up.equals(c.up);
        layers = camera.layers.mask;
        moved = unsupported = false;
        dirty.length = count = 0;
        scene.traverseVisible(visit);
        if (unsupported) return untracked(lights, camera);
        if (full || count !== rows.length) {
            map = null;
            rows.length = count;
            epoch++;
            const result = draw.call(shadowMap, lights, scene, camera);
            sun.copy(light.matrixWorld);
            target.copy(light.target.matrixWorld);
            up.copy(c.up);
            view.copy(c.matrixWorldInverse);
            projection.copy(c.projectionMatrix);
            clip.multiplyMatrices(projection, view);
            map = shadow.map;
            depth = map.depthTexture;
            depthVersion = depth.version;
            stats.renderedFrames++;
            return result;
        }
        if (!moved) {
            stats.skippedFrames++;
            return;
        }
        cleared = false;
        clear = renderer.clear;
        renderer.clear = clearOldPositions;
        try {
            const result = draw.call(shadowMap, lights, scene, camera);
            if (!cleared) reset();
            else stats.repairedFrames++;
            stats.renderedFrames++;
            return result;
        } catch (error) {
            reset();
            throw error;
        } finally {
            renderer.clear = clear;
            for (const mesh of hidden) mesh.castShadow = true;
            hidden.length = 0;
        }
    }
    return { render, reset };
}
