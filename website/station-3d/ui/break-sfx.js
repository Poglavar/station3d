// Procedural 3D-spatialized Web Audio sound effects for breaking street objects
// (lamp posts, trees, traffic lights, road signs, trash bins, benches, shelters).
// Routes through getAudioDestination(ctx) and connectSpatialChain so global mute,
// 3D distance rolloff, stereo panning, and air-absorption filtering all apply.

import {
    bindGlobalAudioUnlock,
    createUnlockedAudioContext,
    getAudioDestination,
    resumeUnlockedAudioContext,
} from '../core/audio-unlock.js';
import { computeSpatialSound, connectSpatialChain } from '../core/spatial-audio.js';

let ctx = null;
let noiseBuf = null;

function ensureCtx() {
    if (ctx) return ctx;
    bindGlobalAudioUnlock();
    ctx = createUnlockedAudioContext();
    return ctx;
}

function getNoiseBuffer(c) {
    if (noiseBuf && noiseBuf.sampleRate === c.sampleRate) return noiseBuf;
    const len = Math.floor(c.sampleRate * 1.2);
    const buf = c.createBuffer(1, len, c.sampleRate);
    const ch = buf.getChannelData(0);
    for (let i = 0; i < len; i += 1) {
        ch[i] = Math.random() * 2 - 1;
    }
    noiseBuf = buf;
    return buf;
}

function playFilteredBurst(c, dest, { startAt, dur, filterType = 'bandpass', freq = 900, q = 1.5, gain = 0.25 }) {
    const src = c.createBufferSource();
    src.buffer = getNoiseBuffer(c);
    const filt = c.createBiquadFilter();
    filt.type = filterType;
    filt.frequency.setValueAtTime(freq, startAt);
    filt.Q.setValueAtTime(q, startAt);
    const g = c.createGain();
    g.gain.setValueAtTime(0.0001, startAt);
    g.gain.linearRampToValueAtTime(Math.max(0.0002, gain), startAt + 0.006);
    g.gain.exponentialRampToValueAtTime(0.0001, startAt + dur);
    src.connect(filt).connect(g).connect(dest);
    src.start(startAt, Math.random() * 0.4, dur + 0.02);
    src.stop(startAt + dur + 0.03);
}

function playMetallicPartial(c, dest, { startAt, dur, freq, endFreq = null, gain = 0.18, type = 'triangle' }) {
    const osc = c.createOscillator();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, startAt);
    if (endFreq != null) osc.frequency.exponentialRampToValueAtTime(Math.max(40, endFreq), startAt + dur);
    const g = c.createGain();
    g.gain.setValueAtTime(0.0001, startAt);
    g.gain.linearRampToValueAtTime(Math.max(0.0002, gain), startAt + 0.004);
    g.gain.exponentialRampToValueAtTime(0.0001, startAt + dur);
    osc.connect(g).connect(dest);
    osc.start(startAt);
    osc.stop(startAt + dur + 0.02);
}

function playGlassSparkle(c, dest, now, count, baseGain) {
    for (let i = 0; i < count; i += 1) {
        const delay = i * (0.022 + Math.random() * 0.028);
        const freq = 2600 + Math.random() * 4400;
        playMetallicPartial(c, dest, {
            startAt: now + delay,
            dur: 0.08 + Math.random() * 0.10,
            freq,
            gain: baseGain * (0.55 + Math.random() * 0.55),
            type: 'sine',
        });
    }
    playFilteredBurst(c, dest, {
        startAt: now + 0.01,
        dur: 0.26,
        filterType: 'highpass',
        freq: 3200,
        q: 1.0,
        gain: baseGain * 0.9,
    });
}

