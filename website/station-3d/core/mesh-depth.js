// MSAA can place the pixel centre outside a covered triangle. Extrapolating
// the logarithmic depth there stipples edges against the neighbouring face.
// Both stages must agree on the interpolation qualifier.
export function useCoveredDepthSamples(chunks) {
    for (const stage of ['vertex', 'fragment']) {
        const key = 'logdepthbuf_pars_' + stage;
        chunks[key] = chunks[key].replace(
            /^([ \t]*)varying float vFragDepth;/m, '$1centroid varying float vFragDepth;',
        );
    }
}

// Only the depth varying changes. Preserve gl_Position, clipping, picking,
// shadow maps, pedestrian support, flat normals and shared model edges.
export function applyMeshDepthLift(shader) {
    shader.vertexShader = 'attribute float depthLift;\n' + shader.vertexShader.replace(
        '#include <logdepthbuf_vertex>',
        `#include <logdepthbuf_vertex>
        #ifdef USE_LOGARITHMIC_DEPTH_BUFFER
            vFragDepth -= depthLift;
        #endif`,
    );
}

// Polygon offset cannot reliably order surfaces when the shader writes
// logarithmic depth. At a shared diagonal the MSAA centroids on a clipped
// opening and its wall can differ by a pixel. Allow one pixel of depth
// slope, capped at 4 cm to avoid pulling windows through nearby geometry.
// Close detail gets a further 2 mm. No geometry or shadow map is moved.
export function applyFacadeDepth(shader, close = false) {
    shader.fragmentShader = shader.fragmentShader.replace(
        '#include <logdepthbuf_fragment>',
        `#include <logdepthbuf_fragment>
        #ifdef USE_LOGARITHMIC_DEPTH_BUFFER
            float slopeM = min(fwidth(vFragDepth), 0.04);
            float liftM = max(slopeM, 0.002) + ${close ? '0.002' : '0.0'};
            // Derivative of log2(depth) * logDepthBufFC / 2.
            if (vIsPerspective != 0.0) {
                gl_FragDepth -= max(0.0000005, 0.72134752 * logDepthBufFC * liftM / vFragDepth);
            }
        #endif`,
    );
}

// Runs address the expanded, ordered triangle stream in one material part.
// Require disjoint ranges to keep expansion bounded by the geometry size.
export function* depthLiftSteps(runs, triangleCount) {
    if (runs == null) return null;
    if (!Array.isArray(runs) || runs.length > triangleCount) throw Error('Invalid depth lift runs');
    if (!runs.length) return null;
    const values = new Float32Array(triangleCount * 3);
    let end = 0;
    for (let i = 0; i < runs.length; i++) {
        const run = runs[i];
        if (!Array.isArray(run) || run.length !== 3) throw Error('Invalid depth lift run');
        const [start, count, mm] = run;
        if (!Number.isInteger(start) || start < end || !Number.isInteger(count) || count <= 0
            || start + count > triangleCount || !Number.isFinite(mm) || Math.abs(mm) > 12) {
            throw Error('Invalid triangle depth lift');
        }
        end = start + count;
        values.fill(mm / 1000, start * 3, end * 3);
        if ((i + 1) % 128 === 0) yield 'landmark-depth';
    }
    return values;
}
