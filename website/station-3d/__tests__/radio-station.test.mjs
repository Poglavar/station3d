// Which radio station a world offers its players (worldProfile.radio).
import test from 'node:test';
import assert from 'node:assert/strict';
import { radioStationOf } from '../core/radio-station.js';

import { configureWorldProvider } from '../core/api.js';
import { setAudioMuted } from '../core/audio-unlock.js';
import { setRadioOn, isRadioOn } from '../ui/radio.js';

class FakeAudio extends EventTarget {
    static instances = [];
    static nextPlayResult = null;
    constructor() {
        super();
        this.playCalls = 0;
        this.playResult = FakeAudio.nextPlayResult || Promise.resolve();
        FakeAudio.nextPlayResult = null;
        this.paused = true;
        FakeAudio.instances.push(this);
    }
    play() { this.playCalls += 1; this.paused = false; return this.playResult; }
    pause() { this.paused = true; }
    removeAttribute(key) { delete this[key]; }
    load() { this.dispatchEvent(new Event('emptied')); }
}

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

test('radio unregisters stopped players and ignores their errors when a new stream starts', async t => {
    globalThis.window = new EventTarget();
    globalThis.Audio = FakeAudio;
    t.after(() => {
        setRadioOn(false);
        setAudioMuted(false);
        delete globalThis.window;
        delete globalThis.Audio;
    });
    configureWorldProvider({ worldProfile: { radio: { url: 'https://example.test/live', name: 'Test' } } });
    setRadioOn(true);
    const player = FakeAudio.instances.at(-1);
    setRadioOn(false);
    window.dispatchEvent(new Event('pointerdown'));
    setAudioMuted(true);
    assert.equal(player.muted, false, 'the mute switch no longer reaches a stopped element');
    assert.equal(player.playCalls, 0);
    assert.equal(isRadioOn(), false);

    let rejectOld;
    FakeAudio.nextPlayResult = new Promise((_, reject) => { rejectOld = reject; });
    setRadioOn(true);
    const oldPlayer = FakeAudio.instances.at(-1);
    assert.equal(oldPlayer.playCalls, 1);
    setRadioOn(false);
    setRadioOn(true);
    const currentPlayer = FakeAudio.instances.at(-1);
    rejectOld(new Error('blocked'));
    await Promise.resolve();
    assert.equal(isRadioOn(), true);
    setAudioMuted(false);
    assert.equal(oldPlayer.muted, true);
    assert.equal(currentPlayer.muted, false);
    currentPlayer.dispatchEvent(new Event('error'));
    assert.equal(isRadioOn(), false);
    FakeAudio.nextPlayResult = Promise.reject(new Error('blocked-current'));
    setRadioOn(true);
    await Promise.resolve();
    assert.equal(isRadioOn(), false);
});
