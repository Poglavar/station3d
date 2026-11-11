// The optional provider settings: a photoreal token, a proposal backend, and the two data-egress switches.
import test from 'node:test';
import assert from 'node:assert/strict';

// The live weather client wires itself to page events when it loads, so a minimal page exists first.
const page = new EventTarget();
page.location = { search: '', pathname: '/demo/' };
globalThis.window = page;

const { configureWorldProvider, createWorldProviderConfiguration } = await import('../core/api.js');
const { installTelemetry } = await import('../core/telemetry.js');
const { refreshLiveWeather } = await import('../core/live-weather-client.js');

const configure = options => createWorldProviderConfiguration(options);

test('every option is off or default until a product sets it', () => {
    const provider = configure({});
    assert.equal(provider.photoreal, null);
    assert.equal(provider.proposals, null);
    assert.equal(provider.liveWeather, true);
    assert.equal(provider.telemetry, true);
});

test('a photoreal token and asset are taken as given and frozen', () => {
    const provider = configure({ photoreal: { ionToken: '  product-token  ', assetId: 96188 } });
    assert.deepEqual(provider.photoreal, { ionToken: 'product-token', assetId: 96188 });
    assert.equal(Object.isFrozen(provider.photoreal), true);
    assert.deepEqual(configure({ photoreal: { ionToken: 'product-token' } }).photoreal,
        { ionToken: 'product-token', assetId: null });
});

test('a malformed photoreal setting is refused', () => {
    assert.throws(() => configure({ photoreal: {} }), /photoreal\.ionToken/);
    assert.throws(() => configure({ photoreal: { ionToken: '   ' } }), /photoreal\.ionToken/);
    assert.throws(() => configure({ photoreal: { ionToken: 'token', assetId: '96188' } }), /photoreal\.assetId/);
    assert.throws(() => configure({ photoreal: { ionToken: 'token', assetId: 0 } }), /photoreal\.assetId/);
    assert.throws(() => configure({ photoreal: 'token' }), /photoreal must be an object/);
});

test('a proposal backend is a root-relative or HTTP(S) base, normalized like the data API', () => {
    assert.deepEqual(configure({ proposals: { apiBaseUrl: 'https://plans.example/api/' } }).proposals,
        { apiBaseUrl: 'https://plans.example/api' });
    assert.deepEqual(configure({ proposals: { apiBaseUrl: '/plans' } }).proposals, { apiBaseUrl: '/plans' });
    assert.throws(() => configure({ proposals: { apiBaseUrl: '//plans.example/api' } }), /root-relative or HTTP\(S\)/);
    assert.throws(() => configure({ proposals: {} }), /proposals\.apiBaseUrl must be a non-empty string/);
});

test('the switches accept only true or false', () => {
    assert.equal(configure({ liveWeather: false }).liveWeather, false);
    assert.equal(configure({ telemetry: false }).telemetry, false);
    assert.throws(() => configure({ liveWeather: 'no' }), /liveWeather must be true or false/);
    assert.throws(() => configure({ liveWeather: null }), /liveWeather must be true or false/);
    assert.deepEqual(configure({ telemetry: { url: 'https://stats.example/collect' } }).telemetry,
        { url: 'https://stats.example/collect' });
    assert.throws(() => configure({ telemetry: 'off' }), /telemetry must be an object/);
    assert.throws(() => configure({ telemetry: {} }), /telemetry\.url must be a non-empty string/);
});

// A page object for one telemetry install: records where each batch is sent.
function telemetryPage() {
    const sent = [];
    const win = new EventTarget();
    win.location = { search: '', pathname: '/demo/' };
    win.navigator = { sendBeacon: (target) => { sent.push(target); return true; } };
    return { win, sent };
}

test('telemetry goes to the provider endpoint by default', (t) => {
    t.after(() => configureWorldProvider());
    configureWorldProvider({ apiBaseUrl: '/world-api' });
    const { win, sent } = telemetryPage();
    installTelemetry({ win }).flush();
    assert.deepEqual(sent, ['/world-api/telemetry']);
});

test('telemetry switched off sends nothing', (t) => {
    t.after(() => configureWorldProvider());
    configureWorldProvider({ apiBaseUrl: '/world-api', telemetry: false });
    const { win, sent } = telemetryPage();
    const handle = installTelemetry({ win });
    handle.track('mode_open', { mode: 'walk' });
    assert.equal(handle.flush(), 2, 'the queued events are drained');
    assert.deepEqual(sent, [], 'and none of them leaves the page');
});

test('telemetry follows a sink the product names', (t) => {
    t.after(() => configureWorldProvider());
    configureWorldProvider({ apiBaseUrl: '/world-api', telemetry: { url: 'https://stats.example/collect' } });
    const { win, sent } = telemetryPage();
    installTelemetry({ win }).flush();
    assert.deepEqual(sent, ['https://stats.example/collect']);
});

test('live weather asks the weather service only when it is allowed to', async (t) => {
    const originalFetch = globalThis.fetch;
    const requests = [];
    globalThis.fetch = async (target) => { requests.push(String(target)); throw new Error('no network in tests'); };
    t.after(() => { globalThis.fetch = originalFetch; configureWorldProvider(); });

    // The session reports where it is, as the engine does while a session is open.
    page.dispatchEvent(new CustomEvent('station3d:location', { detail: { lat: 48.8566, lon: 2.3522 } }));

    configureWorldProvider({ liveWeather: false });
    await refreshLiveWeather({ force: true });
    assert.deepEqual(requests, [], 'switched off, the position is not sent anywhere');

    configureWorldProvider({ liveWeather: true });
    await refreshLiveWeather({ force: true });
    assert.equal(requests.length, 1);
    assert.match(requests[0], /^https:\/\/api\.open-meteo\.com\/v1\/forecast\?latitude=48\.85660&longitude=2\.35220/);
});
