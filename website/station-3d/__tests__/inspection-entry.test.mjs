import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { STATION3D_ENTRY_POINTS } from '../../../bin/lib/build-contract.mjs';

test('inspection helpers have a separately bundled public entry', async () => {
    // The entry itself, imported: a name in a comment must not satisfy this.
    const [entry, packageJson, verifier] = await Promise.all([
        import('../inspection.js'),
        readFile(new URL('../../../package.json', import.meta.url), 'utf8'),
        readFile(new URL('../../../tools/verify-package.mjs', import.meta.url), 'utf8'),
    ]);
    for (const name of ['entityKeyForFeature', 'createEntitySelectionStore', 'normalizeTrackCollection']) {
        assert.equal(typeof entry[name], 'function', `inspection.js must export function ${name}`);
    }
    // tools/build-station3d.mjs bundles exactly these entries (entryPointsUnder).
    assert.equal(STATION3D_ENTRY_POINTS.inspection, 'inspection.js');
    assert.equal(JSON.parse(packageJson).exports['./inspection'], './website/station-3d/dist/inspection.js');
    assert.match(verifier, /dist\/inspection\.js/);
});
