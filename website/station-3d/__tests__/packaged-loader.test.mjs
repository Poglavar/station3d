import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { STATION3D_ENTRY_POINTS } from '../../../bin/lib/build-contract.mjs';

test('consumer install examples pin the release tag and packed version', async () => {
    const root = new URL('../../../', import.meta.url);
    const read = path => readFile(new URL(path, root), 'utf8');
    const pkg = JSON.parse(await read('package.json'));
    const lock = await read('pnpm-lock.yaml');
    assert.match(lock, /^lockfileVersion:\s*['"]?9\.0['"]?/m);
    assert.match(lock, /^importers:\s*\n\n  \.:/m);
    assert.match(lock, /^packages:/m);
    const tag = `${pkg.repository.url}#v${pkg.version}`;
    for (const file of ['README.md', 'docs/consumer-integration.md']) {
        assert.ok((await read(file)).includes(tag), `${file} must pin ${tag}`);
    }
    assert.ok((await read('README.md')).includes(`${pkg.name}-${pkg.version}.tgz`));
});

test('vendored loader marks production independently of its directory name', async () => {
    const [build, facade, emptyWorld] = await Promise.all([
        readFile(new URL('../../../tools/build-station3d.mjs', import.meta.url), 'utf8'),
        readFile(new URL('../lazy-entry.js', import.meta.url), 'utf8'),
        readFile(new URL('../world/public-empty-authored-world.js', import.meta.url), 'utf8'),
    ]);
    assert.match(build, /__station3DProductionBundle\s*=\s*true/);
    assert.match(build, /const publicShellCss/);
    assert.match(build, /vagabond-croatia\.webp/);
    assert.match(build, /radial-gradient/);
    assert.match(facade, /window\.__station3DProductionBundle\s*===\s*true/);
    assert.match(facade, /configuredAssetConfig\.rootUrl/);
    assert.match(facade, /'render-compiler-worker\.js'/);
    assert.match(facade, /'building-mesh-worker\.js'/);
    assert.equal(STATION3D_ENTRY_POINTS['building-mesh-worker'], 'workers/building-mesh-worker.js');
    assert.match(emptyWorld, /groundReady\(\)\s*\{\s*return true/);
    assert.match(emptyWorld, /manageGroundPublications\(\)/);
});
