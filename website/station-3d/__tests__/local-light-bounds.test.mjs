import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import * as THREE from 'three';
import { useDirectionalLightBounds, useLocalLightBounds } from '../core/local-light-bounds.js';
import { createPassageSlabs, PASSAGE_SLICES } from '../core/passage-slabs.js';
import { bindRenderOriginShader } from '../core/render-origin.js';

test('physical lighting uses existing view-space light ranges and preserves the exact point loop', () => {
    const chunks = { ...THREE.ShaderChunk };
    const original = chunks.lights_fragment_begin;
    useLocalLightBounds(chunks);
    const patched = chunks.lights_fragment_begin;
    const start = original.indexOf('PointLight pointLight;');
    const end = original.indexOf('#pragma unroll_loop_end', start) + '#pragma unroll_loop_end'.length;
    assert.ok(patched.includes(original.slice(start, end)));
    assert.match(patched, /defined\( STANDARD \) && NUM_POINT_LIGHTS > 1/);
    assert.match(patched, /unlimited = unlimited \|\| pointLights\[ i \].distance <= 0.0/);
    assert.match(patched, /min\( reachMin, pointLights\[ i \].position - pointLights\[ i \].distance \)/);
    assert.match(patched, /max\( reachMax, pointLights\[ i \].position \+ pointLights\[ i \].distance \)/);
    assert.match(patched, /if \( unlimited \|\| .*greaterThanEqual\( geometryPosition, reachMin - 0.01 .*\n.*lessThanEqual\( geometryPosition, reachMax \+ 0.01/);
    assert.ok(patched.indexOf('if ( unlimited') < patched.indexOf('getPointLightInfo('));
    assert.equal(patched.match(/#pragma unroll_loop_start/g).length,
        original.match(/#pragma unroll_loop_start/g).length + 1);
    useLocalLightBounds(chunks);
    assert.equal(chunks.lights_fragment_begin, patched);
});

test('spotlight visibility gates only direct shading after cookie and shadow lookups', () => {
    const chunks = { ...THREE.ShaderChunk };
    useLocalLightBounds(chunks);
    const source = chunks.lights_fragment_begin;
    const guard = source.indexOf('if (directLight.visible)');
    assert.ok(guard > source.indexOf('spotLightMap[ SPOT_LIGHT_MAP_INDEX ]'));
    assert.ok(guard > source.indexOf('getShadow( spotShadowMap'));
    assert.match(source.slice(guard), /^if \(directLight.visible\)\s*#endif\s*RE_Direct\(/);
    assert.equal(source.slice(source.indexOf('DirectionalLight directionalLight;')),
        THREE.ShaderChunk.lights_fragment_begin.slice(THREE.ShaderChunk.lights_fragment_begin.indexOf('DirectionalLight directionalLight;')));
});

test('only unshadowed standard lights share a loop with a padded, finite distance guard', () => {
    const chunks = { ...THREE.ShaderChunk };
    const standard = chunks.lights_fragment_begin;
    useLocalLightBounds(chunks);
    const start = chunks.lights_fragment_begin.indexOf(
        '#if defined( STANDARD ) && NUM_POINT_LIGHTS > 1 && NUM_POINT_LIGHT_SHADOWS == 0');
    assert.ok(start > chunks.lights_fragment_begin.indexOf('if ( unlimited'));
    const loop = chunks.lights_fragment_begin.slice(start, chunks.lights_fragment_begin.indexOf('#else', start));
    assert.match(loop, /localLight < NUM_POINT_LIGHTS; \+\+localLight/);
    assert.doesNotMatch(loop, /getPointShadow|#pragma unroll/);
    assert.match(loop, /pointLight.distance \* 1.00001 \+ 0.01/);
    assert.match(loop, /pointLight.distance > 0.0 && dot\( ray, ray \) > reach \* reach \) continue;/);
    const direct = standard.match(/RE_Direct\( directLight,[^;]*;/)[0];
    assert.ok(loop.includes('getPointLightInfo( pointLight, geometryPosition, directLight );'));
    assert.ok(loop.includes('if ( directLight.visible ) ' + direct));
    const fallback = chunks.lights_fragment_begin.slice(start + loop.length);
    assert.match(fallback, /^#else\s+PointLight pointLight;/);
    assert.match(fallback, /getPointShadow\( pointShadowMap\[ i \]/);
});

test('missing or unfamiliar lighting chunks stay untouched', () => {
    for (const source of [undefined, '', 'PointLight pointLight;', THREE.ShaderChunk.lights_fragment_begin.replace('getSpotLightInfo(', 'changed(')]) {
        const chunks = { lights_fragment_begin: source };
        useLocalLightBounds(chunks);
        assert.equal(chunks.lights_fragment_begin, source);
    }
});

test('only standard single-normal materials skip zero directional irradiance inside the unrolled loop', () => {
    const chunks = { ...THREE.ShaderChunk };
    const original = chunks.lights_fragment_begin;
    useDirectionalLightBounds(chunks);
    const patched = chunks.lights_fragment_begin;
    const start = patched.indexOf('getDirectionalLightInfo(');
    const end = patched.indexOf('#pragma unroll_loop_end', start);
    const sun = patched.slice(start, end);
    const facing = sun.indexOf('if ( dot( geometryNormal, directLight.direction ) > 0.0 ) {');
    const shadow = sun.indexOf('getShadow( directionalShadowMap');
    const lit = sun.indexOf('if ( directLight.color != vec3( 0.0 ) )');
    assert.ok(0 < facing && facing < shadow && shadow < lit && lit < sun.indexOf('RE_Direct('));
    const guards = sun.match(/#if defined\( STANDARD \) && ! defined\( PHYSICAL \) && ! defined\( USE_CLEARCOAT \)/g);
    assert.equal(guards.length, 3);
    const compact = s => s.replace(/\s+/g, ' ');
    assert.equal(compact(patched.replace(/#if defined\( STANDARD \)[^\n]*\n[^\n]*\n#endif/g, '')), compact(original));
    useLocalLightBounds(chunks);
    const both = chunks.lights_fragment_begin;
    useDirectionalLightBounds(chunks);
    assert.equal(chunks.lights_fragment_begin, both);
    assert.ok(both.includes(sun));
    assert.ok(both.includes('getPointLightInfo( pointLight, geometryPosition, directLight );'));
});

test('unknown directional light layouts stay intact', () => {
    const original = THREE.ShaderChunk.lights_fragment_begin;
    for (const source of [undefined, '', original.replace('directionalShadowMap[ i ]', 'custom'),
        original.replace('getDirectionalLightInfo', 'custom'), original.replaceAll('RE_Direct(', 'custom(')]) {
        const chunks = { lights_fragment_begin: source };
        useDirectionalLightBounds(chunks);
        assert.equal(chunks.lights_fragment_begin, source);
    }
});

test('unlit passage patches compute their own world position when shadows and environment maps are absent', () => {
    const source = readFileSync(new URL('../world/buildings.js', import.meta.url), 'utf8');
    const patch = source.slice(source.indexOf('function ensurePassageDiscardMaterial('),
        source.indexOf('function getPassageMaterialVariant('));
    const mat = new THREE.MeshBasicMaterial();
    vm.runInNewContext(patch + '\nensurePassageDiscardMaterial(mat);', {
        mat, PASSAGE_DISCARD_ENABLED: true, MAX_PASSAGE_VOLUMES: 24, PASSAGE_SLICES,
        bindRenderOriginShader, passageMaterials: new Set(), passageShaderState: { count: 0 },
        passageSlabs: createPassageSlabs(), passageCentersHalfWidth: [], passageRightsHalfHeight: [],
        passageAlongsHalfDepth: [],
    });
    const shader = { ...THREE.ShaderLib.basic, uniforms: {} };
    mat.onBeforeCompile(shader);
    assert.doesNotMatch(shader.vertexShader, /vPassageWorldPosition = worldPosition/);
    assert.match(shader.vertexShader, /vec4 passagePosition = vec4\(transformed, 1.0\);[\s\S]*batchingMatrix \* passagePosition[\s\S]*instanceMatrix \* passagePosition[\s\S]*vPassageWorldPosition = \(modelMatrix \* passagePosition\).xyz;/);
    assert.ok(shader.fragmentShader.includes('passageAbsoluteWorldPosition.xz += uRenderOriginXZ;'));
    mat.dispose();
});
