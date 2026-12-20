import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import * as THREE from 'three';
import { createLoadingShaderPrep, prepareOnApproach, shouldRenderWorldFrame } from '../core/loading-render-policy.js';

const animate = await readFile(new URL('../scene/animate.js', import.meta.url), 'utf8');

test('opaque world construction skips only the main scene render', () => {
    assert.equal(shouldRenderWorldFrame({
        worldBuilding: true, canvasWidth: 1280, canvasHeight: 720,
    }), false);
    assert.equal(shouldRenderWorldFrame({
        worldBuilding: false, canvasWidth: 1280, canvasHeight: 720,
    }), true);
    assert.equal(shouldRenderWorldFrame({
        worldBuilding: false, canvasWidth: 0, canvasHeight: 720,
    }), false);
});

test('shader preparation borrows a bounded batch of visible materials without drawing or waiting', () => {
    const scene = new THREE.Scene(), camera = new THREE.PerspectiveCamera();
    const first = new THREE.Mesh(), other = new THREE.Group(), masked = new THREE.Mesh();
    const instance = new THREE.InstancedMesh(first.geometry, first.material, 1);
    other.add(new THREE.Mesh());
    other.visible = false;
    masked.layers.set(3);
    scene.add(new THREE.DirectionalLight(), first, first.clone(), instance, other, masked);
    const extra = Array.from({ length: 10 }, () => new THREE.Mesh());
    scene.add(...extra);
    const batch = [];
    const renderer = {
        extensions: { has: name => name === 'KHR_parallel_shader_compile' },
        getRenderTarget: () => null,
        compile(objects, view, target) {
            assert.equal(target, scene);
            assert.equal(view, camera);
            objects.traverseVisible(() => assert.fail('lights already belong to the target scene'));
            objects.traverse(object => batch.push(object));
        },
    };
    const prep = createLoadingShaderPrep();
    prep(renderer, scene, camera, 1);
    assert.deepEqual(batch, [first, instance, ...extra.slice(0, 6)]);
    assert.ok(batch.every(item => item.parent === scene));
    prep(renderer, scene, camera, 20);
    assert.equal(batch.length, 8);
    scene.remove(extra[6]);
    prep(renderer, scene, camera, 36);
    assert.deepEqual(batch.slice(8), extra.slice(7));
    other.visible = true;
    first.material = new THREE.MeshBasicMaterial();
    prep(renderer, scene, camera, 200);
    assert.deepEqual(batch.slice(11), [first, other.children[0]]);
    prep(renderer, scene, camera, 500);
    assert.equal(batch.length, 13);
    createLoadingShaderPrep()(renderer, scene, camera, 1);
    assert.equal(batch[13], first, 'a new session starts fresh');
});

test('only hinted, attached hidden groups link ahead of approach, in small batches after reveal', () => {
    const scene = new THREE.Scene(), camera = new THREE.PerspectiveCamera();
    const display = new THREE.Group(), vehicle = new THREE.Group(), stale = new THREE.Group();
    display.visible = vehicle.visible = stale.visible = false;
    display.add(new THREE.Mesh());
    vehicle.add(new THREE.Mesh(), new THREE.Mesh(), new THREE.Mesh());
    stale.add(new THREE.Mesh());
    scene.add(display, vehicle, stale);
    const draws = [];
    const renderer = {
        extensions: { has: () => true }, getRenderTarget: () => null,
        compile(objects) { objects.traverse(item => draws.push(item)); },
    };
    const prepare = createLoadingShaderPrep();
    prepareOnApproach(scene, display);
    prepare(renderer, scene, camera, 1);
    assert.deepEqual(draws, display.children);
    assert.equal(display.visible, false);
    prepareOnApproach(scene, vehicle);
    prepareOnApproach(scene, vehicle);
    prepareOnApproach(scene, stale);
    stale.removeFromParent();
    scene.add(new THREE.Mesh());
    scene.traverseVisible = () => assert.fail('an open session must not scan the whole scene');
    prepare(renderer, scene, camera, 200, false);
    assert.deepEqual(draws.slice(1), vehicle.children.slice(0, 2));
    prepare(renderer, scene, camera, 234, false);
    prepare(renderer, scene, camera, 270, false);
    assert.deepEqual(draws.slice(1), vehicle.children);
    assert.equal(vehicle.visible, false);
    prepare({}, scene, camera, 500, false);
    assert.match(animate, /prepareShaders\(renderer, scene, camera, tHooks1, false\)/);
});

test('approach hints discover one ready program at a time and forget released programs', () => {
    const scene = new THREE.Scene(), camera = new THREE.PerspectiveCamera();
    const root = new THREE.Group();
    root.visible = false;
    root.add(new THREE.Mesh(), new THREE.Mesh(), new THREE.Mesh(), new THREE.Mesh());
    scene.add(root);
    let ready = false;
    const calls = [];
    const program = name => ({ program: {}, isReady: () => ready,
        getUniforms() { calls.push(name); }, getAttributes() {} });
    const shared = program('shared'), removed = program('removed'), last = program('last');
    const programs = [shared, shared, removed, last];
    const renderer = {
        extensions: { has: () => true }, getRenderTarget: () => null, compile() {},
        properties: { get: material => ({
            currentProgram: programs[root.children.findIndex(x => x.material === material)],
        }) },
    };
    const prepare = createLoadingShaderPrep();
    prepareOnApproach(scene, root);
    prepare(renderer, scene, camera, 1);
    prepare(renderer, scene, camera, 18);
    assert.deepEqual(calls, []);
    ready = true;
    removed.program = undefined;
    prepare(renderer, scene, camera, 35, false);
    prepare(renderer, scene, camera, 52, false);
    assert.deepEqual(calls, ['last']);
    prepare(renderer, scene, camera, 69, false);
    prepare(renderer, scene, camera, 86, false);
    assert.deepEqual(calls, ['last', 'shared']);
});

