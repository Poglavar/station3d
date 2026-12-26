// The engine's compileAsync settles, and never throws, when a material is disposed while its shaders link.
import test from 'node:test';
import assert from 'node:assert/strict';

import { installSafeCompileAsync } from '../core/safe-compile-async.js';

// A renderer double: compile() returns the materials it "compiled"; properties hold their programs.
function fakeRenderer({ parallelCompile = true } = {}) {
    const state = new Map();
    const program = () => ({ ready: false, isReady() { return this.ready; } });
    const renderer = {
        materials: [],
        properties: { get: material => state.get(material) },
        extensions: { get: name => (name === 'KHR_parallel_shader_compile' && parallelCompile ? {} : null) },
        compile() {
            const compiled = new Set(renderer.materials);
            for (const material of compiled) state.set(material, { currentProgram: program() });
            return compiled;
        },
        programOf: material => state.get(material)?.currentProgram,
        dispose(material) { state.set(material, {}); },
        compileAsync() { throw new Error('three.js original'); },
    };
    return renderer;
}

// Runs scheduled polls by hand so nothing depends on real time.
function manualSchedule() {
    const queue = [];
    return {
        schedule: run => queue.push(run),
        // One round: the polls due now. A poll that reschedules itself waits for the next round.
        runAll() { for (const run of queue.splice(0)) run(); },
        pending: () => queue.length,
    };
}

// Lets every pending promise reaction run, then reports how the promise stands.
async function settled(promise) {
    let state = 'pending';
    promise.then(() => { state = 'resolved'; }, () => { state = 'rejected'; });
    await new Promise(resolve => setImmediate(resolve));
    return state;
}

test('resolves with the scene once every program is ready', async () => {
    const renderer = fakeRenderer();
    const timers = manualSchedule();
    installSafeCompileAsync(renderer, { schedule: timers.schedule });
    const a = {}; const b = {};
    renderer.materials = [a, b];
    const scene = { name: 'batch' };
    const done = renderer.compileAsync(scene, null);
    assert.equal(await settled(done), 'pending');
    renderer.programOf(a).ready = true;
    timers.runAll();
    assert.equal(await settled(done), 'pending', 'one material still links');
    renderer.programOf(b).ready = true;
    timers.runAll();
    assert.equal(await done, scene);
});

test('a material disposed while linking counts as finished instead of throwing', async () => {
    const renderer = fakeRenderer();
    const timers = manualSchedule();
    installSafeCompileAsync(renderer, { schedule: timers.schedule });
    const kept = {}; const disposed = {};
    renderer.materials = [kept, disposed];
    const done = renderer.compileAsync({}, null);
    // The session closes: one material's program is released before it ever linked.
    renderer.dispose(disposed);
    assert.doesNotThrow(() => timers.runAll());
    renderer.programOf(kept).ready = true;
    timers.runAll();
    assert.equal(await settled(done), 'resolved');
    assert.equal(timers.pending(), 0, 'no poll keeps running after it settles');
});

test('a context lost while linking fails the compile instead of polling for good', async () => {
    const renderer = fakeRenderer();
    const timers = manualSchedule();
    installSafeCompileAsync(renderer, { schedule: timers.schedule });
    let lost = false;
    renderer.getContext = () => ({ isContextLost: () => lost });
    renderer.materials = [{}];
    const done = renderer.compileAsync({}, null);
    assert.equal(await settled(done), 'pending');
    lost = true;
    timers.runAll();
    await assert.rejects(done, /context lost/);
    assert.equal(timers.pending(), 0, 'no poll keeps running after it settles');
});

test('without the parallel-compile extension the first check waits for a poll, as three.js does', async () => {
    const renderer = fakeRenderer({ parallelCompile: false });
    const timers = manualSchedule();
    installSafeCompileAsync(renderer, { schedule: timers.schedule });
    const material = {};
    renderer.materials = [material];
    const done = renderer.compileAsync({}, null);
    renderer.programOf(material).ready = true;
    assert.equal(timers.pending(), 1);
    timers.runAll();
    assert.equal(await settled(done), 'resolved');
});

test('the three.js poll it replaces does throw on a disposed material', () => {
    // The original loop body, quoted from WebGLRenderer.compileAsync (r184), against the same state.
    const renderer = fakeRenderer();
    const material = {};
    renderer.materials = [material];
    const materials = renderer.compile();
    renderer.dispose(material);
    assert.throws(() => {
        materials.forEach((m) => {
            const program = renderer.properties.get(m).currentProgram;
            if (program.isReady()) materials.delete(m);
        });
    }, /Cannot read properties of undefined \(reading 'isReady'\)/);
});
