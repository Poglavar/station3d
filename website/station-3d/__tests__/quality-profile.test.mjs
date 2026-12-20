import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

import {
    assessWebGlCompatibility,
    createAutoDprGovernor,
    createRenderQualityWindow,
    initialAutoDpr,
    probeQualityProfile,
    resolveQualityProfile,
    STATION3D_QUALITY_PROFILES,
} from '../core/quality-profile.js';

test('automatic supersampling starts from CSS size only on measurable large displays', () => {
    const setup = { width: 1440, height: 842, cap: 1.5, deviceDpr: 2, canMeasure: true };
    assert.equal(initialAutoDpr(setup), 1);
    assert.equal(initialAutoDpr({ ...setup, canMeasure: false }), 1.5);
    assert.equal(initialAutoDpr({ ...setup, width: 800, height: 600 }), 1.5);
    assert.equal(initialAutoDpr({ ...setup, width: 800, deviceDpr: 1.25 }), 1.25);
    assert.equal(initialAutoDpr({ ...setup, cap: 1 }), 1);
    assert.equal(initialAutoDpr({ ...setup, deviceDpr: .8 }), .8);
});

test('one resize for a resolution change, none for a duplicate notification', () => {
    const source = readFileSync(new URL('../scene/setup.js', import.meta.url), 'utf8');
    const size = runInNewContext(source.slice(source.indexOf('function sizeSceneRenderer('),
        source.indexOf('export function resizeScene()')) + 'sizeSceneRenderer');
    const canvas = { width: 300, height: 150, style: {} };
    const calls = [];
    let ratio = 1;
    const target = { domElement: canvas, getPixelRatio: () => ratio, setDrawingBufferSize(w, h, r) {
        calls.push([w, h, r]);
        ratio = r;
        canvas.width = Math.floor(w * r);
        canvas.height = Math.floor(h * r);
    } };
    size(target, 1440, 842, 1.5);
    size(target, 1440, 842, 1.5);
    size(target, 1440, 842, 1.4);
    size(target, 1440, 842, 1.4);
    assert.deepEqual(calls, [[1440, 842, 1.5], [1440, 842, 1.4]]);
    assert.deepEqual(canvas.style, { width: '1440px', height: '842px' });
    size(target, 900, 600, 1.4);
    assert.equal(calls.length, 3);
    assert.equal(canvas.style.width, '900px');
});

test('quality sampling pairs completed periods with their work without requiring an overlay', () => {
    const window = createRenderQualityWindow(1000);
    window.reset(100);
    window.addFrame({ hooksMs: 2, renderMs: 6, skyMs: 1 }, 16);
    window.addFrame({ hooksMs: 40, renderMs: 8, skyMs: 2 }, 80, 51);
    assert.equal(window.takeSample(1099), null);
    assert.deepEqual(window.takeSample(1100), {
        frameAvgMs: 48, steadyFrameMs: 16, hooksMs: 21, renderMs: 7, stallMs: 18.5,
        peakFrameMs: 80, longTaskMs: 51, stuttered: true,
    });
    assert.equal(window.takeSample(2100), null);
    window.addFrame({ hooksMs: 1, renderMs: 3, skyMs: 1 }, 10);
    assert.deepEqual(window.takeSample(2100), {
        frameAvgMs: 10, steadyFrameMs: 10, hooksMs: 1, renderMs: 3, stallMs: 5,
        peakFrameMs: 10, longTaskMs: 0, stuttered: false,
    });
});

test('quality profiles preserve the published DPR, shadow, and thin-feature budgets', () => {
    assert.equal(STATION3D_QUALITY_PROFILES.high.dprCap, 1.5);
    assert.equal(STATION3D_QUALITY_PROFILES.high.shadowMapSize, 2048);
    assert.equal(STATION3D_QUALITY_PROFILES.medium.dprCap, 1);
    assert.equal(STATION3D_QUALITY_PROFILES.medium.shadowCasterDistanceM, 60);
    assert.equal(STATION3D_QUALITY_PROFILES.medium.thinFeatureDistanceM, 600);
    assert.equal(STATION3D_QUALITY_PROFILES.low.antialias, false);
    assert.equal(STATION3D_QUALITY_PROFILES.low.thinFeatureDistanceM, 400);
});

test('auto capability probe selects a conservative initial profile', () => {
    assert.equal(probeQualityProfile({ maxTextureSize: 4096, hardwareConcurrency: 8 }), 'low');
    assert.equal(probeQualityProfile({ maxTextureSize: 16384, deviceMemoryGb: 8 }), 'medium');
    assert.equal(probeQualityProfile({ maxTextureSize: 16384, deviceMemoryGb: 16, maxSamples: 8 }), 'high');
    assert.deepEqual(resolveQualityProfile('low').profile, STATION3D_QUALITY_PROFILES.low);
});

