import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import * as THREE from 'three';
import { applyStatedFinish, packStatedFinish } from '../core/stated-finish.js';
import { statedBuildingSteps } from '../core/stated-building.js';
import { applyMeshDepthLift } from '../core/mesh-depth.js';
import { applyPaneLighting, filterSpecularHighlights, glassProfile, roomLevels } from '../core/window-occupancy.js';
import { statedNightIntensity } from '../core/stated-night-lights.js';
import { createGeometryBatcher, ownerRangeForFace } from '../core/geometry-batch.js';

const source = readFileSync(new URL('../world/buildings.js', import.meta.url), 'utf8');
function load() {
    const context = vm.createContext({
        THREE, glassProfile, statedNightIntensity, applyPaneLighting, filterSpecularHighlights, applyMeshDepthLift,
        applyStatedFinish, packStatedFinish, isNightMode: true, registerShared() {},
        statedBrickTexture: () => new THREE.Texture(), statedMaterialFamilies: new Map(),
    });
    vm.runInContext(source.slice(source.indexOf('function statedTextureConfig('),
        source.indexOf('function createStatedBuildingTask(')), context);
    return context.statedMaterialFamily;
}

test('all supported factors and full-range RGB survive the Float32 path without quantization', () => {
    for (let n = 0; n <= 1000; n++) {
        const rgb = [0, 0x0102ff, 0xfffffe, 0xffffff][n % 4];
        const [hex, factors] = Float32Array.from(packStatedFinish(rgb, n / 1000, (1000 - n) / 1000));
        assert.equal(hex, rgb);
        assert.equal((factors & 1023) / 1000, n / 1000);
        assert.equal((factors >>> 10) / 1000, (1000 - n) / 1000);
    }
    for (const invalid of [-1, 1.1, 0.0001, NaN, Infinity]) {
        assert.equal(packStatedFinish(0, invalid, 1), null);
        assert.equal(packStatedFinish(0, 0, invalid), null);
    }
});

test('different tints and finishes share draws while authored optics and night lights stay separate', () => {
    const family = load();
    const wall = family({ kind: 'solid', color: '102030', roughness: 0.89, metalness: 0.3 });
    const stone = family({ kind: 'stone', color: 'afaaff', roughness: 0.57 });
    assert.equal(wall.material, stone.material);
    assert.deepEqual(wall.finish, packStatedFinish(0x102030, 0.3, 0.89));
    assert.deepEqual(stone.finish, packStatedFinish(0xafaaff, 0.1, 0.57));
    for (const optics of [{ kind: 'metal' }, { env_map_intensity: 0.5 }, { depth_lift_mm: [[0, 1, 2]] }]) {
        assert.notEqual(wall.material, family(optics).material);
    }
    for (const special of [{ kind: 'edgeLight', emissive: 'ff0000' }, { roughness: .11111 },
        { texture: { kind: 'brick' }, color: 'ffee33' }]) {
        const result = family(special);
        assert.equal(result.finish, null);
        assert.ok(result.material.vertexColors);
        if (special.emissive) assert.equal(result.material.emissiveIntensity, statedNightIntensity('edgeLight', true));
        if (special.roughness) assert.equal(result.material.roughness, special.roughness);
        if (special.texture) assert.ok(result.material.map);
    }
});