test('a late ordinary caster borrows the live sun target once and releases its program at close', () => {
    const scene = new THREE.Scene(), camera = new THREE.PerspectiveCamera();
    const sun = new THREE.DirectionalLight();
    scene.fog = new THREE.Fog(0xffffff);
    scene.add(sun);
    const target = new THREE.WebGLRenderTarget();
    const other = new THREE.WebGLRenderTarget();
    const events = [];
    let active = other, available = null, ready = false;
    const program = { program: {}, isReady: () => ready,
        getUniforms() { events.push('bindings'); }, getAttributes() {} };
    const renderer = {
        extensions: { has: () => true }, shadowMap: { enabled: true },
        getRenderTarget: () => active,
        setRenderTarget(value) { active = value; events.push(value ? 'bind' : 'restore'); },
        properties: { get: () => ({ currentProgram: program }) },
        compile(caster, view, lights) {
            assert.equal(active, target);
            assert.equal(view, camera);
            assert.equal(caster.parent, null);
            assert.ok(caster.isMesh && caster.geometry.attributes.normal);
            assert.ok(caster.material.isMeshDepthMaterial);
            assert.equal(caster.material.side, THREE.BackSide);
            const found = [];
            lights.traverseVisible(object => { if (object.isLight) found.push(object); });
            assert.deepEqual(found, [sun]);
            assert.ok(!lights.fog);
            caster.material.addEventListener('dispose', () => events.push('release'));
            caster.geometry.addEventListener('dispose', () => events.push('geometry'));
            events.push('compile');
        },
    };
    const prepare = createLoadingShaderPrep(() => available);
    const step = () => prepare(renderer, scene, camera, 1, false);
    step();
    available = target;
    step();
    assert.equal(active, other);
    active = null;
    renderer.shadowMap.enabled = false;
    step();
    renderer.shadowMap.enabled = true;
    prepare(renderer, scene, camera, 1, true);
    assert.deepEqual(events, []);
    step();
    step();
    assert.deepEqual(events, ['bind', 'compile', 'restore']);
    ready = true;
    step();
    step();
    prepare.dispose();
    prepare.dispose();
    step();
    assert.deepEqual(events, ['bind', 'compile', 'restore', 'bindings', 'release', 'geometry']);
    assert.match(animate, /disposePreparedShaders\?\.\(\)/);
    target.dispose();
    other.dispose();
});

test('shadow preparation restores the default target even on a compiler exception', () => {
    const prepare = createLoadingShaderPrep(() => ({}));
    let target = null;
    const renderer = {
        extensions: { has: () => true }, shadowMap: { enabled: true },
        getRenderTarget: () => target, setRenderTarget(value) { target = value; },
        compile() { throw new Error('test compiler error'); },
    };
    assert.throws(() => prepare(renderer, new THREE.Scene(), {}, 0, false), /test compiler error/);
    assert.equal(target, null);
    prepare.dispose();
});

test('shader preparation cannot block unsupported drivers, offscreen renders or world readiness', () => {
    const prepare = createLoadingShaderPrep();
    const scene = { isScene: true, traverseVisible() { assert.fail('unexpected traversal'); } };
    prepare({ extensions: { has: () => false } }, scene, {}, 0);
    prepare({ extensions: { has: () => true }, getRenderTarget: () => ({}) }, scene, {}, 1);
    assert.match(animate, /restoreAbsoluteRenderCoordinates\(\);\s+if \(isWorldBuilding\(\)\) prepareShaders\(/);
});

test('the frame loop checks readiness after construction hooks and restores skipped origins', () => {
    const hooks = animate.indexOf('for (const fn of beforeRenderHooks) fn()');
    const decision = animate.indexOf('const renderFrame = shouldRenderWorldFrame');
    const render = animate.indexOf('renderer.render(scene, camera)', decision);
    assert.ok(hooks >= 0 && decision > hooks && render > decision);
    const branch = animate.slice(decision, animate.indexOf('const frameGpuAttribution', decision));
    assert.match(branch, /worldBuilding: isWorldBuilding\(\)/);
    assert.match(branch, /else \{[\s\S]*restoreAbsoluteRenderCoordinates\(\)/);
    assert.match(branch, /if \(renderFrame\) \{[\s\S]*for \(const fn of afterRenderHooks\) fn\(\)/);
});

test('auto quality can resize the canvas only before drawing the frame', () => {
    const loop = animate.slice(animate.indexOf('export function startLoop()'), animate.indexOf('export function stopLoop()'));
    const completed = loop.indexOf('qualityWindow.addFrame(');
    const adjust = loop.indexOf('observeQualityIfDue(');
    const draw = loop.indexOf('renderer.render(scene, camera)');
    assert.ok(completed >= 0 && adjust > completed, 'sample the completed frame period');
    assert.ok(draw > adjust, 'resizing after the draw clears the frame before presentation');
    assert.doesNotMatch(loop.slice(draw), /observeQualityIfDue\(/);
});
