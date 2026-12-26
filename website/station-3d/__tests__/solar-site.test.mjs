// A world's clock and sun follow the site its profile states, and the built-in site when it states none.
import test from 'node:test';
import assert from 'node:assert/strict';

import { BUILT_IN_SOLAR_SITE, createSolarClock, resolveSolarSite } from '../core/solar-site.js';

const near = (actual, expected, tolerance, message) => assert.ok(
    Math.abs(actual - expected) <= tolerance, `${message}: expected about ${expected}, got ${actual}`);
const dayLength = ({ sunriseHour, sunsetHour }) => sunsetHour - sunriseHour;

const JUNE_SOLSTICE = new Date(Date.UTC(2026, 5, 21, 10));
const DECEMBER_SOLSTICE = new Date(Date.UTC(2026, 11, 21, 10));

test('a profile without a solar site uses the built-in one', () => {
    assert.equal(resolveSolarSite(undefined), BUILT_IN_SOLAR_SITE);
});

test('the built-in site keeps the sunrise and sunset it always had', () => {
    const clock = createSolarClock(BUILT_IN_SOLAR_SITE);
    // Pinned from the sky code this module was moved out of (identical on 732 sampled values).
    near(clock.sunHours(JUNE_SOLSTICE).sunriseHour, 5.091718948666716, 1e-9, 'June sunrise');
    near(clock.sunHours(JUNE_SOLSTICE).sunsetHour, 20.821622278007364, 1e-9, 'June sunset');
    near(clock.sunHours(DECEMBER_SOLSTICE).sunriseHour, 7.566299482782076, 1e-9, 'December sunrise');
    near(clock.sunHours(DECEMBER_SOLSTICE).sunsetHour, 16.23041631892243, 1e-9, 'December sunset');
    assert.equal(clock.utcOffsetHours(JUNE_SOLSTICE), 2);
    assert.equal(clock.utcOffsetHours(DECEMBER_SOLSTICE), 1);
});

test('a configured site has its own wall clock', () => {
    const tokyo = createSolarClock(resolveSolarSite({ latitude: 35.68, longitude: 139.69, timeZone: 'Asia/Tokyo' }));
    // 03:30 UTC is half past noon in Tokyo.
    assert.equal(tokyo.hour(new Date(Date.UTC(2026, 5, 21, 3, 30))), 12.5);
    assert.equal(tokyo.utcOffsetHours(JUNE_SOLSTICE), 9);
    const kolkata = createSolarClock(resolveSolarSite({ latitude: 22.57, longitude: 88.36, timeZone: 'Asia/Kolkata' }));
    assert.equal(kolkata.utcOffsetHours(JUNE_SOLSTICE), 5.5);
    const utc = createSolarClock(resolveSolarSite({ latitude: 0, longitude: 0, timeZone: 'UTC' }));
    assert.equal(utc.utcOffsetHours(JUNE_SOLSTICE), 0, 'a zone at UTC has an offset of zero, not an unknown one');
});

test('a configured site has its own day length and seasons', () => {
    const tokyo = createSolarClock(resolveSolarSite({ latitude: 35.68, longitude: 139.69, timeZone: 'Asia/Tokyo' }));
    near(tokyo.sunHours(JUNE_SOLSTICE).sunriseHour, 4.43, 0.1, 'Tokyo June sunrise');
    near(tokyo.sunHours(JUNE_SOLSTICE).sunsetHour, 19.0, 0.1, 'Tokyo June sunset');

    const sydney = createSolarClock(resolveSolarSite({ latitude: -33.87, longitude: 151.21, timeZone: 'Australia/Sydney' }));
    assert.ok(dayLength(sydney.sunHours(JUNE_SOLSTICE)) < 10.2, 'June is winter in the southern hemisphere');
    assert.ok(dayLength(sydney.sunHours(DECEMBER_SOLSTICE)) > 14.2, 'and December is summer');

    const quito = createSolarClock(resolveSolarSite({ latitude: -0.18, longitude: -78.47, timeZone: 'America/Guayaquil' }));
    near(dayLength(quito.sunHours(JUNE_SOLSTICE)), 12.1, 0.15, 'equator, June');
    near(dayLength(quito.sunHours(DECEMBER_SOLSTICE)), 12.1, 0.15, 'equator, December');

    const builtIn = createSolarClock(BUILT_IN_SOLAR_SITE);
    assert.ok(dayLength(builtIn.sunHours(JUNE_SOLSTICE)) > dayLength(tokyo.sunHours(JUNE_SOLSTICE)),
        'a site ten degrees further north has the longer midsummer day');
});

test('a malformed solar site is refused, not replaced by the built-in one', () => {
    const valid = { latitude: 35.68, longitude: 139.69, timeZone: 'Asia/Tokyo' };
    assert.throws(() => resolveSolarSite(null), /worldProfile\.solar must be/);
    assert.throws(() => resolveSolarSite('Asia/Tokyo'), /worldProfile\.solar must be/);
    assert.throws(() => resolveSolarSite({ ...valid, latitude: 95 }), /solar\.latitude/);
    assert.throws(() => resolveSolarSite({ ...valid, latitude: '35.68' }), /solar\.latitude/);
    assert.throws(() => resolveSolarSite({ ...valid, longitude: null }), /solar\.longitude/);
    assert.throws(() => resolveSolarSite({ latitude: 35.68, longitude: 139.69 }), /solar\.timeZone/);
    assert.throws(() => resolveSolarSite({ ...valid, timeZone: 'Mars/Olympus' }), /not a known time zone/);
});
