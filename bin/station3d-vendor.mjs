#!/usr/bin/env node
// Copies the complete built browser distribution into a web application's public tree.
import { cpSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    BUILD_MANIFEST, MISSING_DISTRIBUTION, checkOutputTarget, replaceDirectory,
} from './lib/output-directory.mjs';

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const source = resolve(packageRoot, 'website/station-3d/dist');
const args = process.argv.slice(2);
const force = args.includes('--force');
const targetArg = args.find(arg => arg !== '--force');
if (!targetArg || targetArg === '--help' || targetArg === '-h') {
    console.log('Usage: station3d-vendor [--force] <public-directory>');
    process.exit(targetArg ? 0 : 1);
}
function fail(message) {
    console.error(`[station3d-vendor] ${message}`);
    process.exit(1);
}
if (!existsSync(resolve(source, BUILD_MANIFEST))) fail(MISSING_DISTRIBUTION);
// A dedicated station3d/station-3d directory that is new, empty or a previous Station3D copy.
const { target, problem } = checkOutputTarget({
    targetArg,
    cwd: process.cwd(),
    home: homedir(),
    packageRoot,
    sourceDir: source,
    force,
    basenames: ['station3d', 'station-3d'],
});
if (problem) fail(problem);
await replaceDirectory(target, (temp) => cpSync(source, temp, { recursive: true }));
console.error(`[station3d-vendor] copied ${source} -> ${target}`);
