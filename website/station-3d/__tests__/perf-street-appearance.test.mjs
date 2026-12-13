import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { createStreetSampler, measureStreetAppearance } from '../../../tools/lib/perf-street-appearance.mjs';

function capture(edit = () => {}) {
    return Array.from({ length: 33 }, (_, i) => {
        const pixels = Buffer.alloc(192 * 120 * 4, 255);
        for (let j = 0; j < pixels.length; j += 4) pixels[j + 1] = (j / 4) % 192;
        edit(pixels, i);
        return { dt: i * 500, pos: [1, 2, 3], rot: [0, 0, 0, 1], projection: Array(16).fill(1),
            rgba: pixels.toString('base64') };
    });
}

test('browser sampler skips missed deadlines and records the rendered pose', () => {
    const ctx = { drawImage() {}, getImageData: () => ({ data: new Uint8Array([0, 1, 2, 255]) }) };
    const sampler = vm.runInNewContext(`(${createStreetSampler})`, {
        document: { createElement: () => ({ getContext: () => ctx }) }, performance, btoa,
    });
    const pose = { toArray: () => [1, 2, 3] };
    const take = sampler({}, { position: pose, quaternion: pose, projectionMatrix: pose });
    assert.equal(take(0).rgba, 'AAEC/w==');
    assert.equal(take(249), null);
    assert.equal(take(1999).dt, 1999);
    assert.equal(take(2000).dt, 2000);
    assert.equal(take(2001), null);
    assert.deepEqual(take(3000).pos, [1, 2, 3]);
    assert.equal(take(3350), null);
});

test('street comparison excludes movement and requires a sustained match after the last pop', () => {
    const shots = capture((p, i) => {
        if (i % 2) p[0] = 0;
        if (i === 0 || i === 4) {
            for (let y = 60; y < 72; y++) {
                for (let x = 64; x < 128; x++) p[(y * 192 + x) * 4] = 0;
            }
        }
    });
    const { full, centre, ground, upper } = measureStreetAppearance(shots, 13500);
    assert.equal(full.stable, 192 * 120 - 1);
    assert.equal(full.samples[0].changed, 768);
    assert.equal(ground.stable, 192 * 48);
    assert.equal(centre.stable, 64 * 120);
    assert.equal(centre.pixelSeconds, 768 * .75);
    assert.equal(ground.matchedMs, 2500);
    assert.equal(upper.matchedMs, 0);
    assert.equal(upper.pixelSeconds, 0);
    assert.equal(full.samples.at(-1).dt, 13000);
});

test('a late change cannot claim convergence by counting the quiet reference itself', () => {
    const shots = capture((p, i) => { if (i === 25) p.fill(100); });
    assert.equal(measureStreetAppearance(shots, 13500).full.matchedMs, null);
});

test('rejects gaps, camera drift, missing idle evidence and unusable references', () => {
    const frames = capture();
    assert.throws(() => measureStreetAppearance(frames, null), /idle/);
    assert.throws(() => measureStreetAppearance(frames, 15000), /Short idle/);
    assert.throws(() => measureStreetAppearance(frames.filter(s => s.dt !== 1000), 13500), /incomplete/);
    assert.throws(() => measureStreetAppearance(capture(p => p.fill(0)), 13500), /Blank/);
    assert.throws(() => measureStreetAppearance(capture(p => p.fill(255)), 13500), /Blank/);
    assert.throws(() => measureStreetAppearance(capture((p, i) => p.fill(i % 2 ? 255 : 128)), 13500), /unstable/);
    assert.throws(() => measureStreetAppearance(capture((p, i) => { if (!i) p.fill(0); }), 13500), /Blank/);
    frames[1].projection[1] += .1;
    assert.throws(() => measureStreetAppearance(frames, 13500), /fixed camera/);
});
