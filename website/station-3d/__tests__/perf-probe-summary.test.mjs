// The perf probe's verdicts must reject paging windows and never read a missing counter as quiet.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createProbeEngine } from '../../../tools/lib/perf-probe-engine.mjs';
import { fingerprintDirectory } from '../../../tools/lib/perf-replay-server.mjs';
import {
    displayPeriodMs, hostWindowVerdict, parseProcVmstat, parseVmStat, summarizeGpuMs, summarizeIntervals,
} from '../../../tools/lib/perf-probe-summary.mjs';

test('a local probe proves both entry requests and rejects missing or changed files without a network fallback', async t => {
    const root = mkdtempSync(join(tmpdir(), 'probe-engine-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    writeFileSync(join(root, 'loader.js'), 'loader');
    await assert.rejects(createProbeEngine(root), /lacks index.js/);
    writeFileSync(join(root, 'index.js'), 'index');
    writeFileSync(join(root, 'later.js'), 'lazy chunk');
    const probe = await createProbeEngine(root);
    const delivered = [], aborted = [];
    const serve = path => probe.serve({
        request: () => ({ url: () => `https://host.example/vendor/station3d-app/${path}?v=2` }),
        fulfill: ({ body }) => delivered.push(body.toString()),
        abort: () => aborted.push(path),
    });
    assert.ok(probe.matches(new URL('https://host.example/vendor/station-3d/loader.js')));
    assert.ok(probe.matches(new URL('https://host.example/vendor/station3d-app/chunks/walk.js')));
    assert.ok(!probe.matches(new URL('https://host.example/page?next=/vendor/station3d/loader.js')));
    assert.throws(() => probe.verify(), /never served loader.js/);
    await serve('loader.js');
    assert.throws(() => probe.verify(), /never served index.js/);
    await serve('index.js');
    probe.verify();
    assert.deepEqual(probe.receipt(), {
        sha256: (await fingerprintDirectory(root)).hash, served: ['index.js', 'loader.js'], rejected: [],
    });
    await assert.rejects(serve('missing.js'), /missing from build/);
    writeFileSync(join(root, 'later.js'), 'different build');
    await assert.rejects(serve('later.js'), /changed during run/);
    assert.deepEqual(delivered, ['loader', 'index']);
    assert.deepEqual(aborted, ['missing.js', 'later.js']);
    assert.throws(() => probe.verify(), /rejected requests/);
});

test('interval summary counts hitches at their thresholds and ignores non-numbers', () => {
    const s = summarizeIntervals([8, 8, 9, 50, 100, 250, NaN, null, 8.3]);
    assert.equal(s.n, 7);
    assert.equal(s.over50, 3); assert.equal(s.over100, 2); assert.equal(s.over250, 1);
    assert.equal(s.maxMs, 250); assert.equal(s.p50Ms, 9);
    assert.equal(summarizeIntervals([]).meanMs, null);
    assert.equal(displayPeriodMs([8.3, 8.4, 8.3, 40, 8.3]), 8.3);
});

test('vm_stat and /proc/vmstat parse to the same counters; missing ones stay null', () => {
    const mac = 'Pages free: 1.\nPageins:                                   364097968.\nSwapins:                                   112424908.\nSwapouts:                                  124753953.\n';
    assert.deepEqual(parseVmStat(mac), { pageins: 364097968, swapins: 112424908, swapouts: 124753953 });
    assert.deepEqual(parseProcVmstat('pgpgin 10\npswpin 3\npswpout 4\n'), { pageins: 10, swapins: 3, swapouts: 4 });
    assert.deepEqual(parseVmStat(''), { pageins: null, swapins: null, swapouts: null });
});

test('a window is rejected for paging, for load, and when the counter could not be read', () => {
    const quiet = hostWindowVerdict({ before: { swapins: 100 }, after: { swapins: 120 }, seconds: 10, loadAvg: 3, cpus: 8 });
    assert.equal(quiet.clean, true); assert.equal(quiet.swapinsPerSecond, 2);
    const paging = hostWindowVerdict({ before: { swapins: 0 }, after: { swapins: 16000 }, seconds: 10 });
    assert.equal(paging.clean, false); assert.match(paging.reasons[0], /paging: 1600/);
    const loaded = hostWindowVerdict({ before: { swapins: 0 }, after: { swapins: 0 }, seconds: 10, loadAvg: 18, cpus: 8 });
    assert.equal(loaded.clean, false); assert.match(loaded.reasons[0], /load 18.0 on 8/);
    const unknown = hostWindowVerdict({ before: { swapins: null }, after: { swapins: 5 }, seconds: 10 });
    assert.equal(unknown.clean, false, 'an unreadable counter is not evidence of a quiet host');
});

test('GPU samples summarise, and an unavailable timer is null rather than zero', () => {
    assert.equal(summarizeGpuMs(null), null);
    assert.equal(summarizeGpuMs([]), null);
    assert.equal(summarizeGpuMs([9, 9.5, 21]).maxMs, 21);
});
