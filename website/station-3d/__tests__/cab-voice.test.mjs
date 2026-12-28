// Spoken lines belong to the host project: the engine asks for an event and plays what the project's
// manifest lists for it.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

let copies = 0;

async function voiceWith(manifest) {
    const played = [];
    globalThis.fetch = async () => (manifest
        ? { ok: true, json: async () => manifest }
        : { ok: false, status: 404 });
    globalThis.Audio = class {
        constructor(url) { this.url = url; }
        addEventListener() {}
        async play() { played.push(this.url); }
        pause() {}
    };
    const voice = await import(`../ui/cab-voice.js?copy=${copies += 1}`);
    return { voice, played };
}
const settled = () => new Promise(resolve => setTimeout(resolve, 5));

const MANIFEST = {
    buckets: {
        shoot: [{ file: 'audio/shoot/1.mp3' }],
        wreck: [{ file: 'audio/wreck/1.mp3' }],
        collision: [{ file: 'audio/bump.mp3' }],
        'collision-severe': [{ file: 'audio/smash.mp3' }],
    },
};

test('a crash plays the recordings the project lists for it, by severity', async () => {
    for (const [severity, file] of [['medium', 'bump'], ['severe', 'smash']]) {
        const { voice, played } = await voiceWith(MANIFEST);
        voice.playGtaCollisionLine(severity);
        await settled();
        assert.deepEqual(played, [`station-3d/audio/${file}.mp3`]);
    }
});

test('without crash recordings the engine stays silent and borrows nothing from the combat lines', async () => {
    const { shoot, wreck } = MANIFEST.buckets;
    for (const manifest of [{ buckets: { shoot, wreck } }, null]) {
        const { voice, played } = await voiceWith(manifest);
        voice.playGtaCollisionLine('severe');
        await settled();
        assert.deepEqual(played, []);
    }
});

test('the engine holds no spoken words', async () => {
    const source = await readFile(new URL('../ui/cab-voice.js', import.meta.url), 'utf8');
    assert.doesNotMatch(source, /[čćžšđČĆŽŠĐ]/);
});
