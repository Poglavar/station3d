import { BackSide, BoxGeometry, Mesh, MeshDepthMaterial } from 'three';
import { discoverBindings } from './shader-bindings.js';

// The opaque startup curtain hides the main scene, but construction queues
// still need every animation-frame turn. Skip only the expensive main render;
// the frame loop and all before-render hooks continue at display cadence.

export function shouldRenderWorldFrame({ worldBuilding, canvasWidth, canvasHeight } = {}) {
    return worldBuilding !== true
        && Number(canvasWidth) > 0
        && Number(canvasHeight) > 0;
}

// A hidden display or a detailed vehicle can already belong to the scene
// well before it enters the colour pass. Hint only those small subtrees.
// An unsupported driver or a detached group never waits on these hints.
const upcoming = new WeakMap();
export function prepareOnApproach(scene, root) {
    if (!scene?.isScene || !root?.isObject3D) return;
    let roots = upcoming.get(scene);
    if (!roots) upcoming.set(scene, roots = new Set());
    if (roots.size < 8) roots.add(root);
}

// With the curtain up there is no colour pass to start linking programs.
// Issue a few real material variants at a time against the live lights and
// environment. Three defers checking a link and resolving its bindings until
// first use. After reveal, consider only explicit approach hints.
export function createLoadingShaderPrep(getSunTarget = null) {
    const seen = new WeakMap();
    const queued = new WeakSet(), pending = new Set();
    let activeRenderer, caster;
    let disposed = false;
    let nextScan = 0;
    function queueBindings(renderer, material) {
        if (pending.size >= 32) return;
        const program = renderer.properties?.get(material)?.currentProgram;
        if (!program?.program || !program.isReady || queued.has(program)) return;
        queued.add(program);
        pending.add(program);
    }

    function releaseCaster() {
        caster?.material.dispose();
        caster?.geometry.dispose();
        caster = null;
    }

    function prepare(renderer, scene, camera, now, building = true) {
        if (disposed || !scene?.isScene) return;
        const roots = upcoming.get(scene);
        if (activeRenderer !== renderer) {
            releaseCaster();
            activeRenderer = renderer;
            pending.clear();
        }
        const target = !building && !caster && renderer.shadowMap?.enabled && !renderer.xr?.isPresenting
            && getSunTarget?.();
        if (!building && !target && !roots?.size && !pending.size) return;
        if (!renderer.extensions?.has('KHR_parallel_shader_compile')) {
            upcoming.delete(scene);
            pending.clear();
            return;
        }
        if (renderer.getRenderTarget()) return;
        // Only a completed link is safe to inspect. Resolve one program
        // per frame, even when several materials share it. A disposed
        // material can have released the last reference in the meantime.
        if (pending.size) {
            const program = pending.values().next().value;
            pending.delete(program);
            if (program.program) {
                if (!program.isReady()) pending.add(program);
                else discoverBindings(renderer, program, true, 'upcoming material');
            }
        }
        if (target) {
            // Double-sided walls, batches and instances have separate shadow
            // programs. The first plain front-sided prop can appear blocks
            // later. Link its back-face caster once, borrowing the existing
            // target's colour space and the live lights. The shadow pass
            // supplies no scene fog. Compile only, never draw or clear.
            caster = new Mesh(new BoxGeometry(), new MeshDepthMaterial({ side: BackSide }));
            try {
                renderer.setRenderTarget(target);
                renderer.compile(caster, camera, {
                    traverseVisible(visit) { scene.traverseVisible(visit); },
                });
            } finally {
                renderer.setRenderTarget(null);
            }
            queueBindings(renderer, caster.material);
            return;
        }
        if (now < nextScan || (!building && !roots?.size)) return;
        const batch = [];
        const limit = building ? 8 : 2;
        const consider = object => {
            if (batch.length >= limit || !object.material || !object.layers.test(camera.layers)) return;
            if (!(object.isMesh || object.isLine || object.isSprite || object.isPoints)) return;
            // Avoid warming a whole atlas of sub-materials as a single job.
            if (Array.isArray(object.material)) return;
            const variant = object.isBatchedMesh ? 4 : object.isInstancedMesh ? 2 : 1;
            const prepared = seen.get(object.material) || 0;
            if (prepared & variant) return;
            seen.set(object.material, prepared | variant);
            batch.push(object);
        };
        if (roots?.size) {
            const root = roots.values().next().value;
            let parent = root;
            while (parent && parent !== scene) parent = parent.parent;
            if (parent) root.traverse(consider);
            if (batch.length < limit) roots.delete(root);
        }
        const hinted = batch.length;
        if (building) scene.traverseVisible(consider);
        nextScan = now + (roots?.size || batch.length === limit ? 32 : 120);
        if (!batch.length) return;
        // A traversal view borrows the objects without reparenting them.
        // The target scene already supplies all lights exactly once.
        renderer.compile({
            traverseVisible() {},
            traverse(visit) { batch.forEach(visit); },
        }, camera, scene);
        // Explicit hints can stay invisible for minutes. Leaving even the
        // first uniform lookup until entry can stall a complete frame.
        for (let i = 0; i < hinted; i++) queueBindings(renderer, batch[i].material);
    }
    prepare.dispose = () => {
        disposed = true;
        pending.clear();
        releaseCaster();
    };
    return prepare;
}
