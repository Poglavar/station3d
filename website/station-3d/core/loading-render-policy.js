// The opaque startup curtain hides the main scene, but construction queues
// still need every animation-frame turn. Skip only the expensive main render;
// the frame loop and all before-render hooks continue at display cadence.

export function shouldRenderWorldFrame({ worldBuilding, canvasWidth, canvasHeight } = {}) {
    return worldBuilding !== true
        && Number(canvasWidth) > 0
        && Number(canvasHeight) > 0;
}

// With the curtain up there is no colour pass to start linking programs.
// Issue a few real material variants at a time against the live lights and
// environment. Three defers checking a link and resolving its bindings until
// first use. Never wait for those checks or retain objects across frames:
// construction can replace a tile or close the session at any moment.
export function createLoadingShaderPrep() {
    const seen = new WeakMap();
    let nextScan = 0;
    return function prepare(renderer, scene, camera, now) {
        if (now < nextScan || !renderer.extensions?.has('KHR_parallel_shader_compile')
            || renderer.getRenderTarget() || !scene?.isScene) return;
        const batch = [];
        scene.traverseVisible(object => {
            if (batch.length >= 8 || !object.material || !object.layers.test(camera.layers)) return;
            if (!(object.isMesh || object.isLine || object.isSprite || object.isPoints)) return;
            // Avoid warming a whole atlas of sub-materials as a single job.
            if (Array.isArray(object.material)) return;
            const variant = object.isBatchedMesh ? 4 : object.isInstancedMesh ? 2 : 1;
            const prepared = seen.get(object.material) || 0;
            if (prepared & variant) return;
            seen.set(object.material, prepared | variant);
            batch.push(object);
        });
        nextScan = now + (batch.length === 8 ? 32 : 120);
        if (!batch.length) return;
        // A traversal view borrows the objects without reparenting them.
        // The target scene already supplies all lights exactly once.
        renderer.compile({
            traverseVisible() {},
            traverse(visit) { batch.forEach(visit); },
        }, camera, scene);
    };
}
