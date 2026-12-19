// Shared by walking, driving and rail sessions. All voices (including the
// stereo ambience) feed the normal mute/dialogue bus.
import {
    createUnlockedAudioContext, getAudioDestination, isAudioMuted,
    onAudioMuteChange, resumeUnlockedAudioContext, whenAudioUnlocked,
} from '../core/audio-unlock.js';
import { createStreetMixer } from '../core/street-sound.js';

function target(param, value, now, seconds = 0.065) {
    param.setTargetAtTime(value, now, seconds);
}

function filter(ctx, type, hz, q = 0.65) {
    const node = ctx.createBiquadFilter();
    node.type = type;
    node.frequency.value = hz;
    node.Q.value = q;
    return node;
}

// A shared mono noise loop, read at unrelated offsets and rates. A slow
// gain modulation makes the park rustle in gusts. At wheel speed the same
// modulation produces joints in paving and the double beat of rail wheels.
function texture(ctx, buffer, output, offset, hz, rate, beatHz, depth) {
    const noise = ctx.createBufferSource();
    noise.buffer = buffer;
    noise.loop = true;
    noise.playbackRate.value = rate;
    const band = filter(ctx, 'bandpass', hz, 0.85);
    const pulse = ctx.createGain();
    const lfo = ctx.createOscillator();
    lfo.frequency.value = beatHz;
    const amount = ctx.createGain();
    amount.gain.value = depth;
    lfo.connect(amount).connect(pulse.gain);
    const gain = ctx.createGain();
    gain.gain.value = 0;
    noise.connect(band).connect(pulse).connect(gain).connect(output);
    noise.start(0, offset % buffer.duration);
    lfo.start();
    return { level: gain.gain, hz: band.frequency, rate: noise.playbackRate,
        beat: lfo.frequency, depth: amount.gain, stop() { noise.stop(); lfo.stop(); } };
}

function createVoice(ctx, buffer, output, index, tram, own) {
    const lowpass = filter(ctx, 'lowpass', 11000);
    const pan = ctx.createStereoPanner?.();
    if (pan) lowpass.connect(pan).connect(output);
    else lowpass.connect(output);
    const roll = texture(ctx, buffer, lowpass, index * 0.417, 900, 1, 1, 0);
    const motor = ctx.createOscillator();
    // Unequal harmonics keep the low engine note audible on small speakers.
    // Electric traction has a higher, thinner whine over its steel wheel roar.
    const harmonics = tram ? [0, 0.7, 0.08, 0.25, 0, 0.11] : [0, 0.8, 0.46, 0.2, 0.22, 0.09, 0.08];
    motor.setPeriodicWave(ctx.createPeriodicWave(new Float32Array(harmonics.length), Float32Array.from(harmonics)));
    const motorGain = ctx.createGain();
    motorGain.gain.value = 0;
    motor.connect(motorGain).connect(lowpass);
    motor.start();
    const flange = tram && texture(ctx, buffer, lowpass, 1.81 + index, 2350, 1, 5.3, 0.35);
    const tuning = 0.92 + 0.16 * ((index * 0.618) % 1);
    return {
        update(voice, now) {
            const { speed, rate, level, tyre } = voice;
            if (pan) target(pan.pan, voice.pan, now, 0.045);
            target(lowpass.frequency, voice.cutoff, now, 0.08);
            const rpm = tram ? 120 + 23 * speed : 49 + 2.8 * speed;
            target(motor.frequency, tuning * rate * rpm, now);
            // The player's drivetrain already has its own sound.
            target(motorGain.gain, own ? 0 : level * (tram ? 0.012 : 0.016), now);
            target(roll.rate, rate * tuning * (0.62 + Math.min(1.1, speed / 24)), now);
            target(roll.hz, (tram ? 390 : tyre.hz) * rate, now);
            target(roll.level, level * (tram ? 0.118 : 0.044 * tyre.level), now);
            target(roll.beat, speed * (tram ? 0.48 : 5.6), now);
            target(roll.depth, tram ? 0.43 : tyre.bumps, now);
            if (flange) {
                target(flange.hz, 2350 * rate, now);
                target(flange.level, level * (0.013 + 0.095 * voice.curve), now, 0.15);
            }
        },
        silence(now) {
            target(motorGain.gain, 0, now, 0.04);
            target(roll.level, 0, now, 0.04);
            if (flange) target(flange.level, 0, now, 0.04);
        },
        stop() {
            roll.stop();
            motor.stop();
            if (flange) flange.stop();
            lowpass.disconnect();
            pan?.disconnect();
        },
    };
}

