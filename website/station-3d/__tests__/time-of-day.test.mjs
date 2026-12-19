// The ?time= sky-hour override: valid forms pin the hour, anything else is
// "no override" so the sky falls back to the real clock.
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseTimeOfDayOverride, explorerViewChange, clockLabel } from '../core/time-of-day.js';

test('comparison preserves view and clock, live clock clears time without reopening', () => {
    const start = 'https://example.org/view/@48,9/?heading=90&pitch=7&lang=hr&radio=1#here';
    const pinned = explorerViewChange(start, { hour: 21.75 });
    assert.equal(parseTimeOfDayOverride(new URL(pinned.url).search), 21.75);
    assert.equal(pinned.reopen, false);
    const plans = explorerViewChange(pinned.url, { plannedBuildings: true, radio: false });
    assert.equal(plans.reopen, true);
    const url = new URL(plans.url);
    assert.equal(url.pathname, '/view/@48,9/');
    assert.deepEqual(Object.fromEntries(url.searchParams), {
        heading: '90', pitch: '7', lang: 'hr', time: '21:45', future: '1',
    });
    const now = explorerViewChange(plans.url, { hour: null });
    assert.equal(now.reopen, false);
    assert.ok(!new URL(now.url).searchParams.has('time'));
    const today = explorerViewChange(now.url, { plannedBuildings: false, radio: true });
    assert.equal(today.url, start);
    assert.equal(clockLabel(0), '00:00');
    assert.equal(clockLabel(23.999), '23:59');
});

test('accepts whole, decimal, and clock-style hours', () => {
    assert.equal(parseTimeOfDayOverride('?time=14'), 14);
    assert.equal(parseTimeOfDayOverride('?time=0'), 0);
    assert.equal(parseTimeOfDayOverride('?time=14.5'), 14.5);
    assert.equal(parseTimeOfDayOverride('?time=14:30'), 14.5);
    assert.equal(parseTimeOfDayOverride('?loc=zagreb&time=6:45&elevation=1'), 6.75);
});

test('rejects garbage, out-of-range, and absent values', () => {
    assert.equal(parseTimeOfDayOverride('?time=24'), null);
    assert.equal(parseTimeOfDayOverride('?time=-1'), null);
    assert.equal(parseTimeOfDayOverride('?time=13:60'), null);
    assert.equal(parseTimeOfDayOverride('?time=noon'), null);
    assert.equal(parseTimeOfDayOverride('?time='), null);
    assert.equal(parseTimeOfDayOverride('?loc=zagreb'), null);
    assert.equal(parseTimeOfDayOverride(''), null);
    assert.equal(parseTimeOfDayOverride(undefined), null);
});
