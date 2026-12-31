// A session that starts in a vehicle seats the player as soon as the ground under
// that vehicle is ready. The loading curtain waits for this only so long, but the
// seat itself stays reserved: on a slow computer the ground may arrive later.

const WALKED_AWAY_M = 2.5;

// 'seat' to try now, 'reveal' to try now and stop holding the curtain, 'abandon'
// once the player has walked off and evidently wants something else. walkedM is
// the player's own steps: the session itself moves a player whose start point
// is not clear to the nearest place that is, and that is no change of mind.
export function initialVehicleClaimStep({ nowMs, deadlineMs, walkedM = 0 }) {
    if (walkedM > WALKED_AWAY_M) return 'abandon';
    return Number.isFinite(deadlineMs) && nowMs >= deadlineMs ? 'reveal' : 'seat';
}
