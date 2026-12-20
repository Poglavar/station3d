import test from 'node:test';
import assert from 'node:assert/strict';
import {
    BoxGeometry, DirectionalLight, DoubleSide, InstancedMesh, Matrix4, Mesh, MeshBasicMaterial,
    PCFShadowMap, PerspectiveCamera, Scene, VSMShadowMap, Vector3,
} from 'three';
import { createCachedShadowMap } from '../core/cached-shadow-map.js';
import { installOwnerRangeDraw } from '../core/owner-range-draw.js';
import { prepareDepthCamera } from '../core/precision-depth.js';
import { createStaticBatchedMesh } from '../core/static-batched-mesh.js';

function fixture() {
    const scene = new Scene(), light = new DirectionalLight(), camera = new PerspectiveCamera();
    const { shadow } = light;
    light.position.set(0, 0, 10);
    const map = { width: 512, height: 512, depthTexture: { version: 1 } };
    shadow.map = map;
    shadow.mapSize.set(512, 512);
    function box(x) {
        const mesh = new Mesh(new BoxGeometry(0.5, 0.5, 0.5), new MeshBasicMaterial());
        mesh.geometry.computeBoundingBox();
        mesh.position.set(x, 0, 0);
        mesh.castShadow = true;
        scene.add(mesh);
        return mesh;
    }
    const mover = box(-3), old = box(-3), other = box(3);
    let scissor = false, rect;
    const frames = [];
    const renderer = {
        isWebGLRenderer: true, capabilities: { reversedDepthBuffer: true },
        getRenderTarget: () => shadow.map,
        clippingPlanes: [], properties: { has: () => true },
        state: { setScissorTest(on) { scissor = on; }, scissor(r) { rect = r.toArray(); } },
        clear() { frames.at(-1).clears.push(scissor ? rect : 'full'); },
        shadowMap: {
            type: PCFShadowMap, enabled: true, autoUpdate: true,
            render() {
                const frame = { clears: [], drawn: [] };
                frames.push(frame);
                renderer.clear();
                assert.equal(scissor, false);
                shadow.updateMatrices(light);
                scene.traverseVisible(mesh => {
                    if (mesh.castShadow && mesh.isMesh && mesh.layers.test(camera.layers)) frame.drawn.push(mesh);
                });
                if (renderer.fail) throw new Error('injected');
                this.needsUpdate = shadow.needsUpdate = false;
            },
        },
    };
    prepareDepthCamera(shadow.camera, renderer);
    const cache = createCachedShadowMap({ renderer, scene, light });
    const frame = () => {
        light.updateMatrixWorld();
        light.target.updateMatrixWorld();
        scene.updateMatrixWorld();
        renderer.shadowMap.render([light], scene, camera);
        return frames.at(-1);
    };
    return { scene, mover, old, other, light, shadow, camera, renderer, cache, box, frame, frames };
}

test('repair clears the old position, restores exposed depth, and always draws the new mover', () => {
    const f = fixture();
    f.old.userData.ownerRanges = [{ start: 0, count: 36 }];
    installOwnerRangeDraw(f.old);
    assert.deepEqual(f.frame().clears, ['full']);
    f.frame();
    assert.equal(f.frames.length, 1);
    f.mover.position.x = 3;
    const { clears, drawn } = f.frame();
    assert.equal(clears.length, 1);
    const [x, y, w, h] = clears[0];
    assert.ok(x < 89 && x + w > 115 && x + w < 160 && y < 243 && y + h > 269);
    assert.deepEqual(drawn, [f.mover, f.old]);
    assert.ok(f.other.castShadow);
    // Even motion too small to affect the old rounded hash must render.
    f.mover.position.z += 0.00001;
    assert.deepEqual(f.frame().drawn, [f.mover, f.other]);
    f.mover.position.x = -20;
    f.frame();
    f.mover.position.x = -3;
    assert.deepEqual(f.frame(), { clears: [], drawn: [f.mover] });
    assert.equal(f.cache.snapshot().repairedFrames, 4);
});

test('off-axis projection conservatively covers every old corner with scale and rotation', () => {
    const f = fixture();
    f.light.position.set(4, 6, 8);
    f.mover.scale.set(0.7, 2.4, 1.8);
    for (let i = 0; i < 32; i++) {
        f.mover.rotation.set(i / 7, i / 3, i / 5);
        f.mover.position.x = -2 + i / 8;
        f.frame();
        const model = f.mover.matrixWorld.clone();
        f.mover.position.y += 0.001;
        const [[x, y, w, h]] = f.frame().clears;
        for (const a of [-0.25, 0.25]) for (const b of [-0.25, 0.25]) for (const c of [-0.25, 0.25]) {
            const v = new Vector3(a, b, c).applyMatrix4(model).project(f.shadow.camera);
            assert.ok(x <= 256 * (1 + v.x) && x + w >= 256 * (1 + v.x));
            assert.ok(y <= 256 * (1 + v.y) && y + h >= 256 * (1 + v.y));
        }
    }
});

