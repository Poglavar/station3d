// Verifies dead-end detection, direction reversal, localized track-end wording,
// and re-triggering on every forward press after dismissing with OK.
import assert from 'node:assert/strict';
import test from 'node:test';

import {
    createEndOfTrackDialogTracker,
    formatEndOfTrackMessage,
    onEndOfTrackDialogDismissed,
    onEndOfTrackFrame,
    onForwardPressAtDeadEnd,
} from '../core/rail-dead-end.js';
import { translationTables } from '../core/i18n.js';

globalThis.window ??= globalThis;
const {
    buildDriverGraph,
    computeDriverPose,
    createDriverState,
    driverStep,
    isAtForwardDeadEnd,
    reverseDriverDirection,
} = await import('../modes/driver.js');

function translateFor(lang) {
    const table = translationTables[lang];
    return (key, params) => {
        const raw = table[key] || key;
        if (!params) return raw;
        return raw.replace(/\{(\w+)\}/g, (_, k) => (params[k] != null ? String(params[k]) : ''));
    };
}

test('driving into a dead end reports hitForwardDeadEnd, exposes status.atEndOfTrack, and reverses cleanly', () => {
    const graph = buildDriverGraph([{
        type: 'Feature',
        properties: { source: 'user-line', trackId: 123, trackType: 'g1000' },
        geometry: {
            type: 'LineString',
            coordinates: [[15.9800, 45.7700], [15.9804, 45.7700]],
        },
    }]);
    const ds = createDriverState({ edgeId: 0, direction: 1, t: 0.7 }, 4);
    ds.throttle = 1;
    ds.throttleTarget = 1;

    let hit = false;
    for (let i = 0; i < 60 * 15; i += 1) {
        const res = driverStep(ds, graph, null, 1 / 60);
        if (res.hitForwardDeadEnd) {
            hit = true;
            break;
        }
    }
    assert.equal(hit, true, 'expected driverStep to report hitting the forward dead end');
    assert.equal(ds.speed, 0);
    assert.equal(isAtForwardDeadEnd(ds, graph, null), true);
    assert.equal(computeDriverPose(ds, graph).status.atEndOfTrack, true);

    // Switching ends clears the dead end and lets forward throttle drive back.
    reverseDriverDirection(ds);
    assert.equal(ds.direction, -1);
    assert.equal(isAtForwardDeadEnd(ds, graph, null), false);
    assert.equal(computeDriverPose(ds, graph).status.atEndOfTrack, false);

    ds.throttleTarget = 1;
    for (let i = 0; i < 60; i += 1) driverStep(ds, graph, null, 1 / 60);
    assert.ok(ds.speed > 0.5, 'expected tram to accelerate back along track after reversing');
    assert.ok(ds.t < 0.99, 'expected tram to move away from the dead end');
});

test('formatEndOfTrackMessage names planned tracks in both English and Croatian', () => {
    const feature = { properties: { source: 'user-line', trackId: 123 } };
    assert.equal(
        formatEndOfTrackMessage(feature, translateFor('en')),
        'Planned track 123 ends here',
    );
    assert.equal(
        formatEndOfTrackMessage(feature, translateFor('hr')),
        'Planirana trasa 123 ovdje završava',
    );
    assert.equal(
        formatEndOfTrackMessage({ properties: { source: 'user-line' } }, translateFor('en')),
        'Planned track ends here',
    );
    assert.equal(
        formatEndOfTrackMessage({ properties: { railway: 'tram' } }, translateFor('en')),
        'Track ends here',
    );
});

test('dismissing with OK keeps the player in cab and every forward press past the end re-opens the dialog', () => {
    const tracker = createEndOfTrackDialogTracker();

    // Arriving at the dead end opens the dialog once.
    assert.equal(onEndOfTrackFrame(tracker, {
        atForwardDeadEnd: true,
        hitForwardDeadEnd: true,
        wasMovingForward: true,
        manualControl: true,
    }), true);
    assert.equal(tracker.open, true);

    // Clicking OK dismisses the dialog while remaining at the dead end.
    onEndOfTrackDialogDismissed(tracker, { stayAtDeadEnd: true });
    assert.equal(tracker.open, false);
    assert.equal(tracker.dismissedAtDeadEnd, true);

    // Idle frames while parked at the dead end do NOT re-open the dialog.
    assert.equal(onEndOfTrackFrame(tracker, {
        atForwardDeadEnd: true,
        hitForwardDeadEnd: false,
        wasMovingForward: false,
        manualControl: true,
    }), false);

    // Pressing forward again at the dead end immediately brings up the dialog again.
    assert.equal(onForwardPressAtDeadEnd(tracker, {
        atForwardDeadEnd: true,
        manualControl: true,
    }), true);
    assert.equal(tracker.open, true);

    // OK again -> second forward press brings it up again.
    onEndOfTrackDialogDismissed(tracker, { stayAtDeadEnd: true });
    assert.equal(onForwardPressAtDeadEnd(tracker, {
        atForwardDeadEnd: true,
        manualControl: true,
    }), true);

    // Backing away clears dismissedAtDeadEnd so driving back into the end opens it again.
    onEndOfTrackDialogDismissed(tracker, { stayAtDeadEnd: true });
    assert.equal(onEndOfTrackFrame(tracker, {
        atForwardDeadEnd: false,
        hitForwardDeadEnd: false,
        wasMovingForward: false,
        manualControl: true,
    }), false);
    assert.equal(tracker.dismissedAtDeadEnd, false);
    assert.equal(onEndOfTrackFrame(tracker, {
        atForwardDeadEnd: true,
        hitForwardDeadEnd: true,
        wasMovingForward: true,
        manualControl: true,
    }), true);

    // Autopilot never opens the manual dead-end dialog.
    onEndOfTrackDialogDismissed(tracker, { stayAtDeadEnd: false });
    assert.equal(onEndOfTrackFrame(tracker, {
        atForwardDeadEnd: true,
        hitForwardDeadEnd: true,
        wasMovingForward: true,
        manualControl: false,
    }), false);
});
