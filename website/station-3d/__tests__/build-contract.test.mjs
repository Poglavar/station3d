// Headless tests for the entry list and bundled-version lookup shared by the package
// build and station3d-build.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';

import {
    STATION3D_ENTRY_POINTS, bundledVersions, entryPointsUnder, installedVersion,
} from '../../../bin/lib/build-contract.mjs';

test('every dist export in package.json is a shared build entry', () => {
    const pkg = JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8'));
    const distEntries = Object.values(pkg.exports)
        .map(path => path.match(/^\.\/website\/station-3d\/dist\/(.+)\.js$/)?.[1])
        .filter(name => name && name !== 'loader');
    for (const name of distEntries) assert.ok(STATION3D_ENTRY_POINTS[name], `missing entry ${name}`);
    assert.equal(STATION3D_ENTRY_POINTS['terrain-tools'], 'terrain-tools.js');
    assert.equal(STATION3D_ENTRY_POINTS['voice-tools'], 'voice-tools.js');
    assert.equal(entryPointsUnder('website/station-3d', (root, path) => `${root}/${path}`).index,
        'website/station-3d/lazy-entry.js');
});

test('installed versions are read from the nearest node_modules and a missing one throws', (t) => {
    const root = mkdtempSync(resolve(tmpdir(), 'station3d-build-contract-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const packageRoot = resolve(root, 'node_modules/station3d');
    mkdirSync(packageRoot, { recursive: true });
    for (const [name, version] of [
        ['three', '0.184.0'], ['@dimforge/rapier3d-compat', '0.19.3'], ['3d-tiles-renderer', '0.5.0'],
    ]) {
        mkdirSync(resolve(root, 'node_modules', name), { recursive: true });
        writeFileSync(resolve(root, 'node_modules', name, 'package.json'), JSON.stringify({ version }));
    }
    // A copy nested in the package wins over the hoisted one, as in Node resolution.
    mkdirSync(resolve(packageRoot, 'node_modules/three'), { recursive: true });
    writeFileSync(resolve(packageRoot, 'node_modules/three/package.json'), '{"version":"0.185.0"}');
    assert.deepEqual(bundledVersions(packageRoot), {
        threeVersion: '0.185.0', rapierVersion: '0.19.3', tilesRendererVersion: '0.5.0',
    });
    assert.throws(() => installedVersion(packageRoot, 'not-installed-station3d-fixture'), /Cannot find installed/);
});
