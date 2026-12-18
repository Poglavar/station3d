// Which radio station a world offers its players (worldProfile.radio).
import test from 'node:test';
import assert from 'node:assert/strict';
import { radioStationOf } from '../core/radio-station.js';

test('a world offers a station only with an https stream and a name', () => {
    const provider = radio => ({ worldProfile: { radio } });
    assert.deepEqual(radioStationOf(provider({ url: ' https://example.test/live.mp3 ', name: 'Station' })),
        { url: 'https://example.test/live.mp3', name: 'Station' });
    assert.equal(radioStationOf(provider({ url: 'http://example.test/live.mp3', name: 'Station' })), null, 'a page on https cannot play http');
    assert.equal(radioStationOf(provider({ url: 'https://example.test/live.mp3' })), null, 'no name for the button');
    assert.equal(radioStationOf(provider(null)), null);
    assert.equal(radioStationOf({ worldProfile: null }), null);
    assert.equal(radioStationOf(null), null);
});
