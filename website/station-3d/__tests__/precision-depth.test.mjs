import test from 'node:test';
import assert from 'node:assert/strict';
import { Frustum, OrthographicCamera, PerspectiveCamera, ShaderLib, Vector3 } from 'three';
import { applyFacadeDepth, applyMeshDepthLift } from '../core/mesh-depth.js';
import { isProjectedPointVisible, prepareDepthCamera, supportsPreciseReverseDepth } from '../core/precision-depth.js';

// Model the fresh three-pixel drawing buffer, including quantization and
// rejection of a tie. Extension support is identical in both configurations.
function context(encode) {
    let paint, value, depth;
    const colour = new Uint8Array(12);
    const clip = {
        LOWER_LEFT_EXT: 0, ZERO_TO_ONE_EXT: 1, NEGATIVE_ONE_TO_ONE_EXT: 2,
        clipControlEXT(_origin, mode) { gl.clip = mode; },
    };
    const gl = {
        GREATER: 516, LESS: 513, drawingBufferWidth: 3, drawingBufferHeight: 1,
        getContextAttributes: () => ({ depth: true }),
        getExtension: name => name === 'EXT_clip_control' ? clip : null,
        createProgram: () => ({}), createShader: () => ({}),
        attachShader() {}, linkProgram() {}, shaderSource() {}, compileShader() {},
        deleteShader() {}, getProgramParameter: () => true,
        deleteProgram() { this.deleted = true; },
        getUniformLocation: (_, name) => name,
        useProgram(p) { this.program = p; },
        enable() { this.enabled = true; }, disable() { this.enabled = false; },
        depthFunc(f) { this.compare = f; },
        clearDepth(d) { this.clearValue = d; },
        clear() { depth = Array(3).fill(this.clearValue); },
        viewport(x, y, w, h) { this.rect = [x, y, w, h]; },
        rect: [0, 0, 3, 1],
        uniform3f(_, r, g, b) { paint = [r * 255, g * 255, b * 255, 255]; },
        uniform1f(_, d) { value = encode(Math.fround(d)); },
        drawArrays() {
            assert.equal(this.clip, clip.ZERO_TO_ONE_EXT);
            assert.equal(this.compare, this.GREATER);
            for (let x = this.rect[0]; x < this.rect[0] + this.rect[2]; x++) {
                if (!this.enabled || value > depth[x]) {
                    depth[x] = value;
                    colour.set(paint, x * 4);
                }
            }
        },
        readPixels(x, y, w, h, _format, _type, out) {
            assert.deepEqual([x, y, w, h], [0, 0, 3, 1]);
            out.set(colour);
        },
    };
    return gl;
}

function assertRestored(gl) {
    assert.equal(gl.compare, gl.LESS);
    assert.equal(gl.clearValue, 1);
    assert.equal(gl.enabled, false);
    assert.deepEqual(gl.rect, [0, 0, 3, 1]);
    assert.equal(gl.clip, 2);
    assert.equal(gl.deleted, true);
    assert.equal(gl.program, null);
}

test('only a working high precision drawing buffer qualifies for reversed depth', () => {
    for (const [encode, expected] of [
        [Math.fround, true], [v => Math.round(v * 0xffffff) / 0xffffff, false],
    ]) {
        const gl = context(encode);
        assert.equal(supportsPreciseReverseDepth(gl), expected);
        assertRestored(gl);
    }
});

test('incomplete depth support, a failed link and a blank readback keep log depth', () => {
    assert.equal(supportsPreciseReverseDepth(null), false);
    assert.equal(supportsPreciseReverseDepth({ getExtension: () => null }), false);
    for (const patch of [{ getProgramParameter: () => false }, { readPixels() {} }]) {
        const gl = Object.assign(context(Math.fround), patch);
        assert.equal(supportsPreciseReverseDepth(gl), false);
        assertRestored(gl);
    }
});

test('first colour and shadow frusta stay aligned with clipping planes', () => {
    for (const camera of [
        new PerspectiveCamera(60, 1.5, 0.5, 2000),
        new OrthographicCamera(-100, 100, 100, -100, 0.5, 1600),
    ]) {
        const original = camera.projectionMatrix.clone();
        prepareDepthCamera(camera, { capabilities: { reversedDepthBuffer: false } });
        assert.ok(camera.projectionMatrix.equals(original));
        prepareDepthCamera(camera, { capabilities: { reversedDepthBuffer: true } });
        const frustum = new Frustum().setFromProjectionMatrix(camera.projectionMatrix,
            camera.coordinateSystem, camera.reversedDepth);
        assert.ok(new Vector3(0, 0, -camera.near).project(camera).z > 0.99999);
        assert.ok(Math.abs(new Vector3(0, 0, -camera.far).project(camera).z) < 1e-10);
        for (const z of [0.2, 1, 200, camera.far - 1, camera.far + 1]) {
            const point = new Vector3(0, 0, -z);
            assert.equal(frustum.containsPoint(point), z > camera.near && z < camera.far);
            assert.ok(point.clone().project(camera).unproject(camera).distanceTo(point) < 1e-8);
        }
    }
});

test('points behind the eye and outside the frustum stay off screen on both paths', () => {
    const camera = new PerspectiveCamera(60, 1, 0.5, 2000);
    for (const reversedDepthBuffer of [false, true]) {
        prepareDepthCamera(camera, { capabilities: { reversedDepthBuffer } });
        for (const [x, z, expected] of [[0, 1, false], [0, -0.1, false], [0, -20, true],
            [20, -1, false], [0, -2100, false]]) {
            const point = new Vector3(x, 0, z).project(camera);
            assert.equal(isProjectedPointVisible(point, camera), expected);
        }
    }
});

test('native depth keeps signed model lifts and the extra close-window separation', () => {
    const lifted = { ...ShaderLib.standard, reversedDepthBuffer: true };
    applyMeshDepthLift(lifted);
    assert.match(lifted.vertexShader, /gl_Position.z \+= d \* depthLift \/ max\(gl_Position.w - depthLift, d\)/);
    assert.equal(lifted.fragmentShader, ShaderLib.standard.fragmentShader);
    for (const close of [false, true]) {
        const shader = { ...ShaderLib.standard, reversedDepthBuffer: true };
        applyFacadeDepth(shader, close);
        assert.ok(shader.fragmentShader.includes('gl_FragDepth += projectionMatrix[3].z * liftM'));
        assert.ok(shader.fragmentShader.includes(`max(slopeM, 0.002) + ${close ? '0.002' : '0.0'};`));
    }
    const camera = new PerspectiveCamera(60, 1.5, 0.5, 2000);
    prepareDepthCamera(camera, { capabilities: { reversedDepthBuffer: true } });
    const d = camera.projectionMatrix.elements[14];
    for (const distance of [1, 100, 900, 1900]) {
        const base = new Vector3(0, 0, -distance).project(camera).z;
        for (const lift of [-0.012, -0.001, 0.001, 0.012]) {
            const depth = base + d * lift / ((distance - lift) * distance);
            const projected = new Vector3(0, 0, -distance + lift).project(camera).z;
            assert.equal(Math.fround(depth), Math.fround(projected));
            assert.equal(Math.sign(Math.fround(depth) - Math.fround(base)), Math.sign(lift));
        }
    }
});
