import { Box3, DoubleSide, LessEqualDepth, Matrix4, NormalBlending } from 'three';
import { collectWallTriangles, intersectsOpening } from './wall-openings.js';
import { createWallCoverage, WALL_LIMIT_M } from './wall-coverage.js';

const wallSources = new WeakMap();
const MAX_BUILD_TRIANGLES = 4096;
const MAX_VIEW_TRIANGLES = 8192;

// Only the wall factory knows that this material has no hidden apertures
// besides the live passage and excavation cuts. Do not infer this from an
// object's name, a closed outline or the opacity of a glass material.
export function registerOccludingWall(mesh, openings) {
    wallSources.set(mesh, {
        material: mesh.material, compile: mesh.material.onBeforeCompile, openings,
    });
}

function opaque(material) {
    return material.isMeshStandardMaterial && material.visible && material.depthWrite
        && material.depthTest && material.depthFunc === LessEqualDepth
        && material.colorWrite && !material.stencilWrite && !material.transparent
        && material.blending === NormalBlending && !material.displacementMap
        && !material.clippingPlanes?.length && !material.wireframe && !material.transmission;
}

function usableWall(item, source, scene) {
    const { material: m, object, geometry: g } = item;
    const p = g.attributes.position;
    return p && m === source.material && m.onBeforeCompile === source.compile && opaque(m)
        && !m.alphaTest && !m.alphaHash && !m.alphaToCoverage && m.side === DoubleSide
        && !m.userData.plannerSurfaceCutoutMode && !m.userData.__station3dCompilePatch
        && (!m.polygonOffset || (m.polygonOffsetFactor === 1 && m.polygonOffsetUnits === 1))
        && !g.index && !g.attributes.depthLift && !item.group && !g.drawRange.start
        && g.drawRange.count >= p.count && p.itemSize === 3 && !p.normalized
        && !p.isInterleavedBufferAttribute && p.array instanceof Float32Array
        && p.count % 3 === 0 && !object.isInstancedMesh && !object.morphTargetInfluences
        && object.matrixWorld.equals(scene.matrixWorld);
}

// The nearest passages are sorted again every few metres. A different
// order, a rebuilt road mask or a distant opening does not change the
// intact triangles here. Compare only the padded boxes touching this wall.
function gapOrder(a, b) {
    return a.minX - b.minX || a.maxX - b.maxX || a.minZ - b.minZ || a.maxZ - b.maxZ
        || a.minY - b.minY || a.maxY - b.maxY;
}

function sameGaps(a, b) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
        const x = a[i], y = b[i];
        if (x.minX !== y.minX || x.maxX !== y.maxX || x.minY !== y.minY
            || x.maxY !== y.maxY || x.minZ !== y.minZ || x.maxZ !== y.maxZ) return false;
    }
    return true;
}

function prepare(position, box, openings, previous) {
    const lo = box.min, hi = box.max;
    const gaps = openings.filter(gap =>
        intersectsOpening(gap, lo.x, lo.y, lo.z, hi.x, hi.y, hi.z));
    if (gaps.length > 1) gaps.sort(gapOrder);
    if (previous?.version === position.version && previous.array === position.array
        && sameGaps(gaps, previous.gaps)) {
        previous.openings = openings;
        return previous;
    }
    return {
        version: position.version, array: position.array, openings, gaps,
        cursor: 0, triangles: [],
    };
}

