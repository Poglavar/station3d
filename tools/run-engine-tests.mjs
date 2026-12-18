// Runs the positive manifest of tests owned by the extracted engine.
import { readdirSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const manifest = JSON.parse(readFileSync(resolve(repoRoot, 'tests/engine-owned.json'), 'utf8'));
if (!Array.isArray(manifest.tests) || manifest.tests.length === 0) {
    throw new Error('tests/engine-owned.json must contain at least one test');
}
const testRoot = resolve(repoRoot, 'website/station-3d');
// Keep ownership explicit. A newly added test must also be listed for CI.
const files = new Set(readdirSync(resolve(testRoot, '__tests__'), { recursive: true })
    .filter(file => /\.test\.[cm]?js$/.test(file))
    .map(file => `__tests__/${file.replaceAll('\\', '/')}`));
for (const file of manifest.tests) {
    if (!files.delete(file)) throw new Error(`Missing or duplicate test in tests/engine-owned.json: ${file}`);
}
if (files.size) throw new Error(`Tests absent from tests/engine-owned.json: ${[...files].join(', ')}`);
if (process.argv.includes('--check-manifest')) {
    console.error(`Engine test manifest covers ${manifest.tests.length} files`);
    process.exit(0);
}
const result = spawnSync(process.execPath, ['--test', ...manifest.tests], {
    cwd: testRoot,
    stdio: 'inherit',
});
process.exitCode = result.status ?? 1;