test('packed glass keeps pane schedules, depth runs and glint filtering in the correct order', () => {
    const family = load();
    const glass = { kind: 'glass', color: 'abcdef', roughness: .01, metalness: .99, depth_lift_mm: [[0, 2, 1]] };
    const home = family(glass), office = family({ ...glass, window_use: 'office' });
    assert.deepEqual(home.finish, packStatedFinish(0xabcdef, 0.78, 0.16));
    assert.equal(home.material, office.material);
    assert.notEqual(home.windowProfile, office.windowProfile);
    for (const reversedDepthBuffer of [true, false]) {
        const shader = { ...THREE.ShaderLib.standard, uniforms: {}, reversedDepthBuffer };
        home.material.onBeforeCompile(shader);
        assert.match(shader.vertexShader, /vStatedFinish = statedFinish/);
        assert.match(shader.vertexShader, /attribute float depthLift/);
        assert.equal(shader.uniforms.uRooms, roomLevels);
        assert.match(shader.fragmentShader, /flat varying vec2 vStatedFinish/);
        assert.match(shader.fragmentShader, /sRGBTransferEOTF/);
        assert.match(shader.fragmentShader, /metalnessFactor = float/);
        assert.match(shader.fragmentShader, /roughnessFactor = float[\s\S]*roughnessFactor = max/);
    }
});

test('compact model normals change only the shading direction and at most half a quantization step per component', () => {
    const a = [0, 0, 4], b = [0.00001, 0.000002, 2], c = [0.000008, 0.000015, 6];
    const geometry = { type: 'MultiPolygon', coordinates: [[[a, b, c, a]], [[a, c, b, a]]] };
    const family = load()({ kind: 'glass', color: 'abcdef', roughness: 0.55 });
    const build = compactNormals => {
        const steps = statedBuildingSteps(geometry, {
            ...family, compactNormals, zMin: 0, anchorLat: 0, anchorLon: 0, liftY: 2, walkable: true,
        });
        let next;
        do { next = steps.next(); } while (!next.done);
        return next.value;
    };
    const full = build(false), compact = build(true);
    assert.deepEqual({ ...compact, normal: null }, { ...full, normal: null });
    assert.ok(compact.normal instanceof Int16Array);
    assert.equal(compact.normal.byteLength * 2, full.normal.byteLength);
    const attr = new THREE.BufferAttribute(compact.normal, 3, true);
    for (let i = 0; i < attr.count; i++) {
        const actual = new THREE.Vector3().fromBufferAttribute(attr, i).toArray();
        actual.forEach((v, j) => assert.ok(Math.abs(v - full.normal[3 * i + j]) <= 0.5 / 32767 + 1e-7));
    }
});

test('a material batch keeps identical triangles, normals, windows, support and per-object ranges', () => {
    const family = load(), batcher = createGeometryBatcher();
    const a = [0,0,2], b = [0,.00001,2], c = [0,.00001,4];
    const geometry = { type: 'MultiPolygon', coordinates: [[[a,b,c,a]]] };
    const options = { zMin: 2, anchorLat: 0, anchorLon: 0, liftY: 3, walkable: true, depthLiftMm: [[0,1,1]] };
    function build(settings) {
        const steps = statedBuildingSteps(geometry, { ...options, ...settings });
        let next;
        do { next = steps.next(); } while (!next.done);
        return next.value;
    }
    const expected = [];
    for (const [i, color] of ['1188ff', 'fdfcfb'].entries()) {
        const settings = family({ kind: 'glass', color, roughness: (i + 1) * .25 });
        const result = build(settings), plain = build({ ...settings, finish: null });
        for (const key of ['position', 'normal', 'uv', 'index', 'depthLift']) assert.deepEqual(result[key], plain[key]);
        assert.equal(result.colors, null);
        assert.ok(result.statedFinish.byteLength < plain.colors.byteLength);
        const { position, normal, uv, depthLift, statedFinish } = result;
        batcher.addPart('group', i, { attributes: { position, normal, uv, depthLift, statedFinish }, ownerObjectId: String(i) });
        expected.push(...settings.finish, ...settings.finish, ...settings.finish);
    }
    const assembled = batcher.assemble('group');
    assert.deepEqual([...assembled.attributes.statedFinish], expected);
    for (let i = 0; i < 2; i++) assert.equal(ownerRangeForFace(assembled.ranges, i).ownerObjectId, String(i));
    batcher.removeOwner('group', 0);
    assert.deepEqual([...batcher.assemble('group').attributes.statedFinish], expected.slice(6));
});