test('a static prop batch can share the map, but editing its instances revokes reuse', () => {
    const f = fixture();
    const batch = createStaticBatchedMesh([{ geometry: new BoxGeometry() }], {
        material: new MeshBasicMaterial(), castShadow: true,
    });
    f.scene.add(batch);
    f.frame();
    f.mover.position.x++;
    assert.deepEqual(f.frame().drawn, [f.mover, f.old]);
    batch.setVisibleAt(0, false);
    assert.deepEqual(f.frame().clears, ['full']);
    batch.setVisibleAt(0, true);
    assert.deepEqual(f.frame().clears, ['full']);
    batch.setMatrixAt(0, new Matrix4().makeTranslation(3, 0, 0));
    f.mover.position.x++;
    assert.deepEqual(f.frame().clears, ['full']);
    batch.dispose();
});

test('invalidating light, caster, material, map and draw inputs force a complete pass', () => {
    const f = fixture();
    const instanced = new InstancedMesh(f.old.geometry, f.old.material, 2);
    instanced.castShadow = true;
    f.scene.add(instanced);
    f.frame();
    for (const change of [
        () => { f.light.target.position.x += 1e-5; },
        () => { f.light.position.y = 5; },
        () => { f.shadow.camera.zoom = 2; f.shadow.camera.updateProjectionMatrix(); },
        () => { f.other.visible = false; },
        () => { f.other.visible = true; },
        () => { f.other.material.side = DoubleSide; },
        () => { f.other.material.visible = false; },
        () => { f.other.geometry.attributes.position.needsUpdate = true; },
        () => { f.other.geometry.index.needsUpdate = true; },
        () => { f.other.geometry.drawRange.start++; },
        () => { instanced.setMatrixAt(1, new Matrix4().makeTranslation(3, 0, 0)); instanced.instanceMatrix.needsUpdate = true; },
        () => { instanced.count--; },
        () => { f.camera.layers.enable(2); },
        () => { f.shadow.map = { ...f.shadow.map }; },
        () => { f.shadow.map.depthTexture.version++; },
        () => { f.shadow.needsUpdate = true; },
        () => { f.renderer.shadowMap.needsUpdate = true; },
        () => { f.renderer.shadowMap.type = VSMShadowMap; },
        () => { f.renderer.shadowMap.type = PCFShadowMap; },
        () => { f.cache.setEnabled(false); },
        () => { f.cache.setEnabled(true); },
    ]) {
        change();
        f.mover.position.x += 0.01;
        assert.deepEqual(f.frame().clears, ['full'], change.toString());
    }
});

test('unknown bounds, callback-driven depth and failed draws cannot leak stale depth or hidden objects', () => {
    const f = fixture(), clear = f.renderer.clear;
    f.frame();
    f.renderer.fail = true;
    f.mover.position.x++;
    assert.throws(f.frame, /injected/);
    assert.equal(f.renderer.clear, clear);
    assert.ok(f.other.castShadow);
    f.renderer.fail = false;
    assert.deepEqual(f.frame().clears, ['full']);
    f.mover.geometry.boundingBox = null;
    f.mover.geometry.boundingSphere = null;
    f.mover.position.x++;
    assert.deepEqual(f.frame().clears, ['full']);
    f.other.onBeforeShadow = () => {};
    for (let i = 0; i < 2; i++) {
        const length = f.frames.length;
        assert.deepEqual(f.frame().clears, ['full']);
        assert.equal(f.frames.length, length + 1);
    }
});

test('repair covers multiple previous positions and conservatively includes unbounded static casters', () => {
    const f = fixture();
    const second = f.box(3), unbounded = f.box(0), isolated = f.box(0);
    unbounded.geometry.boundingBox = null;
    unbounded.geometry.boundingSphere = null;
    f.frame();
    f.mover.position.x++;
    second.position.x--;
    const repaired = f.frame();
    assert.equal(repaired.clears.length, 2);
    assert.deepEqual(repaired.drawn, [f.mover, f.old, f.other, second, unbounded]);
    assert.ok(isolated.castShadow);
    // A group can disappear without changing geometry or material versions.
    second.material = [second.material];
    f.frame();
    second.material[0].visible = false;
    const prior = f.frames.length;
    assert.ok(f.frame().drawn.includes(second));
    assert.equal(f.frames.length, prior + 1);
});

test('large dirty sets and unsupported depth effects use the original render without any masking', () => {
    const f = fixture();
    for (let i = 0; i < 36; i++) f.box(0);
    f.frame();
    for (const mesh of f.scene.children) mesh.position.y += 0.1;
    assert.deepEqual(f.frame().clears, ['full']);
    f.old.material.alphaTest = 0.5;
    f.mover.position.z++;
    assert.deepEqual(f.frame().drawn, f.scene.children);
    f.old.material.alphaTest = 0;
    assert.deepEqual(f.frame().clears, ['full']);
    f.mover.position.z++;
    assert.equal(f.frame().drawn.length, 2);
    f.mover.customDepthMaterial = new MeshBasicMaterial();
    assert.deepEqual(f.frame().clears, ['full']);
});
