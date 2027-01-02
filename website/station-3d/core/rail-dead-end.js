// Pure end-of-track labelling and dialog trigger rules for manual rail driving.
// Keeps the decision logic deterministic and testable under Node without DOM
// or WebGL dependencies.

const PLANNED_TRACK_SOURCES = new Set([
    'user',
    'user-line',
    'cb-proposal',
    'planned',
    'imported',
]);

function nonEmptyLabel(value) {
    if (value == null) return null;
    const text = String(value).trim();
    return text.length > 0 ? text : null;
}

// Classifies the track feature at the dead end and extracts its user-facing
// track label when one exists.
export function describeEndOfTrackFeature(feature, {
    fallbackLabel = null,
    isPlannedSession = false,
} = {}) {
    const props = feature?.properties || {};
    const source = String(props.source || '').toLowerCase();
    const isPlanned = PLANNED_TRACK_SOURCES.has(source)
        || props.plannedTrack === true
        || props.trackId != null
        || props.proposalId != null
        || (isPlannedSession && !source);

    const name = nonEmptyLabel(props.trackLabel)
        ?? nonEmptyLabel(props.trackName)
        ?? nonEmptyLabel(props.name)
        ?? nonEmptyLabel(props.trackId)
        ?? nonEmptyLabel(props.proposalId)
        ?? nonEmptyLabel(fallbackLabel);

    return { isPlanned, name };
}

export function formatEndOfTrackMessage(feature, translate, options = {}) {
    const { isPlanned, name } = describeEndOfTrackFeature(feature, options);
    if (isPlanned) {
        return name
            ? translate('rail.plannedTrackEndsNamed', { name })
            : translate('rail.plannedTrackEnds');
    }
    return translate('rail.trackEnds');
}

// Tracks whether the dead-end dialog has been dismissed at the current dead
// end. Dismissing with OK keeps the player in the cab at the dead end; every
// subsequent forward press while still at the dead end re-opens the dialog,
// and backing away or reversing clears the dismissal so reaching the dead end
// again also opens it.
export function createEndOfTrackDialogTracker() {
    return {
        open: false,
        dismissedAtDeadEnd: false,
    };
}

export function onEndOfTrackFrame(tracker, {
    atForwardDeadEnd,
    hitForwardDeadEnd,
    wasMovingForward,
    manualControl,
}) {
    if (!tracker) return false;
    if (!atForwardDeadEnd) {
        tracker.dismissedAtDeadEnd = false;
        return false;
    }
    if (!manualControl || tracker.open || tracker.dismissedAtDeadEnd) return false;
    if (hitForwardDeadEnd || wasMovingForward) {
        tracker.open = true;
        return true;
    }
    return false;
}

export function onForwardPressAtDeadEnd(tracker, {
    atForwardDeadEnd,
    manualControl,
}) {
    if (!tracker || !manualControl || !atForwardDeadEnd) return false;
    if (tracker.open) return false;
    tracker.dismissedAtDeadEnd = false;
    tracker.open = true;
    return true;
}

export function onEndOfTrackDialogDismissed(tracker, { stayAtDeadEnd = true } = {}) {
    if (!tracker) return;
    tracker.open = false;
    tracker.dismissedAtDeadEnd = Boolean(stayAtDeadEnd);
}
