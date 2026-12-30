// Looping emergency-vehicle sirens. One pre-decoded buffer per livery
// (police / ambulance), one looping AudioBufferSourceNode per audible
// vehicle. The cars layer calls updateSirens() each frame with the
// current set of (key, livery, distance) tuples; this module starts
// missing sources, stops sources whose key dropped out, and updates
// gain on survivors.
//
// To swap the actual sound, replace the MP3s at:
//   website/station-3d/audio/sfx/siren/police.mp3
//   website/station-3d/audio/sfx/siren/ambulance.mp3
// (manifest is not used for these — the URLs are hard-coded below.)

import {
    bindGlobalAudioUnlock,
    createUnlockedAudioContext,
    getAudioDestination,
    resumeUnlockedAudioContext,
    whenAudioUnlocked,
} from '../core/audio-unlock.js';
import { station3dOptionalAssetUrl } from '../core/asset-url.js';

const SIREN_URLS = Object.fromEntries(Object.entries({
    police: station3dOptionalAssetUrl('audio/sfx/siren/police.mp3'),
    ambulance: station3dOptionalAssetUrl('audio/sfx/siren/ambulance.mp3'),
}).filter(([, url]) => url));
const SIREN_LIVERIES = Object.keys(SIREN_URLS);
const AUDIBLE_M    = 280;        // attenuates to 0 past this distance
const SIREN_REF_M  = 12;         // inverse-square reference distance — gain plateaus below this
const MAX_VOICES   = 3;          // cap concurrent sirens — prefer closest
const MAX_GAIN     = 0.55;       // master scale per voice

let ctx = null;
const buffers = { police: null, ambulance: null };
let loadStarted = false;
let unlockCancel = null;

// Map<key, { source, gain, livery }>. Key is the car object ref.
const liveVoices = new Map();

function ensureCtx() {
    if (ctx) return ctx;
    ctx = createUnlockedAudioContext();
    return ctx;
}

function queueSirenInit() {
    bindGlobalAudioUnlock();
    if (unlockCancel) return;
    unlockCancel = whenAudioUnlocked(() => {
        unlockCancel = null;
        startLoadingBuffers();
    });
}

function startLoadingBuffers() {
    if (SIREN_LIVERIES.length === 0) return;
    if (loadStarted) return;
    const c = ensureCtx();
    if (!c) {
        queueSirenInit();
        return;
    }
    loadStarted = true;
    for (const livery of SIREN_LIVERIES) {
        fetch(SIREN_URLS[livery])
            .then(r => r.ok ? r.arrayBuffer() : Promise.reject(new Error(`siren fetch ${r.status}`)))
            .then(ab => c.decodeAudioData(ab))
            .then(buf => { buffers[livery] = buf; })
            .catch(err => console.warn('[siren-sfx] load failed:', livery, err.message));
    }
}

export function preloadSirens() {
    if (SIREN_LIVERIES.length === 0) return;
    bindGlobalAudioUnlock();
    startLoadingBuffers();
}

function startVoice(key, livery) {
    const c = ensureCtx();
    if (!c) return null;
    const buf = buffers[livery];
    if (!buf) return null;
    resumeUnlockedAudioContext(c);
    const src = c.createBufferSource();
    src.buffer = buf;
    src.loop = true;
    let tail = src;
    let filter = null;
    if (typeof c.createBiquadFilter === 'function') {
        filter = c.createBiquadFilter();
        filter.type = 'lowpass';
        filter.frequency.value = 18000;
        filter.Q.value = 0.7;
        tail = tail.connect(filter);
    }
    const g = c.createGain();
    g.gain.value = 0;
    tail = tail.connect(g);
    let panner = null;
    if (typeof c.createStereoPanner === 'function') {
        panner = c.createStereoPanner();
        panner.pan.value = 0;
        tail = tail.connect(panner);
    }
    tail.connect(getAudioDestination(c));
    src.start();
    return { source: src, filter, gain: g, panner, livery };
}

function stopVoice(voice) {
    try {
        // Quick fade so abrupt stop doesn't click.
        const t = ctx.currentTime;
        voice.gain.gain.cancelScheduledValues(t);
        voice.gain.gain.setTargetAtTime(0, t, 0.04);
        voice.source.stop(t + 0.15);
    } catch (_) { /* ignore */ }
    try {
        voice.source.disconnect();
        voice.filter?.disconnect();
        voice.gain.disconnect();
        voice.panner?.disconnect();
    } catch (_) {}
}

// activeList: Array<{ key, livery, distanceM, gain?, pan?, dopplerRate?, lowpassHz? }>.
// Keys not present in this frame's list are stopped; new keys are started;
// survivors get 3D distance attenuation, stereo pan, air-absorption lowpass,
// and acoustic Doppler pitch shift updated smoothly each frame.
export function updateSirens(activeList) {
    if (SIREN_LIVERIES.length === 0) return;
    if (!ctx && !ensureCtx()) {
        queueSirenInit();
        return;
    }

    // Pick the MAX_VOICES nearest entries — anything further is silent.
    const sorted = activeList
        .filter(e => SIREN_URLS[e.livery] && e.distanceM <= AUDIBLE_M && (e.gain == null || e.gain > 0.002))
        .sort((a, b) => a.distanceM - b.distanceM)
        .slice(0, MAX_VOICES);
    const wantKeys = new Set(sorted.map(e => e.key));

    // Stop voices whose key dropped out.
    for (const [key, voice] of liveVoices) {
        if (!wantKeys.has(key)) {
            stopVoice(voice);
            liveVoices.delete(key);
        }
    }

    // Start / update survivors.
    const now = ctx.currentTime;
    for (const e of sorted) {
        let voice = liveVoices.get(e.key);
        if (!voice) {
            voice = startVoice(e.key, e.livery);
            if (!voice) continue;     // buffer not decoded yet
            liveVoices.set(e.key, voice);
        }
        let targetGain;
        if (Number.isFinite(e.gain)) {
            targetGain = Math.max(0, Math.min(1, e.gain)) * MAX_GAIN;
        } else {
            const d = Math.max(SIREN_REF_M, e.distanceM);
            const inv = (SIREN_REF_M / d) * (SIREN_REF_M / d);
            const fade = Math.max(0, 1 - e.distanceM / AUDIBLE_M);
            targetGain = inv * fade * MAX_GAIN;
        }
        voice.gain.gain.setTargetAtTime(targetGain, now, 0.08);
        if (voice.panner && Number.isFinite(e.pan)) {
            voice.panner.pan.setTargetAtTime(Math.max(-1, Math.min(1, e.pan)), now, 0.06);
        }
        if (Number.isFinite(e.dopplerRate)) {
            const rate = Math.max(0.75, Math.min(1.3, e.dopplerRate));
            voice.source.playbackRate.setTargetAtTime(rate, now, 0.08);
        }
        if (voice.filter && Number.isFinite(e.lowpassHz)) {
            voice.filter.frequency.setTargetAtTime(Math.max(600, Math.min(20000, e.lowpassHz)), now, 0.08);
        }
    }
}

export function stopAllSirens() {
    for (const voice of liveVoices.values()) stopVoice(voice);
    liveVoices.clear();
}
