// The city tile baker runs in Node from the installed package: everything it imports must ship.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const pkg = JSON.parse(await readFile(new URL('../../../package.json', import.meta.url), 'utf8'));

test('the baker is exported and its sources ship as modules', () => {
    assert.equal(pkg.exports['./city-tile-baker'], './tools/lib/city-tile-baker.mjs');
    for (const file of ['tools/lib/city-tile-baker.mjs', 'website/station-3d/**/*.js', 'website/station-3d/package.json']) assert.ok(pkg.files.includes(file), file);
});
