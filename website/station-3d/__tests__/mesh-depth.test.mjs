import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ShaderChunk, ShaderLib } from 'three';
import { createGeometryBatcher } from '../core/geometry-batch.js';
import { applyMeshDepthLift, depthLiftSteps, useCoveredDepthSamples } from '../core/mesh-depth.js';

function expand(runs, count = 3) {
    const steps = depthLiftSteps(runs, count);
    let step;
    do { step = steps.next(); } while (!step.done);
    return step.value;
}

test('one depth per triangle survives batching and owner eviction', () => {
    const batch = createGeometryBatcher();
    const position = new Float32Array(27);
    const a = expand([[0, 1, 1.5], [2, 1, -2]]);
    const b = expand([[1, 2, 4]]);
    assert.deepEqual(a, Float32Array.from([0.0015, 0.0015, 0.0015, 0, 0, 0, -0.002, -0.002, -0.002]));
    batch.addPart('wall', 'a', { attributes: { position, depthLift: a } });
    batch.addPart('wall', 'b', { attributes: { position, depthLift: b } });
    assert.deepEqual(batch.assemble('wall').attributes.depthLift, Float32Array.from([...a, ...b]));
    batch.removeOwner('wall', 'a');
    assert.deepEqual(batch.assemble('wall').attributes.depthLift, b);
});

test('ordinary parts pay no attribute cost and corrupt or overlapping runs fail closed', () => {
    assert.equal(expand(undefined), null);
    assert.equal(expand([]), null);
    for (const runs of [[[2, 2, 1]], [[-1, 1, 0]], [[0, 2, 1], [1, 1, -1]], [[0, 1, 13]],
        [[0, 1, NaN]], [[0, 0, 1]], [[0.5, 1, 2]], [[0, 1]], [null]]) {
        assert.throws(() => expand(runs), /depth lift/);
    }
});

test('log depth interpolates on covered samples and only offsets the depth varying', () => {
    const chunks = { ...ShaderChunk };
    useCoveredDepthSamples(chunks);
    useCoveredDepthSamples(chunks);
    for (const stage of ['vertex', 'fragment']) {
        assert.match(chunks['logdepthbuf_pars_' + stage], /^\s*centroid varying float vFragDepth;/m);
    }
    const shader = { ...ShaderLib.standard };
    applyMeshDepthLift(shader);
    assert.match(shader.vertexShader, /#include <logdepthbuf_vertex>[\s\S]*vFragDepth -= depthLift;/);
    assert.equal(shader.fragmentShader, ShaderLib.standard.fragmentShader);
    assert.equal(shader.vertexShader.match(/depthLift/g).length, 2);
    assert.ok(901 * Math.log(2001) / (2 ** 24 - 1) < 0.00041);
});