export function playBreakSound({
    material = 'lamp',
    x,
    y = null,
    z,
    impactSpeedMps = 10,
    secondary = false,
} = {}) {
    const c = ensureCtx();
    if (!c) return false;
    const dest = getAudioDestination(c);
    if (!dest) return false;

    const intensity = Math.max(0.35, Math.min(1.0, (Number(impactSpeedMps) || 8) / 16));
    const spatial = Number.isFinite(x) && Number.isFinite(z)
        ? computeSpatialSound({
            x,
            y,
            z,
            refDistM: 8,
            maxDistM: secondary ? 55 : 95,
            baseGain: (secondary ? 0.36 : 0.78) * intensity,
        })
        : { audible: true, gain: (secondary ? 0.32 : 0.7) * intensity, pan: 0, lowpassHz: 20000 };

    if (!spatial.audible || spatial.gain <= 0.004) return false;
    resumeUnlockedAudioContext(c);

    const bus = c.createGain();
    bus.gain.value = 1.0;
    connectSpatialChain(c, bus, {
        gain: spatial.gain,
        pan: spatial.pan,
        lowpassHz: spatial.lowpassHz,
        destination: dest,
    });

    const now = c.currentTime;
    const jitter = 0.92 + Math.random() * 0.16;

    if (material === 'glass-tinkle') {
        playGlassSparkle(c, bus, now, 5, 0.20);
        return true;
    }
    if (material === 'metal-clang' || material === 'lamp' || material === 'traffic-light') {
        playMetallicPartial(c, bus, { startAt: now, dur: 0.38, freq: 520 * jitter, endFreq: 380 * jitter, gain: 0.28 });
        playMetallicPartial(c, bus, { startAt: now, dur: 0.28, freq: 1180 * jitter, gain: 0.18, type: 'sawtooth' });
        playMetallicPartial(c, bus, { startAt: now, dur: 0.22, freq: 2150 * jitter, gain: 0.12, type: 'sine' });
        playFilteredBurst(c, bus, { startAt: now, dur: 0.14, filterType: 'bandpass', freq: 720, q: 1.2, gain: 0.34 });
        if (!secondary && material === 'lamp') {
            playGlassSparkle(c, bus, now + 0.04, 6, 0.16);
        }
        return true;
    }
    if (material === 'sign' || material === 'sign-ping') {
        playMetallicPartial(c, bus, { startAt: now, dur: 0.34, freq: 940 * jitter, endFreq: 810 * jitter, gain: 0.24 });
        playMetallicPartial(c, bus, { startAt: now, dur: 0.24, freq: 2240 * jitter, gain: 0.16, type: 'sine' });
        playFilteredBurst(c, bus, { startAt: now, dur: 0.10, filterType: 'bandpass', freq: 1650, q: 2.2, gain: 0.24 });
        return true;
    }
    if (material === 'bin' || material === 'bin-clatter') {
        playMetallicPartial(c, bus, { startAt: now, dur: 0.20, freq: 310 * jitter, endFreq: 190 * jitter, gain: 0.26 });
        playMetallicPartial(c, bus, { startAt: now + 0.07, dur: 0.16, freq: 440 * jitter, gain: 0.15 });
        playFilteredBurst(c, bus, { startAt: now, dur: 0.18, filterType: 'bandpass', freq: 620, q: 1.8, gain: 0.30 });
        return true;
    }
    if (material === 'tree' || material === 'wood-thud') {
        // Low timber snap + woody crackle + rustling leaves
        playMetallicPartial(c, bus, { startAt: now, dur: 0.22, freq: 165 * jitter, endFreq: 68, gain: 0.38, type: 'triangle' });
        playFilteredBurst(c, bus, { startAt: now, dur: 0.18, filterType: 'bandpass', freq: 420, q: 1.4, gain: 0.40 });
        if (!secondary) {
            playFilteredBurst(c, bus, { startAt: now + 0.04, dur: 0.12, filterType: 'bandpass', freq: 1150, q: 2.0, gain: 0.24 });
            playFilteredBurst(c, bus, { startAt: now + 0.08, dur: 0.42, filterType: 'highpass', freq: 1400, q: 0.7, gain: 0.20 });
        }
        return true;
    }
    if (material === 'bench') {
        // Crisp dry plank snaps + cast iron leg clank
        playFilteredBurst(c, bus, { startAt: now, dur: 0.12, filterType: 'bandpass', freq: 920, q: 1.6, gain: 0.38 });
        playFilteredBurst(c, bus, { startAt: now + 0.05, dur: 0.11, filterType: 'bandpass', freq: 1320, q: 1.8, gain: 0.30 });
        playMetallicPartial(c, bus, { startAt: now + 0.02, dur: 0.24, freq: 460 * jitter, endFreq: 310, gain: 0.22 });
        return true;
    }
    if (material === 'shelter') {
        // Dramatic tempered glass explosion + steel canopy crunch
        playMetallicPartial(c, bus, { startAt: now, dur: 0.36, freq: 340 * jitter, endFreq: 160, gain: 0.32 });
        playFilteredBurst(c, bus, { startAt: now, dur: 0.22, filterType: 'bandpass', freq: 580, q: 1.2, gain: 0.38 });
        playGlassSparkle(c, bus, now + 0.01, 10, 0.24);
        return true;
    }
    return false;
}
