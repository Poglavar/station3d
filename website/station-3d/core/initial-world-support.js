// Every Station3D session starts at local (0, 0), on a shared tile-grid corner.
// These are the four tiles whose bounds touch the observer. They are the finite
// support contract for the opaque startup hold; wider layer rings and route-ahead
// corridors continue streaming after reveal.

export function initialWorldSupportTileKeys() {
    return new Set(['0_0', '-1_0', '0_-1', '-1_-1']);
}

// Only downstream curb receivers and terrain residency evictions have a
// strictly tile-local effect. Keep an extra tile on every side of the four
// support cells. A road or rail source can alter a grade far beyond its key.
// An elevation change can also invalidate those sources.
export function outsideStartupSupport(family, { keys, bounds, full, reason }) {
    if (family !== 'curbs' && !(family === 'terrain-window' && reason === 'terrain-evicted')) return false;
    if (full || (bounds.size ?? bounds.length)) return false;
    let any = false;
    for (const key of keys) {
        if (!/^-?\d+_-?\d+$/.test(key)) return false;
        const [x, z] = key.split('_').map(Number);
        if (!Number.isSafeInteger(x) || !Number.isSafeInteger(z)) return false;
        if (x >= -2 && x <= 1 && z >= -2 && z <= 1) return false;
        any = true;
    }
    return any;
}

// The startup curtain needs the current physical ground generation under the
// observer. A published predecessor is not sufficient: source layers can finish
// immediately afterwards and enqueue the rail/road/planner successor that makes
// the first generation obsolete. Revealing between those two publications
// exposes a mixed world (for example a vehicle already on an authored alignment
// while the visible track and terrain still belong to the predecessor).
//
// This check is only used while the initial world-data hold is active. Once it
// has settled, later route-ahead generations continue behind the visible scene
// and do not reopen the curtain.
export function initialGroundSupportReady(groundGenerations) {
    if (!groundGenerations) return true;
    return groundGenerations.isSettled(outsideStartupSupport) === true;
}
