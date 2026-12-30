// A ride that starts in a tram looks for one when the city appears, and leaves
// you on foot if none turns up. The time limit runs only while the city is in
// sight: a slow first load, or a tab left in the background, must not use it up.
export const AUTO_BOARD_LIMIT_MS = 20000;

export function createAutoBoard(nowMs, limitMs = AUTO_BOARD_LIMIT_MS) {
    let deadlineMs = nowMs + limitMs;
    return {
        // Whether to go on looking.
        keepsLooking(now, loading) {
            if (loading) deadlineMs = now + limitMs;
            return now < deadlineMs;
        },
    };
}
