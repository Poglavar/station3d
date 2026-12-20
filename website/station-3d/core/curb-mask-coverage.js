// The ordinary greenery index serves both curbs and decoration. Only when
// that response is slow, ask for a smaller square covering the four observer
// tiles and their neighbours, plus the 0.0005 degree curb query padding.
export function createCurbMaskCoverage({ read, tileM, signal, notify, warn, delayMs = 1200 }) {
    let local = null;
    let wide = null;
    let finished = false;
    const localKey = key => {
        if (!local || !/^-?\d+_-?\d+$/.test(key)) return false;
        const [x, z] = key.split('_').map(Number);
        return x >= -2 && x <= 1 && z >= -2 && z <= 1;
    };
    const timer = setTimeout(async () => {
        if (finished || signal?.aborted) return;
        try {
            const result = await read(2 * tileM + 80);
            if (finished || signal?.aborted) return;
            local = result;
            notify(localKey);
        } catch {
            // The original request still owns the final outcome.
        }
    }, delayMs);
    read().then(index => { wide = index; }, error => {
        if (!signal?.aborted) warn(error);
    }).then(() => {
        clearTimeout(timer);
        if (signal?.aborted) return;
        finished = true;
        // Never change a mask under a captured receiver generation.
        notify(key => !localKey(key));
    });
    return {
        ready: key => finished || localKey(key),
        index: key => localKey(key) ? local : wide,
    };
}
