// What every Station3D browser build shares: the public entry points and the bundled
// third-party versions recorded in build-manifest.json. Used by tools/build-station3d.mjs and bin/station3d-build.mjs.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

// Output name -> source path relative to website/station-3d. `index` is the lazy loader
// entry; loader.js and station3d.css are written by the package build, not bundled.
export const STATION3D_ENTRY_POINTS = Object.freeze({
    index: 'lazy-entry.js',
    debug: 'debug.js',
    host: 'host.js',
    inspection: 'inspection.js',
    planning: 'planning.js',
    'terrain-tools': 'terrain-tools.js',
    'voice-tools': 'voice-tools.js',
    'render-compiler-worker': 'workers/render-compiler-worker.js',
    'building-mesh-worker': 'workers/building-mesh-worker.js',
    'baked-world-shadow-worker': 'core/baked-world-shadow-worker.js',
    'baked-city-worker': 'workers/baked-city-worker.js',
});

// Maps the entry list onto a directory with the given path join function.
export function entryPointsUnder(stationRoot, join = resolve) {
    return Object.fromEntries(Object.entries(STATION3D_ENTRY_POINTS)
        .map(([name, path]) => [name, join(stationRoot, path)]));
}

const BUNDLED_PACKAGES = Object.freeze({
    threeVersion: 'three',
    rapierVersion: '@dimforge/rapier3d-compat',
    tilesRendererVersion: '3d-tiles-renderer',
});

// Version of an installed package as Node would find it from `fromDir` (nearest node_modules up).
export function installedVersion(fromDir, name) {
    for (let dir = resolve(fromDir); ; dir = dirname(dir)) {
        const manifest = resolve(dir, 'node_modules', name, 'package.json');
        if (existsSync(manifest)) {
            const { version } = JSON.parse(readFileSync(manifest, 'utf8'));
            if (typeof version !== 'string' || !version) throw new Error(`${manifest} has no version`);
            return version;
        }
        if (dirname(dir) === dir) throw new Error(`Cannot find installed ${name} from ${fromDir}`);
    }
}

// The installed versions of the bundled runtime libraries, keyed as build-manifest.json records them.
export function bundledVersions(fromDir) {
    return Object.fromEntries(Object.entries(BUNDLED_PACKAGES)
        .map(([key, name]) => [key, installedVersion(fromDir, name)]));
}
