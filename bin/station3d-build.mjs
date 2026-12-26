#!/usr/bin/env node
// Builds one Station3D browser distribution with an explicit authored-content
// overlay. Engine imports always resolve from this exact package; only logical
// paths named by the consumer manifest may resolve downstream.

import {
    cpSync, existsSync, mkdirSync, readFileSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, normalize, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { bundledVersions, entryPointsUnder } from './lib/build-contract.mjs';
import {
    BUILD_MANIFEST, MISSING_DISTRIBUTION, checkOutputTarget, replaceDirectory,
} from './lib/output-directory.mjs';

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const stationRoot = resolve(packageRoot, 'website/station-3d');
const packageDist = resolve(stationRoot, 'dist');
const argv = process.argv.slice(2);

function argument(name) {
    const index = argv.indexOf(name);
    return index >= 0 ? argv[index + 1] : null;
}

const manifestPath = argument('--overlay-manifest');
const outputArgument = argument('--out-dir');
if (!manifestPath || !outputArgument) {
    console.error('Usage: station3d-build --overlay-manifest <file> --out-dir <directory> [--force]');
    process.exit(2);
}
function fail(message) {
    console.error(`[station3d-build] ${message}`);
    process.exit(1);
}
if (!existsSync(resolve(packageDist, BUILD_MANIFEST))) fail(MISSING_DISTRIBUTION);
// No basename rule here: content distributions use names such as station3d-campaign.
const { target: outdir, problem } = checkOutputTarget({
    targetArg: outputArgument,
    cwd: process.cwd(),
    home: homedir(),
    packageRoot,
    sourceDir: packageDist,
    force: argv.includes('--force'),
    basenames: null,
});
if (problem) fail(problem);

const absoluteManifestPath = resolve(manifestPath);
const manifestRoot = dirname(absoluteManifestPath);
const manifest = JSON.parse(readFileSync(absoluteManifestPath, 'utf8'));
if (manifest.schemaVersion !== 1 || !manifest.overlays || typeof manifest.overlays !== 'object') {
    throw new Error('Overlay manifest must have schemaVersion 1 and an overlays object.');
}

function logicalPath(value) {
    const normalized = normalize(String(value || '')).split(sep).join('/');
    if (!normalized.endsWith('.js') || normalized.startsWith('../') || isAbsolute(normalized)) {
        throw new Error(`Invalid Station3D overlay path: ${value}`);
    }
    return normalized;
}

const overlays = new Map(Object.entries(manifest.overlays).map(([logical, source]) => {
    const target = resolve(manifestRoot, String(source));
    if (!existsSync(target)) throw new Error(`Overlay source does not exist: ${target}`);
    return [logicalPath(logical), target];
}));
function resolveLogical(importerLogical, request) {
    return logicalPath(resolve('/', dirname(importerLogical), request).slice(1));
}

const contentOverlayPlugin = {
    name: 'station3d-content-overlay',
    setup(buildApi) {
        buildApi.onResolve({ filter: /^\./ }, (args) => {
            let importerLogical = null;
            if (args.namespace === 'station3d-source') {
                importerLogical = args.pluginData.logical;
            } else if (args.importer.startsWith(`${stationRoot}${sep}`)) {
                importerLogical = relative(stationRoot, args.importer).split(sep).join('/');
            }
            if (!importerLogical) return null;
            const logical = resolveLogical(importerLogical, args.path);
            const packagePath = resolve(stationRoot, logical);
            const path = overlays.get(logical) || (existsSync(packagePath)
                ? packagePath
                : resolve(dirname(stationRoot), logical));
            if (!existsSync(path)) {
                throw new Error(`Station3D content overlay cannot resolve ${logical}`);
            }
            return { path, namespace: 'station3d-source', pluginData: { logical } };
        });
        buildApi.onResolve({ filter: /^[^./]/, namespace: 'station3d-source' }, (args) => (
            buildApi.resolve(args.path, {
                kind: args.kind,
                resolveDir: packageRoot,
            })
        ));
        buildApi.onLoad({ filter: /\.js$/, namespace: 'station3d-source' }, (args) => ({
            contents: readFileSync(args.path, 'utf8'),
            loader: 'js',
            resolveDir: dirname(args.path),
            pluginData: { logical: args.pluginData.logical },
        }));
    },
};

const packageBuild = JSON.parse(readFileSync(resolve(packageDist, BUILD_MANIFEST), 'utf8'));
// Recorded like the package build, from the libraries this build actually bundles.
const versions = bundledVersions(packageRoot);

const logicalBySource = new Map(
    [...overlays.entries()].map(([logical, source]) => [resolve(source), logical]),
);
function publicEntryPoint(value) {
    if (!value) return null;
    const source = resolve(
        value.startsWith('station3d-source:')
            ? value.slice('station3d-source:'.length)
            : resolve(packageRoot, value),
    );
    const overlayLogical = logicalBySource.get(source);
    if (overlayLogical) return `overlay:${overlayLogical}`;
    if (source.startsWith(`${stationRoot}${sep}`)) {
        return `station3d:${relative(stationRoot, source).split(sep).join('/')}`;
    }
    if (source.startsWith(`${packageRoot}${sep}`)) {
        return `package:${relative(packageRoot, source).split(sep).join('/')}`;
    }
    return null;
}
// Writes the complete distribution into `buildDir`, a sibling of the target that
// replaceDirectory swaps into place only after this succeeds.
let outputs = [];
async function writeDistribution(buildDir) {
    const result = await build({
        absWorkingDir: packageRoot,
        // The same entries as the package build; loader.js and station3d.css are copied below.
        entryPoints: entryPointsUnder(stationRoot),
        outdir: buildDir,
        bundle: true,
        splitting: true,
        format: 'esm',
        platform: 'browser',
        target: ['es2022'],
        minify: true,
        sourcemap: false,
        metafile: true,
        legalComments: 'none',
        treeShaking: true,
        entryNames: '[name]',
        chunkNames: 'chunks/[name]-[hash]',
        assetNames: 'assets/[name]-[hash]',
        define: { 'process.env.NODE_ENV': '"production"',
            __STATION3D_PACKAGED_ASSETS__: JSON.stringify((packageBuild.runtimeAssets || []).map(asset => asset.file)) },
        plugins: [contentOverlayPlugin],
    });

    cpSync(resolve(packageDist, 'draco'), resolve(buildDir, 'draco'), { recursive: true });
    for (const name of ['loader.js', 'station3d.css']) {
        cpSync(resolve(packageDist, name), resolve(buildDir, name));
    }
    for (const asset of packageBuild.runtimeAssets || []) {
        const source = resolve(packageDist, asset.file);
        const target = resolve(buildDir, asset.file);
        mkdirSync(dirname(target), { recursive: true });
        cpSync(source, target);
    }

    // esbuild's relative output keys use absWorkingDir, not the consumer's cwd.
    outputs = Object.entries(result.metafile.outputs).map(([file, metadata]) => ({
        file: relative(buildDir, resolve(packageRoot, file)).split(sep).join('/'),
        bytes: metadata.bytes,
        entryPoint: publicEntryPoint(metadata.entryPoint),
    })).sort((a, b) => a.file.localeCompare(b.file));
    writeFileSync(resolve(buildDir, BUILD_MANIFEST), `${JSON.stringify({
        schemaVersion: 1,
        packageVersion: JSON.parse(readFileSync(resolve(packageRoot, 'package.json'), 'utf8')).version,
        ...versions,
        contentOverlay: [...overlays.keys()],
        outputs,
        runtimeAssets: packageBuild.runtimeAssets || [],
    }, null, 2)}\n`);
}
await replaceDirectory(outdir, writeDistribution);

console.error(`[station3d-build] ${outputs.length} JS outputs with ${overlays.size} explicit content overlays`);
console.error(`[station3d-build] wrote ${outdir}`);