export function createStreetOutput(ctx) {
    const bus = ctx.createGain();
    bus.gain.value = 0;
    bus.connect(getAudioDestination(ctx));
    const buffer = ctx.createBuffer(1, 3 * ctx.sampleRate, ctx.sampleRate);
    const samples = buffer.getChannelData(0);
    for (let i = 0; i < samples.length; i++) samples[i] = Math.random() * 2 - 1;
    const beds = [];
    // Independent left/right rustle, distant neighbourhood hum and broader
    // avenue wash. The existing regional birds and rain keep their own cues.
    for (const side of [-1, 1]) {
        const pan = ctx.createStereoPanner?.();
        if (pan) {
            pan.pan.value = side * 0.7;
            pan.connect(bus);
        }
        const offset = side > 0 ? 1.41 : 0;
        beds.push({
            park: texture(ctx, buffer, pan || bus, offset, 1780, 0.84 + side * 0.06, 0.144 + side * 0.04, 0.58),
            residential: texture(ctx, buffer, pan || bus, offset + 0.4, 225, 0.61 + side * 0.09, 0.077, 0.18),
            avenue: texture(ctx, buffer, pan || bus, offset + 0.9, 580, 1.03 + side * 0.05, 0.21, 0.31),
        });
    }
    const pool = [];
    function silence() {
        target(bus.gain, 0, ctx.currentTime, 0.025);
        for (const slot of pool) slot.sound.silence(ctx.currentTime);
    }
    return {
        silence,
        update({ voices, bed }, exposure = 1) {
            const now = ctx.currentTime;
            target(bus.gain, exposure, now, 0.12);
            for (const layer of beds) {
                target(layer.park.level, bed.park * 0.009, now, 0.95);
                target(layer.residential.level, bed.residential * 0.014, now, 0.95);
                target(layer.avenue.level, bed.avenue * 0.032, now, 0.95);
            }
            // Identity survives rank changes. Reuse an evicted voice only for
            // the same instrument. The mixer bounds each instrument's count.
            for (const slot of pool) {
                if (slot.id != null && !voices.some(v => v.id === slot.id)) {
                    slot.sound.silence(now);
                    slot.id = null;
                }
            }
            for (const voice of voices) {
                const kind = voice.tram ? 'tram' : voice.own ? 'tyres' : 'car';
                let slot = pool.find(s => s.id === voice.id)
                    || pool.find(s => s.id == null && s.kind === kind);
                if (!slot) {
                    slot = { kind, sound: createVoice(ctx, buffer, bus, pool.length, voice.tram, voice.own) };
                    pool.push(slot);
                }
                slot.id = voice.id;
                slot.sound.update(voice, now);
            }
        },
        stop() {
            for (const { sound } of pool) sound.stop();
            for (const layer of beds) for (const sound of Object.values(layer)) sound.stop();
            bus.disconnect();
        },
    };
}

export function startStreetAudio() {
    let ctx, output, mixer, nextMs = 0;
    const unlock = () => {
        if (isAudioMuted() || document.hidden) return;
        ctx ||= createUnlockedAudioContext();
        if (ctx) resumeUnlockedAudioContext(ctx);
    };
    function quiet() {
        if (!mixer) return;
        output.silence();
        mixer = null;
        nextMs = 0;
    }
    function visibility() {
        if (document.hidden) quiet();
        else unlock();
    }
    const cancelUnlock = whenAudioUnlocked(unlock);
    const cancelMute = onAudioMuteChange(muted => muted ? quiet() : unlock());
    document.addEventListener('visibilitychange', visibility);
    return {
        quiet,
        update(nowMs, readScene) {
            if (!ctx || document.hidden || isAudioMuted() || nowMs < nextMs) return false;
            nextMs = nowMs + 75;
            output ||= createStreetOutput(ctx);
            mixer ||= createStreetMixer();
            const scene = readScene();
            output.update(mixer(scene), scene.exposure);
            return true;
        },
        stop() {
            document.removeEventListener('visibilitychange', visibility);
            cancelUnlock();
            cancelMute();
            output?.stop();
            ctx?.close().catch(() => {});
        },
    };
}
