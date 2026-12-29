// Which key presses the session may claim, and what Space means to each controller.
import test from 'node:test';
import assert from 'node:assert/strict';

import { sessionKeyPressIsForeign } from '../core/session-key-policy.js';
import { SESSION_ACTIONS, semanticActionForKey } from '../core/semantic-actions.js';

const press = (overrides = {}) => ({
    key: 'c', code: 'KeyC', metaKey: false, ctrlKey: false, altKey: false, shiftKey: false,
    target: { tagName: 'CANVAS', isContentEditable: false },
    ...overrides,
});

test('a plain key press on the page is the session\'s to handle', () => {
    assert.equal(sessionKeyPressIsForeign(press()), false);
    assert.equal(sessionKeyPressIsForeign(press({ target: { tagName: 'BODY' } })), false);
    assert.equal(sessionKeyPressIsForeign(press({ target: null })), false);
});

test('Shift is the walk boost, not a shortcut modifier', () => {
    assert.equal(sessionKeyPressIsForeign(press({ key: 'W', code: 'KeyW', shiftKey: true })), false);
});

test('browser and OS shortcuts are left alone', () => {
    assert.equal(sessionKeyPressIsForeign(press({ metaKey: true })), true, 'Cmd+C copies');
    assert.equal(sessionKeyPressIsForeign(press({ key: 'p', code: 'KeyP', ctrlKey: true })), true, 'Ctrl+P prints');
    assert.equal(sessionKeyPressIsForeign(press({ key: 'l', code: 'KeyL', altKey: true })), true);
});

test('typing into a field on the host page is left alone', () => {
    for (const tagName of ['INPUT', 'TEXTAREA', 'SELECT', 'input']) {
        assert.equal(sessionKeyPressIsForeign(press({ target: { tagName } })), true, tagName);
    }
    assert.equal(sessionKeyPressIsForeign(press({ target: { tagName: 'DIV', isContentEditable: true } })), true);
    assert.equal(sessionKeyPressIsForeign(null), true);
});

test('Space reaches every controller that documents a use for it', () => {
    assert.equal(semanticActionForKey(' ', 'foot'), SESSION_ACTIONS.JETPACK);
    assert.equal(semanticActionForKey(' ', 'road'), SESSION_ACTIONS.HANDBRAKE,
        'the car entry hint and the touch SPACE button promise a handbrake');
    assert.equal(semanticActionForKey(' ', 'boat'), SESSION_ACTIONS.STOP);
    assert.equal(semanticActionForKey(' ', 'aircraft'), SESSION_ACTIONS.AIRCRAFT_THROTTLE_UP);
    assert.equal(semanticActionForKey(' ', 'rail'), null, 'in a rail cab Space stays with the weapon');
});

test('the road driving keys are unchanged', () => {
    assert.equal(semanticActionForKey('w', 'road'), SESSION_ACTIONS.THROTTLE);
    assert.equal(semanticActionForKey('ArrowDown', 'road'), SESSION_ACTIONS.BRAKE_REVERSE);
    assert.equal(semanticActionForKey('a', 'road'), SESSION_ACTIONS.STEER_LEFT);
    assert.equal(semanticActionForKey('b', 'road'), SESSION_ACTIONS.STOP);
    assert.equal(semanticActionForKey('x', 'road'), SESSION_ACTIONS.BLINKER_RIGHT);
    assert.equal(semanticActionForKey('m', 'road'), null);
});
