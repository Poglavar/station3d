import test from 'node:test';
import assert from 'node:assert/strict';

import { waterSoundsOf } from '../core/water-sounds.js';

const of = waterSounds => waterSoundsOf({ worldProfile: { waterSounds } });

test('a world may bring either recording, from https or its own origin', () => {
    assert.deepEqual(of({ wade: 'https://world.example/wade.mp3', splash: '/sfx/splash.mp3' }),
        { wade: 'https://world.example/wade.mp3', splash: '/sfx/splash.mp3' });
    assert.deepEqual(of({ splash: 'https://world.example/splash.mp3' }), { wade: null, splash: 'https://world.example/splash.mp3' });
});

test('a world without usable recordings gets the synthesised sounds', () => {
    for (const none of [undefined, null, 'x', {}, { wade: 'http://world.example/a.mp3', splash: '//world.example/b.mp3' }]) assert.equal(of(none), null);
    assert.equal(waterSoundsOf(null), null);
});
