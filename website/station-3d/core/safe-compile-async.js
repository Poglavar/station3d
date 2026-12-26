// A compileAsync for the engine's renderer that tolerates a material being disposed while its
// shaders link. three.js's own version polls `currentProgram.isReady()` on a timer and throws,
// uncaught, once disposal has cleared that program, and its promise then never settles.

const POLL_MS = 10;

// Replaces renderer.compileAsync with the same contract: compile now, resolve with `scene` once
// every compiled material's program is ready. A material whose program is gone (disposed, or
// recompiled away) has nothing left to wait for, so it counts as finished. `schedule` is
// injectable for tests.
export function installSafeCompileAsync(renderer, { schedule = (run, ms) => setTimeout(run, ms) } = {}) {
    if (!renderer || typeof renderer.compile !== 'function') return renderer;
    renderer.compileAsync = function compileAsync(scene, camera, targetScene = null) {
        const materials = renderer.compile(scene, camera, targetScene);
        return new Promise((resolve, reject) => {
            const check = () => {
                try {
                    for (const material of materials) {
                        const program = renderer.properties.get(material)?.currentProgram;
                        if (!program || program.isReady()) materials.delete(material);
                    }
                } catch (error) {
                    reject(error);
                    return;
                }
                if (materials.size === 0) resolve(scene);
                // A program on a lost context never links: fail, so that callers can
                // try again on the restored one, rather than poll for good.
                else if (renderer.getContext?.()?.isContextLost?.()) reject(new Error('WebGL context lost while shaders were linking'));
                else schedule(check, POLL_MS);
            };
            // Without the non-blocking status extension, give the driver a moment first, as three.js does.
            if (renderer.extensions?.get?.('KHR_parallel_shader_compile') != null) check();
            else schedule(check, POLL_MS);
        });
    };
    return renderer;
}
