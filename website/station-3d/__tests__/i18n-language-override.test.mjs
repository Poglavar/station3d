import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';

import { parseLanguageOverride } from '../core/i18n.js';

test('campaign links can select a supported UI language deterministically', () => {
    assert.equal(parseLanguageOverride('?st3d=campaign&lang=hr'), 'hr');
    assert.equal(parseLanguageOverride('?lang=EN'), 'en');
    assert.equal(parseLanguageOverride('?lang=de'), null);
    assert.equal(parseLanguageOverride('?lang='), null);
    assert.equal(parseLanguageOverride(''), null);
});

test('the host and lazy bundle share a language change before translating their UI', async () => {
    const previousWindow = globalThis.window;
    globalThis.window = new EventTarget();
    window.location = { search: '?lang=hr' };
    try {
        const source = new URL('../core/i18n.js', import.meta.url);
        source.search = 'host-language-test';
        const host = await import(source.href);
        source.search = 'bundle-language-test';
        const bundle = await import(source.href);
        assert.equal(host.getLang(), 'hr');
        assert.equal(bundle.getLang(), 'hr');
        const seen = [];
        const off = bundle.onLangChange(() => seen.push(bundle.t('explorer.campaign')));
        host.setLang('en');
        assert.deepEqual(seen, ['Campaign']);
        assert.equal(bundle.getLang(), 'en');
        off();
    } finally {
        globalThis.window = previousWindow;
    }
});

// A Croatian site about Croatian cities defaults to Croatian. Only a browser
// that actually asks for English gets English.
test('a fresh profile falls back to Croatian, and an English browser still gets English', async () => {
    const source = await readFile(new URL('../core/i18n.js', import.meta.url), 'utf8');
    // The stored choice and the ?lang= override are read before this point;
    // what is left is the default for someone who has never chosen.
    const fallback = source.slice(source.indexOf('function detectLang'), source.indexOf('export function getLang'));
    assert.match(fallback, /return 'hr';/, 'a visitor who has never chosen gets Croatian');
    assert.doesNotMatch(fallback, /navigator\.language/, 'the browser language does not get a vote');
    assert.match(fallback, /parseLanguageOverride/, 'but a ?lang= link still wins');
    assert.match(fallback, /localStorage\.getItem\(STORAGE_KEY\)/, 'and so does a saved choice');
});

// Each test gets its own instance of the language module (its cache is module state) on a
// minimal page; the session host module is shared, as it is inside one engine build.
async function freshLanguageModule(tag, search = '') {
    globalThis.window = new EventTarget();
    window.location = { search };
    const source = new URL('../core/i18n.js', import.meta.url);
    source.search = tag;
    return import(source.href);
}

test('a host names the language its visitors start in', async (t) => {
    const previousWindow = globalThis.window;
    const { configureSessionHost } = await import('../core/session-host.js');
    t.after(() => { globalThis.window = previousWindow; configureSessionHost(); });

    configureSessionHost({ name: 'English product', language: 'EN' });
    const english = await freshLanguageModule('host-default-en');
    assert.equal(english.getLang(), 'en');
    assert.equal(english.t('explorer.campaign'), 'Campaign');

    configureSessionHost({ name: 'No preference' });
    const unset = await freshLanguageModule('host-default-unset');
    assert.equal(unset.getLang(), 'hr', 'without a host language the built-in default applies');
});

test('a link and the visitor\'s own choice outrank the host language', async (t) => {
    const previousWindow = globalThis.window;
    const { configureSessionHost } = await import('../core/session-host.js');
    t.after(() => { globalThis.window = previousWindow; configureSessionHost(); });

    configureSessionHost({ language: 'en' });
    const linked = await freshLanguageModule('host-vs-link', '?lang=hr');
    assert.equal(linked.getLang(), 'hr', 'a ?lang= link wins');

    const toggled = await freshLanguageModule('host-vs-toggle');
    assert.equal(toggled.getLang(), 'en');
    toggled.setLang('hr');
    assert.equal(toggled.getLang(), 'hr');
    // The host is configured again (a second product view on the same page).
    configureSessionHost({ language: 'en' });
    assert.equal(toggled.getLang(), 'hr', 'the visitor\'s choice survives a host reconfiguration');
});

test('a host configured after the first lookup still gets its language', async (t) => {
    const previousWindow = globalThis.window;
    const { configureSessionHost } = await import('../core/session-host.js');
    t.after(() => { globalThis.window = previousWindow; configureSessionHost(); });

    configureSessionHost();
    const late = await freshLanguageModule('host-configured-late');
    assert.equal(late.getLang(), 'hr');
    // Text is already on screen in the first language; it must be told to redraw.
    const redraws = [];
    const off = late.onLangChange(code => redraws.push(`${code}: ${late.t('explorer.campaign')}`));
    configureSessionHost({ language: 'en' });
    assert.equal(late.getLang(), 'en');
    assert.deepEqual(redraws, ['en: Campaign']);
    // Configuring again without a change announces nothing.
    configureSessionHost({ language: 'en' });
    assert.deepEqual(redraws, ['en: Campaign']);
    off();
});

test('a host language the engine does not carry is reported and ignored', async (t) => {
    const previousWindow = globalThis.window;
    const originalWarn = console.warn;
    const warnings = [];
    console.warn = (...args) => warnings.push(args.join(' '));
    const { configureSessionHost } = await import('../core/session-host.js');
    t.after(() => { globalThis.window = previousWindow; console.warn = originalWarn; configureSessionHost(); });

    configureSessionHost({ language: 'de' });
    const unavailable = await freshLanguageModule('host-unavailable');
    assert.equal(unavailable.getLang(), 'hr');
    assert.equal(unavailable.getLang(), 'hr');
    assert.equal(warnings.length, 1, 'reported once, not on every lookup');
    assert.match(warnings[0], /"de" is not available \(en, hr\)/);
});
