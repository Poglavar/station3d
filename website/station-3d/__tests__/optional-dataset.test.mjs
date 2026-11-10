// An optional provider dataset: absent is quiet, a failure is reported and retried, and the address follows the provider.
import test from 'node:test';
import assert from 'node:assert/strict';

import { createOptionalDataset } from '../core/optional-dataset.js';

const json = (payload, status = 200) => ({
    ok: status >= 200 && status < 300,
    status,
    headers: { get: name => (name === 'content-type' ? 'application/json' : null) },
    json: async () => payload,
});

function harness(responses, { base = '/api' } = {}) {
    const requests = [];
    const state = { base, clock: 0 };
    const dataset = createOptionalDataset({
        label: 'test-dataset',
        url: () => `${state.base}/facade-openings`,
        parse: payload => payload.buildings,
        fetchImpl: async (target) => {
            requests.push(target);
            const next = responses.shift();
            if (next instanceof Error) throw next;
            return next;
        },
        now: () => state.clock,
        retryCooldownMs: 1000,
    });
    return { dataset, requests, state };
}

function silenceWarnings(t) {
    const original = console.warn;
    const warnings = [];
    console.warn = (...args) => warnings.push(args);
    t.after(() => { console.warn = original; });
    return warnings;
}

test('a served dataset is loaded once and shared by later callers', async () => {
    const { dataset, requests } = harness([json({ buildings: { 7: 'openings' } })]);
    assert.equal(dataset.value(), null);
    assert.equal(dataset.settled(), false);
    const [first, second] = await Promise.all([dataset.ensure(), dataset.ensure()]);
    assert.deepEqual(first, { 7: 'openings' });
    assert.equal(second, first);
    assert.equal(await dataset.ensure(), first);
    assert.deepEqual(requests, ['/api/facade-openings']);
    assert.equal(dataset.settled(), true);
});

test('a provider that does not serve the dataset is asked once and not reported', async (t) => {
    const warnings = silenceWarnings(t);
    const { dataset, requests, state } = harness([json(null, 404)]);
    assert.equal(await dataset.ensure(), null);
    state.clock = 10 * 60 * 1000;
    assert.equal(await dataset.ensure(), null);
    assert.equal(requests.length, 1, 'absence is remembered: no request per session');
    assert.equal(warnings.length, 0);
    assert.equal(dataset.settled(), true);
});

test('a page shell answering with HTML is treated as not served', async (t) => {
    const warnings = silenceWarnings(t);
    const { dataset } = harness([{
        ok: true,
        status: 200,
        headers: { get: () => 'text/html; charset=utf-8' },
        json: async () => { throw new SyntaxError('Unexpected token <'); },
    }]);
    assert.equal(await dataset.ensure(), null);
    assert.equal(warnings.length, 0);
});

test('a failed load is reported, then retried after the cooldown instead of staying empty', async (t) => {
    const warnings = silenceWarnings(t);
    const { dataset, requests, state } = harness([
        json(null, 502),
        json({ buildings: { 7: 'openings' } }),
    ]);
    assert.equal(await dataset.ensure(), null);
    assert.equal(warnings.length, 1);
    assert.match(String(warnings[0][1]), /HTTP 502/);

    // Inside the cooldown the failure is not hammered.
    state.clock = 500;
    assert.equal(await dataset.ensure(), null);
    assert.equal(requests.length, 1);

    state.clock = 1000;
    assert.deepEqual(await dataset.ensure(), { 7: 'openings' });
    assert.equal(requests.length, 2);
    assert.deepEqual(dataset.value(), { 7: 'openings' });
});

test('a network error never rejects the caller', async (t) => {
    silenceWarnings(t);
    const { dataset } = harness([new TypeError('fetch failed')]);
    assert.equal(await dataset.ensure(), null);
});

test('the address is read at load time, so a reconfigured provider is followed', async () => {
    const { dataset, requests, state } = harness([
        json({ buildings: { 1: 'first world' } }),
        json({ buildings: { 2: 'second world' } }),
    ]);
    assert.deepEqual(await dataset.ensure(), { 1: 'first world' });
    state.base = 'https://world.example/api';
    assert.deepEqual(await dataset.ensure(), { 2: 'second world' });
    assert.deepEqual(requests, ['/api/facade-openings', 'https://world.example/api/facade-openings']);
});

test('an answer for an address that was replaced while loading is discarded', async () => {
    let releaseFirst;
    const firstAnswer = new Promise((resolve) => { releaseFirst = resolve; });
    const requests = [];
    const state = { base: '/api' };
    const dataset = createOptionalDataset({
        label: 'test-dataset',
        url: () => `${state.base}/facade-openings`,
        parse: payload => payload.buildings,
        fetchImpl: (target) => {
            requests.push(target);
            return target.startsWith('/api/')
                ? firstAnswer
                : Promise.resolve(json({ buildings: { 2: 'second world' } }));
        },
    });
    const first = dataset.ensure();
    state.base = '/other';
    const second = dataset.ensure();
    releaseFirst(json({ buildings: { 1: 'first world' } }));
    await Promise.all([first, second]);
    assert.deepEqual(dataset.value(), { 2: 'second world' });
});