test('compatibility preflight rejects missing required WebGL features and degrades weak devices', () => {
    assert.deepEqual(assessWebGlCompatibility({ webgl2: false }), {
        supported: false, constrained: false, reasons: ['webgl2-unavailable'],
    });
    assert.deepEqual(assessWebGlCompatibility({
        webgl2: true, maxTextureSize: 1024, stencilBits: 0,
    }), {
        supported: false,
        constrained: false,
        reasons: ['texture-size', 'stencil-unavailable'],
    });
    assert.equal(assessWebGlCompatibility({
        webgl2: true, maxTextureSize: 8192, stencilBits: 8, hardwareConcurrency: 4,
    }).constrained, true);
    assert.equal(probeQualityProfile({
        webgl2: true, maxTextureSize: 8192, stencilBits: 8, hardwareConcurrency: 4,
    }), 'low');
    assert.equal(probeQualityProfile({
        webgl2: true, maxTextureSize: 16384, stencilBits: 8, mobile: true,
    }), 'medium');
});

test('building quality bounds ordinary atlas texels and optional close owners', () => {
    for (const [id, pixels, owners] of [['high', 192, 8], ['medium', 128, 3], ['low', 96, 0]]) {
        const budget = resolveQualityProfile(id).profile.buildings;
        assert.deepEqual(budget, { facadeAtlasMaxEntrySize: pixels, closeFacadeMaxOwners: owners });
        assert.ok(Object.isFrozen(budget));
    }
    assert.equal(resolveQualityProfile('auto', { deviceMemoryGb: 8 }).profile.buildings,
        STATION3D_QUALITY_PROFILES.medium.buildings);
});

test('auto DPR acts only on GPU evidence and steps down under sustained GPU pressure', () => {
    const governor = createAutoDprGovernor({ initialDpr: 1.5, minDpr: 1, maxDpr: 1.5, downWindows: 3 });
    // The 2026-09-23 walk: render-call CPU time ~3.6 ms, background always pending. Without a GPU
    // timer result the window says nothing, however slow the frames.
    for (let index = 0; index < 10; index++) {
        assert.equal(governor.observe({ frameAvgMs: 24, renderMs: 3.6, gpuMs: null, backgroundPending: true }).changed, false);
    }
    assert.equal(governor.snapshot().ignoredWindows, 10);
    const pressure = { frameAvgMs: 21, gpuMs: 19 };
    governor.observe(pressure);
    // A window without evidence between pressure windows neither confirms nor resets the trend.
    governor.observe({ frameAvgMs: 21, gpuMs: null });
    governor.observe(pressure);
    assert.deepEqual(governor.observe(pressure), { changed: true, dpr: 1.4, reason: 'gpu-pressure' });
    // GPU busy but frames still meeting 60 fps is not pressure.
    for (let index = 0; index < 5; index++) governor.observe({ frameAvgMs: 16.7, gpuMs: 15 });
    assert.equal(governor.snapshot().dpr, 1.4);
    for (let index = 0; index < 20; index++) governor.observe(pressure);
    assert.equal(governor.snapshot().dpr, 1, 'never below the profile minimum');
});

test('auto DPR steps up on predicted headroom and probes past DVFS-inflated GPU time', () => {
    const governor = createAutoDprGovernor({
        initialDpr: 1, minDpr: 1, maxDpr: 1.5, downWindows: 3, upWindows: 4, probeWindows: 6, maxProbeWindows: 24,
    });
    // 6 ms at DPR 1 predicts 7.3 ms at 1.1: comfortably inside 60 fps.
    for (let index = 0; index < 3; index++) governor.observe({ frameAvgMs: 8.3, gpuMs: 6 });
    assert.deepEqual(governor.observe({ frameAvgMs: 8.3, gpuMs: 6 }), { changed: true, dpr: 1.1, reason: 'gpu-headroom' });

    // Frames on time but the downclocked GPU reports 13 ms: no predicted headroom, so after the
    // quiet stretch it probes one step up.
    const quiet = { frameAvgMs: 16.7, gpuMs: 13 };
    for (let index = 0; index < 5; index++) assert.equal(governor.observe(quiet).changed, false);
    assert.deepEqual(governor.observe(quiet), { changed: true, dpr: 1.2, reason: 'probe-up' });
    // The probe brings GPU pressure back: return, and wait twice as long before the next probe.
    assert.deepEqual(governor.observe({ frameAvgMs: 22, gpuMs: 18 }), { changed: true, dpr: 1.1, reason: 'probe-rejected' });
    assert.equal(governor.snapshot().probeWait, 12);
    for (let index = 0; index < 11; index++) assert.equal(governor.observe(quiet).changed, false);
    assert.equal(governor.observe(quiet).reason, 'probe-up');
    // A probe that survives its trial windows is kept, and the probe wait resets.
    for (let index = 0; index < 3; index++) governor.observe(quiet);
    assert.equal(governor.snapshot().dpr, 1.2);
    assert.equal(governor.snapshot().probing, false);
    assert.equal(governor.snapshot().probeWait, 6);
});

