// Covers the engine-owned host configuration without importing a downstream application.
import assert from 'node:assert/strict';
import test from 'node:test';

import { configureSessionHost, getSessionHost } from '../core/session-host.js';

test('every host has the More menu; one with a routing callback takes the view changes itself', () => {
    const own = { plannedBuildingsLabel: null, projects: [], actions: [], onChange: null };
    assert.deepEqual(configureSessionHost({}).explorerControls, own);
    assert.deepEqual(configureSessionHost({ explorerControls: {} }).explorerControls, own);
    const calls = [];
    const config = { plannedBuildingsLabel: '  Developments ', onChange: view => calls.push(view) };
    const { explorerControls } = configureSessionHost({ explorerControls: config });
    config.plannedBuildingsLabel = 'overwritten';
    assert.equal(explorerControls.plannedBuildingsLabel, 'Developments');
    assert.ok(Object.isFrozen(explorerControls));
    explorerControls.onChange({ reopen: false });
    assert.deepEqual(calls, [{ reopen: false }]);
    configureSessionHost({});
});

test('About links must be named HTTP links and cannot change after configuration', () => {
    const projects = [{ name: ' Sample ', url: 'https://example.org' }];
    const set = projects => configureSessionHost({ explorerControls: { onChange() {}, projects } });
    const saved = set(projects).explorerControls.projects;
    projects[0].name = 'Different';
    assert.deepEqual(saved, [{ name: 'Sample', url: 'https://example.org/' }]);
    assert.ok(Object.isFrozen(saved[0]) && Object.isFrozen(saved));
    assert.throws(() => set([{ name: 'Malformed', url: 'javascript:alert(1)' }]), /HTTP/);
    assert.throws(() => set([{ url: 'https://example.org' }]), /name/);
    configureSessionHost({});
});

test('a host can put its own entries in the More menu', () => {
    const opened = [];
    const set = actions => configureSessionHost({ explorerControls: { actions } }).explorerControls.actions;
    const [action] = set([{ icon: '⚙', label: ' Settings ', onSelect: () => opened.push(1) }]);
    action.onSelect();
    assert.deepEqual([action.icon, action.label, opened], ['⚙', 'Settings', [1]]);
    assert.throws(() => set([{ label: 'No action' }]), /onSelect/);
    assert.throws(() => set([{ onSelect() {} }]), /label/);
    configureSessionHost({});
});

test('host configuration is immutable and preserves only supported callbacks', () => {
    const onExit = () => {};
    const host = configureSessionHost({
        basePath: '/world',
        name: 'Demo host',
        onExit,
        loadingScreen: {
            logoUrl: ' /brand.svg ',
            logoAlt: ' Demo brand ',
            background: ' #102030 ',
            foreground: '#f8fafc',
            accent: '#38bdf8',
            ignored: 'host-private',
        },
        devOverlays: false,
        campaigns: false,
        ignored: 'host-private',
    });
    assert.deepEqual(host, {
        basePath: '/world',
        name: 'Demo host',
        onExit,
        loadingScreen: {
            logoUrl: '/brand.svg',
            logoAlt: 'Demo brand',
            background: '#102030',
            foreground: '#f8fafc',
            accent: '#38bdf8',
        },
        explorerControls: { plannedBuildingsLabel: null, projects: [], actions: [], onChange: null },
        language: null,
        devOverlays: false,
        campaigns: false,
    });
    assert.equal(Object.isFrozen(host), true);
    assert.equal(Object.isFrozen(host.loadingScreen), true);
    assert.equal(getSessionHost(), host);
    assert.equal(configureSessionHost({ language: ' EN ' }).language, 'en');
});

test('loading-screen branding is optional and empty values collapse to null', () => {
    assert.equal(configureSessionHost({}).loadingScreen, null);
    assert.equal(configureSessionHost({ loadingScreen: { logoUrl: '  ' } }).loadingScreen, null);
});

test('host diagnostics default on unless the embedding application opts out', () => {
    assert.equal(configureSessionHost({}).devOverlays, true);
    assert.equal(configureSessionHost({ devOverlays: false }).devOverlays, false);
});

test('campaigns remain available by default and a product host can opt out', () => {
    assert.equal(configureSessionHost({}).campaigns, true);
    assert.equal(configureSessionHost({ campaigns: false }).campaigns, false);
});
