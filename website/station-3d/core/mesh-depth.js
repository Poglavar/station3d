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

// The native depth is D / distance - C. A lift L adds D * L / (distance - L)
// to clip Z before the perspective divide. Keep XY and W untouched so even
// lifted parts retain shared screen edges. Bound the divisor at the near plane
// for triangles crossing the eye. Only colour materials carry these lifts.
export function applyMeshDepthLift(shader) {
    if (shader.reversedDepthBuffer) {
        shader.vertexShader = 'attribute float depthLift;\n' + shader.vertexShader.replace(
            '#include <logdepthbuf_vertex>',
            `#include <logdepthbuf_vertex>
            if (isPerspectiveMatrix(projectionMatrix)) {
                float d = projectionMatrix[3].z;
                gl_Position.z += d * depthLift / max(gl_Position.w - depthLift, d);
            }`,
        );
        return;
    }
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
export function applyFacadeDepth(shader, close = false, punched = false) {
    if (shader.reversedDepthBuffer && punched && !close) {
        // The base window atlas has native slope offset and fades out by
        // 750 m. A constant clip-space bias adds 10 ppm of view distance
        // (0.1 mm at 10 m, 7.5 mm at 750 m). It interpolates unchanged
        // even across a clipped triangle, leaving XY, W and the close
        // detail's extra separation intact. Keeping per-sample depth lets
        // the GPU reject hidden openings before shading their fragments.
        shader.vertexShader = shader.vertexShader.replace(
            '#include <logdepthbuf_vertex>',
            `#include <logdepthbuf_vertex>
            if (isPerspectiveMatrix(projectionMatrix)) {
                gl_Position.z += projectionMatrix[3].z * 0.00001;
            }`,
        );
        return;
    }
    if (shader.reversedDepthBuffer) {
        shader.fragmentShader = 'uniform mat4 projectionMatrix;\n' + shader.fragmentShader.replace(
            '#include <logdepthbuf_fragment>',
            `#include <logdepthbuf_fragment>
            float slopeM = min(fwidth(vViewPosition.z), 0.04);
            float liftM = max(slopeM, 0.002) + ${close ? '0.002' : '0.0'};
            float viewDepth = max(vViewPosition.z, 0.05);
            gl_FragDepth = gl_FragCoord.z;
            if (!isOrthographic) {
                gl_FragDepth += projectionMatrix[3].z * liftM / (viewDepth * (viewDepth - liftM));
            }`,
        );
        return;
    }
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
