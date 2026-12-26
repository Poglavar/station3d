// Headless tests for the output-directory guard and atomic replacement shared by
// station3d-vendor and station3d-build.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';

import { outputTargetProblem, readTargetFacts, replaceDirectory } from '../../../bin/lib/output-directory.mjs';

const base = {
    cwd: '/work/app',
    home: '/home/dev',
    packageRoot: '/work/app/node_modules/station3d',
    sourceDir: '/work/app/node_modules/station3d/website/station-3d/dist',
    force: false,
    basenames: null,
};
const missing = { exists: false };
const empty = { exists: true, isDirectory: true, isEmpty: true, hasGit: false, hasBuildManifest: false };
const foreign = { exists: true, isDirectory: true, isEmpty: false, hasGit: false, hasBuildManifest: false };
const previous = { exists: true, isDirectory: true, isEmpty: false, hasGit: false, hasBuildManifest: true };

function problem(target, facts, extra = {}) {
    return outputTargetProblem({ ...base, ...extra, target, facts });
}

test('new, empty and (with --force) previous Station3D directories are accepted', () => {
    assert.equal(problem('/work/app/public/station3d-content', missing), null);
    assert.equal(problem('/work/app/public/station3d-content', missing, { force: true }), null);
    assert.equal(problem('/work/app/public/station3d-content', empty), null);
    assert.equal(problem('/work/app/public/station3d-content', previous, { force: true }), null);
});

test('a previous Station3D output needs --force', () => {
    assert.match(problem('/work/app/public/station3d', previous), /pass --force/);
});

test('a non-empty directory without build-manifest.json is refused even with --force', () => {
    const message = problem('/work/app/src/station3d', foreign, { force: true, basenames: ['station3d'] });
    assert.match(message, /\/work\/app\/src\/station3d/);
    assert.match(message, /no build-manifest\.json/);
});

test('root, home, cwd, package root, their ancestors and the source distribution are refused', () => {
    assert.match(problem('/', missing, { force: true }), /filesystem root/);
    assert.match(problem('/home/dev', previous, { force: true }), /home directory/);
    assert.match(problem('/home', previous, { force: true }), /home directory/);
    assert.match(problem('/work/app', previous, { force: true }), /current directory/);
    assert.match(problem('/work', previous, { force: true }), /current directory/);
    const elsewhere = { ...base, cwd: '/other' };
    assert.match(outputTargetProblem({
        ...elsewhere, target: base.packageRoot, facts: previous, force: true,
    }), /Station3D package/);
    assert.match(outputTargetProblem({
        ...elsewhere, target: '/work/app/node_modules', facts: previous, force: true,
    }), /Station3D package/);
    assert.match(problem(base.sourceDir, previous, { force: true }), /package's own distribution/);
});

test('a sibling sharing a name prefix with cwd is not mistaken for its ancestor', () => {
    assert.equal(problem('/work/app-dist', missing), null);
});

test('directories holding .git and files are refused', () => {
    assert.match(problem('/work/app/public/station3d', { ...previous, hasGit: true }, { force: true }), /\.git/);
    assert.match(problem('/work/app/public/station3d', { exists: true, isDirectory: false }), /not a directory/);
});

test('vendor basename rule is applied only when basenames are given', () => {
    const basenames = ['station3d', 'station-3d'];
    assert.match(problem('/work/app/public/vendor', missing, { basenames }), /must be named station3d or station-3d/);
    assert.equal(problem('/work/app/public/Station-3D', missing, { basenames }), null);
    assert.equal(problem('/work/app/public/vendor', missing), null);
});

function scratch(t) {
    const root = mkdtempSync(resolve(tmpdir(), 'station3d-output-dir-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    return root;
}

test('readTargetFacts reports what the guard needs', (t) => {
    const root = scratch(t);
    assert.deepEqual(readTargetFacts(resolve(root, 'absent')), { exists: false });
    mkdirSync(resolve(root, 'out'));
    assert.equal(readTargetFacts(resolve(root, 'out')).isEmpty, true);
    writeFileSync(resolve(root, 'out/build-manifest.json'), '{}\n');
    assert.equal(readTargetFacts(resolve(root, 'out')).hasBuildManifest, true);
});

test('a failing producer leaves the previous directory intact and no temporary directory', async (t) => {
    const root = scratch(t);
    const target = resolve(root, 'station3d');
    mkdirSync(target);
    writeFileSync(resolve(target, 'build-manifest.json'), 'old\n');
    await assert.rejects(replaceDirectory(target, (temp) => {
        writeFileSync(resolve(temp, 'build-manifest.json'), 'half\n');
        throw new Error('copy failed');
    }), /copy failed/);
    assert.equal(readFileSync(resolve(target, 'build-manifest.json'), 'utf8'), 'old\n');
    assert.deepEqual(readdirSync(root), ['station3d']);
});

test('a successful producer replaces the directory and leaves nothing behind', async (t) => {
    const root = scratch(t);
    const target = resolve(root, 'station3d');
    mkdirSync(target);
    writeFileSync(resolve(target, 'stale.js'), 'old\n');
    await replaceDirectory(target, async (temp) => {
        writeFileSync(resolve(temp, 'index.js'), 'new\n');
    });
    assert.deepEqual(readdirSync(target), ['index.js']);
    assert.deepEqual(readdirSync(root), ['station3d']);
});

test('replacement creates a target that did not exist, including its parent', async (t) => {
    const root = scratch(t);
    const target = resolve(root, 'public/station3d');
    await replaceDirectory(target, (temp) => writeFileSync(resolve(temp, 'index.js'), 'new\n'));
    assert.equal(existsSync(resolve(target, 'index.js')), true);
    assert.deepEqual(readdirSync(resolve(root, 'public')), ['station3d']);
});

test('the published directory has ordinary directory permissions, not a private temporary one', async (t) => {
    const root = scratch(t);
    const ordinary = resolve(root, 'ordinary');
    mkdirSync(ordinary);
    const target = resolve(root, 'station3d');
    await replaceDirectory(target, (temp) => writeFileSync(resolve(temp, 'index.js'), 'new\n'));
    // Whatever the umask is, the output must be as readable as a directory made the usual way.
    assert.equal(statSync(target).mode & 0o777, statSync(ordinary).mode & 0o777);
});
