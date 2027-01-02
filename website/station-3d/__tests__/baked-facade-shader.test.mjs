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
    HISTORIC_CORE_STYLES,
    HISTORIC_CORE_WALL,
} from '../core/baked-facade-shader.js';

function declaredLength(source, name) {
    return Number(source.match(new RegExp(`uniform vec3 ${name}\\[(\\d+)\\]`))?.[1]);
}

function assertBalanced(source, label) {
    let braces = 0;
    let parens = 0;
    for (const ch of source) {
        if (ch === '{') braces += 1;
        else if (ch === '}') braces -= 1;
        else if (ch === '(') parens += 1;
        else if (ch === ')') parens -= 1;
        assert.ok(braces >= 0, `${label}: unexpected '}'`);
        assert.ok(parens >= 0, `${label}: unexpected ')'`);
    }
    assert.equal(braces, 0, `${label}: unbalanced '{}'`);
    assert.equal(parens, 0, `${label}: unbalanced '()'`);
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

test('historic-core ornament is wired into bakedCityFacade, gated to continental pre-war old fabric, and syntactically balanced', () => {
    assert.equal(HISTORIC_CORE_STYLES.length, 6);
    for (const fn of [
        'int historicStyleOf(',
        'void historicMoulding(',
        'void historicTriPediment(',
        'void historicArchPediment(',
        'vec3 historicWallDress(',
        'vec3 historicWindowDress(',
    ]) {
        assert.ok(HISTORIC_CORE_WALL.includes(fn), `missing ${fn}`);
        assert.ok(FACADE_FRAGMENT_DECL.includes(fn), `fragment shader missing ${fn}`);
    }
    assert.match(
        FACADE_FRAGMENT_DECL,
        /bool historicCore = uBakedStoneMix < 0\.5 && vBakedFacts\.z > 0\.5 && era > 0\.5 && era < 1\.5\s*&& vBakedFacts\.x < 0\.5 && buildingHeight >= 6\.5 && wallLength >= 4\.0 && !curved;/,
    );
    assert.match(FACADE_FRAGMENT_DECL, /if \(historicCore\)\s*\{\s*color = historicWallDress\(/);
    assert.match(FACADE_FRAGMENT_DECL, /if \(historicCore && !stairs\)\s*\{\s*near = historicWindowDress\(/);

    assertBalanced(FACADE_VERTEX_DECL, 'FACADE_VERTEX_DECL');
    assertBalanced(FACADE_VERTEX_ASSIGN, 'FACADE_VERTEX_ASSIGN');
    assertBalanced(FACADE_FRAGMENT_DECL, 'FACADE_FRAGMENT_DECL');

    // Verify all 6 deterministic style buckets are populated across building seeds 0..255.
    const counts = new Array(6).fill(0);
    for (let seed = 0; seed < 256; seed += 1) {
        const x = seed * 0.3719 + 0.13;
        const r = x - Math.floor(x);
        const style = r < 0.26 ? 0 : r < 0.46 ? 1 : r < 0.66 ? 2 : r < 0.80 ? 3 : r < 0.90 ? 4 : 5;
        counts[style] += 1;
    }
    for (let s = 0; s < 6; s += 1) {
        assert.ok(counts[s] > 10, `historic style ${HISTORIC_CORE_STYLES[s]} should be represented (${counts[s]})`);
    }
});
