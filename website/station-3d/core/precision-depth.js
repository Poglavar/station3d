// A 24-bit fixed-point buffer cannot separate millimetre details down a long
// street. Reversing the projection only helps when small values actually have
// finer spacing. Some default framebuffers report 24 normalized bits even
// when the driver stores floating point depth. Test the actual drawing buffer,
// including its MSAA configuration, before Three takes ownership of it.
//
// With near = 0.5 and far = 2000, a difference of 2^-33 in reversed depth
// is about 0.23 mm at 1 km. Both test values round to the same fixed-point
// depth. A strictly greater depth must pass, equal and smaller ones must fail.
const reference = 2 ** -11;
const separation = 2 ** -33;

const vertex = `#version 300 es
uniform highp float depth;
void main() {
    vec2 p = gl_VertexID == 0 ? vec2(-1., -1.) :
             gl_VertexID == 1 ? vec2(3., -1.) : vec2(-1., 3.);
    gl_Position = vec4(p, depth, 1.);
}`;
const fragment = `#version 300 es
precision highp float;
uniform vec3 paint;
out vec4 colour;
void main() { colour = vec4(paint, 1.); }`;

// Only called on a fresh context. Restore all changed defaults, including
// the clip convention, even on a failed shader or an inconclusive readback.
export function supportsPreciseReverseDepth(gl) {
    const clip = gl?.getExtension('EXT_clip_control');
    if (!clip || !gl.getContextAttributes()?.depth || gl.drawingBufferWidth < 3) return false;
    const program = gl.createProgram();
    if (!program) return false;
    try {
        for (const [type, source] of [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]]) {
            const shader = gl.createShader(type);
            if (!shader) return false;
            gl.shaderSource(shader, source);
            gl.compileShader(shader);
            gl.attachShader(program, shader);
            gl.deleteShader(shader);
        }
        gl.linkProgram(program);
        if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return false;
        const depth = gl.getUniformLocation(program, 'depth');
        const paint = gl.getUniformLocation(program, 'paint');
        clip.clipControlEXT(clip.LOWER_LEFT_EXT, clip.ZERO_TO_ONE_EXT);
        gl.enable(gl.DEPTH_TEST);
        gl.depthFunc(gl.GREATER);
        gl.clearDepth(0);
        gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
        gl.useProgram(program);
        gl.uniform1f(depth, reference);
        gl.uniform3f(paint, 1, 0, 0);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        gl.uniform3f(paint, 0, 1, 0);
        for (let x = 0; x < 3; x++) {
            gl.viewport(x, 0, 1, 1);
            gl.uniform1f(depth, reference + (x - 1) * separation);
            gl.drawArrays(gl.TRIANGLES, 0, 3);
        }
        const pixels = new Uint8Array(12);
        gl.readPixels(0, 0, 3, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
        return pixels[0] === 255 && pixels[4] === 255 && pixels[9] === 255;
    } finally {
        gl.useProgram(null);
        gl.deleteProgram(program);
        gl.clearDepth(1);
        gl.depthFunc(gl.LESS);
        gl.disable(gl.DEPTH_TEST);
        gl.viewport(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight);
        clip.clipControlEXT(clip.LOWER_LEFT_EXT, clip.NEGATIVE_ONE_TO_ONE_EXT);
    }
}

// WebGL maps the near and far planes to [-1, 1] or [1, 0]. A point behind
// a reversed perspective camera projects to a negative value.
export function isProjectedPointVisible(ndc, camera) {
    return ndc.z >= (camera.reversedDepth ? 0 : -1) && ndc.z <= 1
        && Math.abs(ndc.x) <= 1 && Math.abs(ndc.y) <= 1;
}

// Three normally switches the camera lazily, when it binds the first program.
// The initial frustum and the directional shadow matrix are both used earlier.
export function prepareDepthCamera(camera, renderer) {
    if (!renderer.capabilities?.reversedDepthBuffer) return;
    camera._reversedDepth = true;
    camera.updateProjectionMatrix();
}
