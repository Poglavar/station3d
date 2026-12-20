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
export function createLoadingShaderPrep() {
    const seen = new WeakMap();
    let nextScan = 0;
    return function prepare(renderer, scene, camera, now, building = true) {
        const roots = upcoming.get(scene);
        if ((!building && !roots?.size) || now < nextScan || !scene?.isScene) return;
        if (!renderer.extensions?.has('KHR_parallel_shader_compile')) {
            upcoming.delete(scene);
            return;
        }
        if (renderer.getRenderTarget()) return;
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
        if (building) scene.traverseVisible(consider);
        nextScan = now + (roots?.size || batch.length === limit ? 32 : 120);
        if (!batch.length) return;
        // A traversal view borrows the objects without reparenting them.
        // The target scene already supplies all lights exactly once.
        renderer.compile({
            traverseVisible() {},
            traverse(visit) { batch.forEach(visit); },
        }, camera, scene);
    };
}
