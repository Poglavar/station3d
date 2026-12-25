// The facade palettes and the shader's uniform arrays have to agree: a short list leaves black walls.
import assert from 'node:assert/strict';
import test from 'node:test';
import {
    FACADE_ACCENTS,
    FACADE_FRAGMENT_DECL,
    FACADE_FRAMES,
    FACADE_PALETTES,
    FACADE_VERTEX_ASSIGN,
    FACADE_VERTEX_DECL,
} from '../core/baked-facade-shader.js';

function declaredLength(source, name) {
    return Number(source.match(new RegExp(`uniform vec3 ${name}\\[(\\d+)\\]`))?.[1]);
}

test('every facade palette fills its uniform array', () => {
    for (const [name, palette] of Object.entries(FACADE_PALETTES)) {
        assert.equal(palette.walls.length, declaredLength(FACADE_VERTEX_DECL, 'uBakedWalls'), name);
        assert.equal(palette.walls.length, declaredLength(FACADE_FRAGMENT_DECL, 'uBakedWalls'), name);
        assert.equal(palette.shutters.length, declaredLength(FACADE_VERTEX_DECL, 'uBakedShutters'), name);
    }
    assert.equal(FACADE_ACCENTS.length, declaredLength(FACADE_VERTEX_DECL, 'uBakedAccents'));
    assert.equal(FACADE_FRAMES.length, declaredLength(FACADE_VERTEX_DECL, 'uBakedFrames'));
});

test('both shader stages declare the same varyings and the vertex stage writes each one', () => {
    const varyings = source => [...source.matchAll(/^((?:flat )?varying vec4 (\w+));/gm)].map(m => [m[1], m[2]]);
    const vertex = varyings(FACADE_VERTEX_DECL);
    assert.ok(vertex.length > 0);
    assert.deepEqual(varyings(FACADE_FRAGMENT_DECL).map(v => v[0]), vertex.map(v => v[0]));
    for (const [, name] of vertex) assert.match(FACADE_VERTEX_ASSIGN, new RegExp(`\\b${name} = `));
});
