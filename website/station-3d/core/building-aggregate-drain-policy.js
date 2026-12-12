// Pure motion-aware limits for merged-building assembly and subsequent GPU uploads.

// A small facade patch need not consume a whole frame. Charge every
// attribute and index, even for meshes outside the current frustum.
// The first mesh can always pass on its own to keep large buckets live.
const STATIONARY_POLICY = Object.freeze({
    frameBudgetMs: 3,
    maxUploads: 3,
    maxUploadBytes: 256 * 1024,
});

const MOVING_POLICY = Object.freeze({
    frameBudgetMs: 2,
    maxUploads: 2,
    maxUploadBytes: 128 * 1024,
});

export function buildingAggregateDrainPolicy(motionState) {
    return motionState === 'stationary' ? STATIONARY_POLICY : MOVING_POLICY;
}

// Inspect a small prefix only. null means the atlas is not ready. Preserve
// arrival order among ties and give the oldest ready work every fourth
// selection so a long stream of new visible tiles cannot starve retirements.
// If the prefix is entirely blocked, leave the head for the caller to rotate.
export function promoteReadyBuildingBucket(queue, head, rank) {
    const end = Math.min(queue.length, head + 12);
    let best = head, score = -Infinity;
    for (let i = head; i < end; i++) {
        const value = rank(queue[i]);
        if (value === null || value <= score) continue;
        best = i;
        score = value;
        if (head % 4 === 3) break;
    }
    if (best !== head) {
        const chosen = queue[best];
        queue.copyWithin(head + 1, head, best);
        queue[head] = chosen;
    }
}