test('auto DPR uses a half-step near the pressure threshold but a full step under overload', () => {
    const smooth = createAutoDprGovernor({ initialDpr: 1.4, minDpr: 1, maxDpr: 1.5, downWindows: 1 });
    assert.deepEqual(smooth.observe({ frameAvgMs: 17.6, gpuMs: 15 }), {
        changed: true, dpr: 1.35, reason: 'gpu-pressure-smooth',
    });
    const urgent = createAutoDprGovernor({ initialDpr: 1.4, minDpr: 1, maxDpr: 1.5, downWindows: 1 });
    assert.deepEqual(urgent.observe({ frameAvgMs: 30, gpuMs: 22 }), {
        changed: true, dpr: 1.3, reason: 'gpu-pressure',
    });
});

test('auto DPR can recover late supersampled frames even below the GPU-only threshold', () => {
    const governor = createAutoDprGovernor({ initialDpr: 1.4, minDpr: 1, maxDpr: 1.5 });
    const dense = { gpuMs: 13.1, frameAvgMs: 20.7, steadyFrameMs: 20.5, hooksMs: 3.2, renderMs: 8.3, stallMs: 9 };
    for (let i = 0; i < 2; i++) assert.equal(governor.observe(dense).changed, false);
    assert.deepEqual(governor.observe(dense), { changed: true, dpr: 1.3, reason: 'gpu-pressure' });
    for (let i = 0; i < 3; i++) governor.observe({ ...dense, steadyFrameMs: 17.7 });
    assert.equal(governor.snapshot().dpr, 1.25);
    for (let i = 0; i < 60; i++) governor.observe(dense);
    assert.equal(governor.snapshot().dpr, 1);
    assert.equal(governor.snapshot().probing, false);
});

test('auto preserves headroom for motion and still allows a cautious probe under vsync', () => {
    const governor = createAutoDprGovernor({ initialDpr: 1, minDpr: 1, maxDpr: 1.5, upWindows: 2, probeWindows: 5 });
    const still = { gpuMs: 8.5, frameAvgMs: 16.65, renderMs: 8, hooksMs: 2, stallMs: 6.65 };
    for (let i = 0; i < 4; i++) assert.equal(governor.observe(still).changed, false);
    assert.equal(governor.observe(still).reason, 'probe-up');
    assert.equal(governor.observe({ ...still, frameAvgMs: 17.5, gpuMs: 9.5 }).reason, 'probe-rejected');
    for (let i = 0; i < 2; i++) governor.observe({ ...still, frameAvgMs: 14.5 });
    assert.equal(governor.snapshot().dpr, 1.1);
});

test('supersampling must earn its headroom again after starting or stopping motion', () => {
    const fast = { gpuMs: 6, frameAvgMs: 14 };
    const governor = createAutoDprGovernor({ initialDpr: 1, maxDpr: 1.5, upWindows: 3, probeWindows: 4 });
    for (const moving of [false, true, false, true]) {
        for (let i = 0; i < 2; i++) assert.equal(governor.observe({ ...fast, moving }).changed, false);
    }
    assert.equal(governor.observe({ ...fast, moving: true, stuttered: true }).changed, false);
    for (let i = 0; i < 3; i++) governor.observe({ ...fast, moving: true });
    assert.equal(governor.snapshot().dpr, 1.1);
    const pressure = { frameAvgMs: 23, gpuMs: 20 };
    for (const moving of [true, false, true]) governor.observe({ ...pressure, moving });
    assert.equal(governor.snapshot().dpr, 1);
    const low = createAutoDprGovernor({ initialDpr: .9, maxDpr: 1.5, upWindows: 3 });
    for (const moving of [true, false, true]) low.observe({ ...fast, moving });
    assert.equal(low.snapshot().dpr, 1);
});

test('an isolated long frame, saturated CPU or missing GPU timing cannot remove supersampling', () => {
    const sample = { frameAvgMs: 20.6, steadyFrameMs: 20, stallMs: 7, hooksMs: 3, renderMs: 8, gpuMs: 12.5 };
    for (const change of [{ gpuMs: null }, { gpuMs: 8 }, { stallMs: 1 }, { renderMs: 12 },
        { steadyFrameMs: 16.7, gpuMs: 15 }, { steadyFrameMs: 16.7 }]) {
        const governor = createAutoDprGovernor({ initialDpr: 1.5, minDpr: 1, maxDpr: 1.5 });
        for (let i = 0; i < 40; i++) assert.equal(governor.observe({ ...sample, ...change }).changed, false);
    }
});

test('no upscale on a late CPU-bound window and no extra downward signal below one pixel per CSS pixel', () => {
    const governor = createAutoDprGovernor({ initialDpr: 1.05, minDpr: 0.8, maxDpr: 1.5, downWindows: 1 });
    const sample = { frameAvgMs: 21, stallMs: 7, renderMs: 9, gpuMs: 13 };
    assert.equal(governor.observe(sample).dpr, 1);
    for (let i = 0; i < 50; i++) assert.equal(governor.observe(sample).dpr, 1);
    for (let i = 0; i < 50; i++) assert.equal(governor.observe({ ...sample, gpuMs: 4 }).dpr, 1);
    assert.equal(governor.observe({ ...sample, gpuMs: 20 }).dpr, 0.9);
});
