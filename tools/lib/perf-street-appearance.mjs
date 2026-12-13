// Standalone so a probe can inject this function in the consumer page. Run
// after render, in a separate replay. Canvas readback perturbs frame pacing.
export function createStreetSampler(source, camera) {
    const canvas = document.createElement('canvas');
    canvas.width = 192;
    canvas.height = 120;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    let next = 0;
    return (dt) => {
        if (dt < next) return null;
        const start = performance.now();
        ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
        const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
        let binary = '';
        for (let i = 0; i < pixels.length; i += 8192) {
            binary += String.fromCharCode(...pixels.subarray(i, i + 8192));
        }
        // Skip missed deadlines. A burst of catch-up shots worsens a hitch.
        const step = dt < 3000 ? 250 : 500;
        next = (Math.floor(dt / step) + 1) * step;
        return {
            dt: Math.round(dt), pos: camera.position.toArray(), rot: camera.quaternion.toArray(),
            projection: camera.projectionMatrix.toArray(), rgba: btoa(binary), cost: performance.now() - start,
        };
    };
}

// Diagnostic only. Compare the street at one fixed pose with its own quiet
// tail. This measures colour convergence, not object identity or support.
// The caller supplies the start of the final uninterrupted idle interval.
export function measureStreetAppearance(shots, quietSinceMs) {
    const width = 192, height = 120;
    if (!Number.isFinite(quietSinceMs) || quietSinceMs < 0 || !shots?.length || shots[0].dt !== 0) {
        throw new Error('Need touchdown and a verified idle interval');
    }
    const frames = shots.map(({ dt, rgba, ...pose }, i) => {
        if (!Number.isFinite(dt) || (i && (dt <= shots[i - 1].dt || dt - shots[i - 1].dt > 800))) {
            throw new Error('Non-monotonic or incomplete street capture');
        }
        for (const [field, size] of [['pos', 3], ['rot', 4], ['projection', 16]]) {
            if (!Array.isArray(pose[field]) || pose[field].length !== size || Array.from(pose[field]).some((v, j) =>
                !Number.isFinite(v) || Math.abs(v - shots[0][field][j]) > 1e-5)) {
                throw new Error('Street comparison requires a fixed camera');
            }
        }
        const pixels = Buffer.from(rgba, 'base64');
        if (pixels.length !== width * height * 4) throw new Error('Invalid street capture size');
        // A read after the WebGL drawing buffer has cleared is not a view.
        if (!pixels.some((v, j) => j % 4 === 3 && v)) throw new Error('Blank street capture');
        return { dt, pixels };
    });
    const end = frames.at(-1).dt;
    const reference = frames.filter(f => f.dt >= quietSinceMs && f.dt >= end - 2500);
    if (reference.length < 5 || end - reference[0].dt < 1800) throw new Error('Short idle reference');
    const observations = frames.filter(f => f.dt < reference[0].dt);
    if (!observations.length || observations.at(-1).dt < 12000) throw new Error('Short arrival window');

    function measure(left, right, top, bottom) {
        const samples = observations.map(({ dt }) => ({ dt, changed: 0 }));
        let stable = 0, min = 255, max = 0;
        for (let y = top; y < bottom; y++) {
            for (let x = left; x < right; x++) {
                const offset = (y * width + x) * 4;
                const mean = [0, 0, 0];
                let moving = false;
                for (let c = 0; c < 3; c++) {
                    let lo = 255, hi = 0;
                    for (const frame of reference) {
                        const value = frame.pixels[offset + c];
                        lo = Math.min(lo, value);
                        hi = Math.max(hi, value);
                        mean[c] += value;
                    }
                    if (hi - lo > 12) moving = true;
                    mean[c] /= reference.length;
                }
                if (moving) continue;
                stable++;
                const light = (mean[0] + mean[1] + mean[2]) / 3;
                min = Math.min(min, light);
                max = Math.max(max, light);
                for (let i = 0; i < observations.length; i++) {
                    const p = observations[i].pixels;
                    if (mean.some((v, c) => Math.abs(p[offset + c] - v) > 24)) samples[i].changed++;
                }
            }
        }
        const area = (right - left) * (bottom - top);
        if (stable < area / 2 || max - min < 8) throw new Error('Blank or unstable street reference');
        // Count only a sustained match before the independent reference.
        const first = samples[samples.findLastIndex(s => s.changed > stable * .01) + 1];
        const matchedMs = first && samples.at(-1).dt - first.dt >= 1000 ? first.dt : null;
        let pixelSeconds = 0;
        for (let i = 1; i < samples.length; i++) {
            const a = samples[i - 1], b = samples[i];
            const dt = Math.min(b.dt, 12000) - a.dt;
            if (dt <= 0) break;
            const change = (b.changed - a.changed) * dt / (b.dt - a.dt);
            pixelSeconds += (a.changed + change / 2) * dt / 1000;
        }
        return { area, stable, matchedMs, pixelSeconds, samples };
    }
    return {
        referenceMs: reference.map(f => f.dt),
        full: measure(0, width, 0, height),
        centre: measure(64, 128, 0, height),
        // The upper crop reduces traffic contamination on a level street.
        // Both crops are screen regions, not building or road masks.
        upper: measure(0, width, 12, 56),
        ground: measure(0, width, 60, 108),
    };
}