export function createWallOcclusion() {
    const coverage = createWallCoverage();
    const projection = new Matrix4(), local = new Matrix4();
    const prepared = new WeakMap(), instances = new WeakMap();
    const eye = new Box3();
    let remainingInstances;

    function instanceBox(object) {
        const attribute = object.instanceMatrix;
        const saved = instances.get(object);
        if (saved?.attribute === attribute && saved.version === attribute.version
            && saved.count === object.count && saved.geometry === object.geometry) return object.boundingBox;
        if (object.count > remainingInstances) return null;
        remainingInstances -= object.count;
        object.computeBoundingBox();
        instances.set(object, { attribute, version: attribute.version, count: object.count, geometry: object.geometry });
        return object.boundingBox;
    }

    function hidden(item) {
        const { object, material, geometry } = item;
        if (!object.frustumCulled || item.group || object.isSkinnedMesh || object.morphTargetInfluences
            || material.polygonOffset || !opaque(material) || geometry.attributes.depthLift) return false;
        let box;
        if (object.isInstancedMesh && object.userData.staticWallOcclusionTarget) {
            box = instanceBox(object);
        } else if (object.userData.overtureAggregate && !object.isInstancedMesh) {
            box = geometry.boundingBox;
        }
        if (!box || box.isEmpty()) return false;
        local.multiplyMatrices(projection, object.matrixWorld);
        return coverage.coversBox(local.elements, box.min, box.max);
    }

    return function trimOpaque(opaqueItems, scene, camera, width, height) {
        if (!camera.isPerspectiveCamera || camera.isArrayCamera || scene.overrideMaterial
            || camera.far < WALL_LIMIT_M + 10 || camera.near < 0.1
            || width < 128 || height < 128 || !opaqueItems.length) return 0;
        coverage.reset(width, height, camera.near);
        projection.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
        local.multiplyMatrices(projection, scene.matrixWorld);
        const eyeWorld = camera.matrixWorld.elements, origin = scene.matrixWorld.elements;
        eye.min.set(eyeWorld[12] - origin[12], eyeWorld[13] - origin[13], eyeWorld[14] - origin[14]);
        eye.max.copy(eye.min);
        eye.expandByScalar(WALL_LIMIT_M * 1.5);
        let budget = MAX_BUILD_TRIANGLES, remaining = MAX_VIEW_TRIANGLES;
        for (let i = 0; i < opaqueItems.length && remaining; i++) {
            const item = opaqueItems[i];
            const source = wallSources.get(item.object);
            if (!source || !usableWall(item, source, scene)) continue;
            const box = item.geometry.boundingBox;
            if (!box || !eye.intersectsBox(box)) continue;
            const openings = source.openings();
            if (!openings) continue;
            const position = item.geometry.attributes.position;
            let state = prepared.get(position);
            if (state?.version !== position.version || state.array !== position.array || state.openings !== openings) {
                if (!budget) continue;
                state = prepare(position, box, openings, state);
                prepared.set(position, state);
            }
            const { triangles, array, cursor } = state;
            const used = triangles.length / 9;
            if (budget > 0 && cursor < array.length && used < MAX_VIEW_TRIANGLES) {
                const end = Math.min(array.length, cursor + budget * 9);
                // Bound input and output separately. A wall crossing a long
                // passage can yield many smaller, intact subtriangles.
                const limit = 9 * Math.min(MAX_VIEW_TRIANGLES, used + budget);
                state.cursor = collectWallTriangles(triangles, state.gaps, array, cursor, end, limit);
                budget = Math.max(0, budget - Math.max((state.cursor - cursor) / 9, triangles.length / 9 - used));
            }
            const end = Math.min(triangles.length, remaining * 9);
            for (let k = 0; k < end; k += 9) {
                if (coverage.projectTriangle(local.elements, triangles, k, end)) k += 9;
            }
            remaining -= end / 9;
        }
        if (!coverage.hasCoverage()) return 0;
        // Keep draw order and the list's reusable render items. The scene,
        // visibility flags, owner ranges and shadow lists remain untouched.
        remainingInstances = 2048;
        let write = 0;
        for (let i = 0; i < opaqueItems.length; i++) {
            const item = opaqueItems[i];
            if (!hidden(item)) opaqueItems[write++] = item;
        }
        const removed = opaqueItems.length - write;
        opaqueItems.length = write;
        return removed;
    };
}

// Three obtains a per-scene, per-nesting-level list before projecting the
// scene, then calls the shadow pass before submitting the colour list. Use
// that exact list, never a guessed nesting level or the previous frame.
// Other cameras, prewarm passes, offscreen targets and XR keep normal draws.
export function installWallOcclusion(renderer, scene, camera) {
    const lists = renderer.renderLists, shadows = renderer.shadowMap;
    if (!lists?.get || !shadows?.render) return null;
    const get = lists.get, render = shadows.render, trim = createWallOcclusion();
    let pending = null, active = true;
    const viewList = function (target, depth) {
        const list = get.call(this, target, depth);
        pending = target === scene ? list : null;
        return list;
    };
    const submitView = function (lights, target, view) {
        const list = pending;
        pending = null;
        if (active && list?.opaque && target === scene && view === camera && !renderer.xr?.isPresenting
            && !renderer.getRenderTarget() && !renderer.clippingPlanes?.length) {
            const canvas = renderer.domElement;
            trim(list.opaque, scene, camera, canvas.width, canvas.height);
        }
        return render.call(this, lights, target, view);
    };
    lists.get = viewList;
    shadows.render = submitView;
    return () => {
        active = false;
        pending = null;
        if (lists.get === viewList) lists.get = get;
        if (shadows.render === submitView) shadows.render = render;
    };
}
