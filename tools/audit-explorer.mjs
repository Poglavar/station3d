// Standalone visual checks for one walkable scene and/or a provider mesh.
// Readback deliberately synchronizes the GPU. Never use these timings to
// measure performance. Pixel data stays in memory and is omitted from stdout.
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { auditModel, checkFrames } from './lib/explorer-audit.mjs';

const { values } = parseArgs({ options: {
    mesh: { type: 'string' }, url: { type: 'string' }, playwright: { type: 'string' },
    seconds: { type: 'string', default: '15' }, night: { type: 'boolean' },
} });
if (!values.mesh && !values.url) throw Error('Provide --mesh model.json and/or --url URL [--night] [--seconds 15] [--playwright PATH]');

function installMonitor() {
    const monitor = window.explorerAudit = { active: false, frames: [], missing: 0 };
    const grid = document.createElement('canvas');
    grid.width = 24;
    grid.height = 14;
    const context = grid.getContext('2d', { willReadFrequently: true });
    const proto = WebGL2RenderingContext.prototype;
    const clear = proto.clear;
    let scheduled = false;
    proto.clear = function (...args) {
        const canvas = this.canvas;
        if (monitor.active && !scheduled && canvas.parentElement?.id === 'station3DContainer') {
            scheduled = true;
            // Read after this synchronous render and before the browser
            // discards a non-preserved WebGL drawing buffer on presentation.
            queueMicrotask(() => {
                scheduled = false;
                context.clearRect(0, 0, grid.width, grid.height);
                context.drawImage(canvas, 0, 0, grid.width, grid.height);
                monitor.frames.push(Array.from(context.getImageData(0, 0, grid.width, grid.height).data));
                if (monitor.frames.length % 8 === 1 && !monitor.census().surfaces) monitor.missing++;
            });
        }
        return clear.apply(this, args);
    };
    monitor.census = () => {
        let surfaces = 0, roomTriangles = 0, litMasks = 0, authored = 0;
        window.__station3dScene().traverseVisible(obj => {
            if (!obj.isMesh) return;
            for (const mat of [].concat(obj.material)) {
                if (!mat?.visible) continue;
                if (mat.userData.landmarkSurface) {
                    surfaces++;
                    if (mat.emissiveIntensity > 0 && mat.emissive?.getHex()) authored++;
                }
                if (mat.userData.roomMask && mat.emissiveMap && mat.emissiveIntensity > 0) litMasks++;
                if (!mat.userData.roomGlass) continue;
                const uv = obj.geometry.getAttribute('uv');
                if (!uv) throw Error('Missing room attributes');
                for (let i = 0; i < uv.count; i += 3) if (uv.getY(i) > 0) roomTriangles++;
            }
        });
        return { surfaces, roomTriangles, litMasks, authored };
    };
}

async function auditView(url) {
    const seconds = Number(values.seconds);
    if (!(seconds >= 1 && seconds <= 60)) throw Error('Choose a window of 1–60 seconds');
    const require = createRequire(resolve('audit.cjs'));
    const { chromium } = require(values.playwright ? resolve(values.playwright) : 'playwright');
    const browser = await chromium.launch({ channel: 'chrome', headless: false, args: [
        '--disable-background-timer-throttling', '--disable-backgrounding-occluded-windows',
        '--disable-renderer-backgrounding',
    ] });
    const result = { findings: [] };
    try {
        const page = await browser.newPage({ viewport: { width: 1024, height: 640 } });
        page.on('pageerror', error => result.findings.push(error.message));
        page.on('console', m => {
            if (/shader error|ERROR: 0:|linkProgram|invalid_operation|program not valid/i.test(m.text())) {
                result.findings.push(m.text().slice(-600));
            }
        });
        await page.addInitScript(installMonitor);
        await page.goto(url, { waitUntil: 'domcontentloaded' });
        await page.waitForFunction(() => document.getElementById('station3DModal')?.dataset.worldBuildState === 'ready',
            undefined, { timeout: 150000 });
        const status = await page.evaluate(() => {
            const { worldBuildReason, worldBuildBlockers } = document.getElementById('station3DModal').dataset;
            return { reason: worldBuildReason, blockers: worldBuildBlockers };
        });
        if (status.reason !== 'ready') {
            result.findings.push('world build ' + status.reason + ' ' + (status.blockers || ''));
            return result;
        }
        await page.waitForTimeout(5000);
        result.start = await page.evaluate(() => window.explorerAudit.census());
        if (values.night) {
            if (!result.start.litMasks) result.findings.push('no active facade masks at night');
            if (!(result.start.roomTriangles || result.start.authored)) result.findings.push('no custom light sources');
        }
        for (const phase of ['still', 'walk']) {
            const start = await page.evaluate(() => {
                Object.assign(window.explorerAudit, { active: true, frames: [], missing: 0 });
                return window.Station3D.getPose();
            });
            if (phase === 'walk') await page.keyboard.down('w');
            await page.waitForTimeout(seconds * 1000);
            if (phase === 'walk') await page.keyboard.up('w');
            const { frames, missing, end } = await page.evaluate(() => {
                const state = window.explorerAudit;
                state.active = false;
                return { frames: state.frames, missing: state.missing, end: window.Station3D.getPose() };
            });
            const incidents = checkFrames(frames);
            result[phase] = { start, end, samples: frames.length, missing, incidents };
            if (incidents.length) result.findings.push(phase + ' pixel discontinuity');
            if (result.start.surfaces && missing) result.findings.push(phase + ' lost all custom surfaces');
            if (phase === 'walk' && !(Math.hypot(end.lat - start.lat, end.lon - start.lon) > 0.00001)) {
                result.findings.push('walk did not move');
            }
        }
        return result;
    } finally {
        await browser.close();
    }
}

const report = {};
if (values.mesh) report.model = auditModel(JSON.parse(await readFile(values.mesh, 'utf8')));
if (values.url) report.view = await auditView(values.url);
console.log(JSON.stringify(report, null, 2));
if (Object.values(report).some(item => item.findings.length)) process.exitCode = 1;
