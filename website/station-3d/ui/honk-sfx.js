// Recorded car-horn samples (Mixkit, royalty-free). Decoded once into Web
// Audio buffers; each playback picks one at random and goes through gain +
// playbackRate so the caller can apply distance attenuation and per-car
// pitch jitter.

import {
    bindGlobalAudioUnlock,
    createUnlockedAudioContext,
    getAudioDestination,
    resumeUnlockedAudioContext,
    whenAudioUnlocked,
} from '../core/audio-unlock.js';
import { station3dOptionalAssetUrl } from '../core/asset-url.js';
import { connectSpatialChain } from '../core/spatial-audio.js';

const HONK_FILES = [1, 2, 3, 4, 5]
    .map(index => station3dOptionalAssetUrl(`audio/sfx/honk/${index}.mp3`))
    .filter(Boolean);

let ctx = null;
const buffers = [];      // decoded AudioBuffers, may be sparse during load
let loadStarted = false;
let unlockCancel = null;

function ensureCtx() {
    if (ctx) return ctx;
    ctx = createUnlockedAudioContext();
    return ctx;
}

function queueBufferLoadOnUnlock() {
    bindGlobalAudioUnlock();
    if (unlockCancel) return;
    unlockCancel = whenAudioUnlocked(() => {
        unlockCancel = null;
        startLoadingBuffers();
    });
}

function startLoadingBuffers() {
    if (HONK_FILES.length === 0) return;
    if (loadStarted) return;
    const c = ensureCtx();
    if (!c) {
        queueBufferLoadOnUnlock();
        return;
    }
    loadStarted = true;
    HONK_FILES.forEach((url, idx) => {
        fetch(url)
            .then(r => r.ok ? r.arrayBuffer() : Promise.reject(new Error(`honk fetch ${r.status}`)))
            .then(ab => c.decodeAudioData(ab))
            .then(buf => { buffers[idx] = buf; })
            .catch(err => console.warn('[honk-sfx] load failed:', url, err.message));
    });
}

// Eagerly start fetching + decoding so the first hit doesn't wait on I/O.
export function preloadHonkSfx() {
    if (HONK_FILES.length === 0) return;
    bindGlobalAudioUnlock();
    startLoadingBuffers();
}

// Play a crisp European dual-tone car horn (400 Hz + 500 Hz) via Web Audio
// when recorded samples are absent or still decoding. Routes through the
// shared Station3D audio destination so global mute and dialogue duck apply.
function playSynthesizedHonk(c, { gain = 0.8, playbackRate = 1.0, pan = 0, lowpassHz = 20000, durationS = 0.34 } = {}) {
    if (!c || typeof c.createOscillator !== 'function') return false;
    const dest = getAudioDestination(c);
    if (!dest) return false;
    const now = Number.isFinite(c.currentTime) ? c.currentTime : 0;
    const rate = Math.max(0.65, Math.min(1.6, playbackRate));
    const level = Math.max(0, Math.min(1, gain)) * 0.38;
    const dur = Math.max(0.14, Math.min(0.8, durationS));

    const master = c.createGain();
    master.gain.setValueAtTime(0.0001, now);
    master.gain.linearRampToValueAtTime(level, now + 0.018);
    master.gain.setValueAtTime(level * 0.94, now + dur - 0.065);
    master.gain.exponentialRampToValueAtTime(0.0001, now + dur);

    const filter = typeof c.createBiquadFilter === 'function' ? c.createBiquadFilter() : null;
    if (filter) {
        filter.type = 'lowpass';
        filter.frequency.setValueAtTime(Math.min(1480 * rate, Math.max(600, lowpassHz)), now);
        filter.Q.setValueAtTime(2.4, now);
        filter.connect(master);
    }
    let tail = master;
    if (typeof c.createStereoPanner === 'function') {
        const panner = c.createStereoPanner();
        panner.pan.value = Math.max(-1, Math.min(1, pan));
        tail = master.connect(panner);
    }
    tail.connect(dest);
    const target = filter || master;

    // Dual-tone Bosch/Hella style F4/A4-B4 automotive horn pair
    const freqs = [400 * rate, 502 * rate];
    for (const freq of freqs) {
        const osc = c.createOscillator();
        osc.type = 'sawtooth';
        osc.frequency.setValueAtTime(freq, now);
        osc.connect(target);
        osc.start(now);
        osc.stop(now + dur + 0.02);
    }
    return true;
}

// Play a random horn sample with per-call gain (0..1, expected to encode
// 3D distance attenuation), stereo pan (-1..1), air-absorption lowpassHz, and
// playbackRate (≈1.0, combining car-horn pitch and Doppler shift). Falls back
// to Web Audio dual-tone horn synthesis when `allowSynth` is enabled.
export function playHonk({ gain = 1.0, playbackRate = 1.0, pan = 0, lowpassHz = 20000, allowSynth = false, audioContext = null } = {}) {
    if (gain <= 0.002) return false;
    if (HONK_FILES.length === 0 && !allowSynth) return false;
    const c = audioContext || ensureCtx();
    if (!c) return false;
    resumeUnlockedAudioContext(c);
    if (HONK_FILES.length > 0 && !loadStarted) startLoadingBuffers();
    const ready = buffers.filter(Boolean);
    if (ready.length === 0) {
        return allowSynth ? playSynthesizedHonk(c, { gain, playbackRate, pan, lowpassHz }) : false;
    }
    const buf = ready[Math.floor(Math.random() * ready.length)];

    const src = c.createBufferSource();
    src.buffer = buf;
    src.playbackRate.value = Math.max(0.5, Math.min(2.0, playbackRate));
    connectSpatialChain(c, src, {
        gain,
        pan,
        lowpassHz,
        destination: getAudioDestination(c),
    });
    src.start();
    return true;
}
