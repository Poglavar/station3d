// Every name an engine file uses is declared, imported or a known browser global.
// v1.13.0 lost the declaration of `zoom` in baked-city.js: it bundled and passed every test,
// and no city loaded. esbuild's `define` replaces only names that nothing in the file declares.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, relative } from 'node:path';
import { transform } from 'esbuild';

const root = fileURLToPath(new URL('../', import.meta.url));
const SKIPPED = new Set(['dist', '__tests__', 'node_modules', 'vendor', 'assets', 'models', 'draco', 'audio']);
// The last one is set by the bundle build itself (tools/build-station3d.mjs).
const BROWSER_GLOBALS = new Set(`window document self location history screen localStorage sessionStorage
    requestAnimationFrame cancelAnimationFrame requestIdleCallback cancelIdleCallback getComputedStyle matchMedia
    Image Audio AudioContext OfflineAudioContext Path2D DOMMatrix OffscreenCanvas ImageData ImageBitmap createImageBitmap
    HTMLElement HTMLCanvasElement HTMLImageElement HTMLVideoElement HTMLInputElement HTMLSelectElement HTMLTextAreaElement
    Element Node KeyboardEvent MouseEvent PointerEvent TouchEvent WheelEvent ResizeObserver IntersectionObserver
    MutationObserver Worker FileReader XMLHttpRequest DOMParser CSS caches indexedDB WorkerGlobalScope
    DedicatedWorkerGlobalScope importScripts SpeechSynthesisUtterance speechSynthesis MediaRecorder
    WebGLRenderingContext WebGL2RenderingContext innerWidth innerHeight devicePixelRatio alert confirm prompt
    addEventListener removeEventListener
    __STATION3D_PACKAGED_ASSETS__`.split(/\s+/));
// Not names that `define` can replace: the language's own words.
const WORDS = new Set(`arguments await async break case catch class const continue debugger default delete do else enum
    export extends false finally for function if import in instanceof let new null of return static super switch this
    throw true try typeof var void while with yield undefined NaN Infinity`.split(/\s+/));

async function undefinedNames(source) {
    const names = new Set(source.match(/(?<![\w$.])[A-Za-z_$][\w$]*/g) || []);
    const define = {};
    for (const name of names) {
        if (WORDS.has(name) || name in globalThis || BROWSER_GLOBALS.has(name)) continue;
        define[name] = `__undefined_${name}`;
    }
    const { code } = await transform(source, { loader: 'js', format: 'esm', define, logLevel: 'silent' });
    return [...new Set([...code.matchAll(/\b__undefined_([\w$]+)/g)].map(match => match[1]))];
}

function engineFiles(dir = root) {
    return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        if (entry.isDirectory()) return SKIPPED.has(entry.name) ? [] : engineFiles(join(dir, entry.name));
        return /\.m?js$/.test(entry.name) ? [join(dir, entry.name)] : [];
    });
}

test('the check sees a name whose declaration is gone, and only that', async () => {
    assert.deepEqual(await undefinedNames('const a = 1; export const f = ({ b }) => ({ zoom, a, b, c: a.d });'), ['zoom']);
    assert.deepEqual(await undefinedNames('const zoom = 1; export const f = () => ({ zoom, w: window });'), []);
});

test('no engine file uses a name that nothing declares', async () => {
    const files = engineFiles();
    assert.ok(files.length > 200, `only ${files.length} files found`);
    const found = await Promise.all(files.map(async (file) => {
        const names = await undefinedNames(readFileSync(file, 'utf8'));
        return names.map(name => `${relative(root, file)}: ${name}`);
    }));
    assert.deepEqual(found.flat(), []);
});
