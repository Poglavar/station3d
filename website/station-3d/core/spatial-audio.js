// Shared 3D spatial-audio model for world sound effects (car horns, emergency
// sirens, tram bells/doors, dog barks, street voices).
// Pure math + lightweight Web Audio node wiring:
//   - True 3D Euclidean distance attenuation (including vertical altitude Y so
//     aircraft / high jetpack views never hear ground street horns at full volume)
//   - Smooth stereo panning from listener right-vector projection
//   - Acoustic Doppler shift from source/listener radial velocity (c = 343 m/s)
//   - Air-absorption & closed-cabin low-pass filtering

const SPEED_OF_SOUND_MPS = 343.0;
const MIN_DOPPLER_RATE = 0.78;
const MAX_DOPPLER_RATE = 1.28;

const listenerState = {
    x: 0,
    y: 0,
    z: 0,
    rightX: 1,
    rightZ: 0,
    vx: 0,
    vy: 0,
    vz: 0,
    exteriorGain: 1.0,
    exteriorLowpassHz: 20000,
    initialized: false,
};

function clamp(v, lo, hi) {
    return v < lo ? lo : (v > hi ? hi : v);
}

function smoothstep(edge0, edge1, x) {
    if (edge1 === edge0) return x >= edge1 ? 1 : 0;
    const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
    return t * t * (3 - 2 * t);
}

export function setSpatialAudioListener({
    x,
    y,
    z,
    rightX = 1,
    rightZ = 0,
    vx = 0,
    vy = 0,
    vz = 0,
    exteriorGain = 1.0,
    exteriorLowpassHz = 20000,
} = {}) {
    if (Number.isFinite(x)) listenerState.x = x;
    if (Number.isFinite(y)) listenerState.y = y;
    if (Number.isFinite(z)) listenerState.z = z;
    const rLen = Math.hypot(rightX, rightZ);
    if (rLen > 1e-4) {
        listenerState.rightX = rightX / rLen;
        listenerState.rightZ = rightZ / rLen;
    }
    listenerState.vx = Number.isFinite(vx) ? clamp(vx, -120, 120) : 0;
    listenerState.vy = Number.isFinite(vy) ? clamp(vy, -120, 120) : 0;
    listenerState.vz = Number.isFinite(vz) ? clamp(vz, -120, 120) : 0;
    listenerState.exteriorGain = Number.isFinite(exteriorGain) ? clamp(exteriorGain, 0, 1) : 1.0;
    listenerState.exteriorLowpassHz = Number.isFinite(exteriorLowpassHz)
        ? clamp(exteriorLowpassHz, 600, 20000)
        : 20000;
    listenerState.initialized = true;
}

export function getSpatialAudioListener() {
    return { ...listenerState };
}

export function resetSpatialAudioListener() {
    listenerState.x = 0;
    listenerState.y = 0;
    listenerState.z = 0;
    listenerState.rightX = 1;
    listenerState.rightZ = 0;
    listenerState.vx = 0;
    listenerState.vy = 0;
    listenerState.vz = 0;
    listenerState.exteriorGain = 1.0;
    listenerState.exteriorLowpassHz = 20000;
    listenerState.initialized = false;
}

// Compute physical 3D attenuation, stereo pan, acoustic Doppler rate, and
// air-absorption low-pass cutoff for a sound source at (x, y, z) moving at
// (vx, vy, vz) relative to the current (or supplied) listener.
export function computeSpatialSound({
    x,
    y = null,
    z,
    vx = 0,
    vy = 0,
    vz = 0,
    refDistM = 6,
    maxDistM = 95,
    rolloff = 1.55,
    baseGain = 1.0,
    basePitch = 1.0,
    exterior = true,
    listener = null,
} = {}) {
    const ear = listener || listenerState;
    if (!Number.isFinite(x) || !Number.isFinite(z)) {
        return { audible: false, distanceM: Infinity, gain: 0, pan: 0, dopplerRate: 1, playbackRate: basePitch, lowpassHz: 20000 };
    }
    const extMul = exterior ? clamp(Number(ear.exteriorGain ?? 1), 0, 1) : 1.0;
    if (extMul <= 0.002) {
        return { audible: false, distanceM: Infinity, gain: 0, pan: 0, dopplerRate: 1, playbackRate: basePitch, lowpassHz: 800 };
    }

    const dx = x - (Number(ear.x) || 0);
    const dy = (Number.isFinite(y) && Number.isFinite(ear.y)) ? (y - ear.y) : 0;
    const dz = z - (Number(ear.z) || 0);
    const distanceM = Math.hypot(dx, dy, dz);
    if (!Number.isFinite(distanceM) || distanceM >= maxDistM) {
        return { audible: false, distanceM, gain: 0, pan: 0, dopplerRate: 1, playbackRate: basePitch, lowpassHz: 1200 };
    }

    const ref = Math.max(0.5, refDistM);
    const clampedD = Math.max(ref, distanceM);
    const invAtt = Math.pow(ref / clampedD, rolloff);
    const farFade = 1 - smoothstep(maxDistM * 0.68, maxDistM, distanceM);
    const gain = clamp(baseGain * invAtt * farFade * extMul, 0, 1);
    if (gain < 0.004) {
        return { audible: false, distanceM, gain: 0, pan: 0, dopplerRate: 1, playbackRate: basePitch, lowpassHz: 1200 };
    }

    // Stereo pan: project horizontal offset onto listener right vector, softening
    // near zero distance so sounds directly at the camera stay centered.
    const rX = Number.isFinite(ear.rightX) ? ear.rightX : 1;
    const rZ = Number.isFinite(ear.rightZ) ? ear.rightZ : 0;
    const horizProjection = (dx * rX + dz * rZ) / Math.max(1.0, distanceM);
    const nearBlend = clamp(distanceM / 2.5, 0, 1);
    const pan = clamp(horizProjection * nearBlend, -0.95, 0.95);

    // Acoustic Doppler: radial closing speed along unit vector from source -> ear.
    let doppler = 1.0;
    if (distanceM > 0.5) {
        const ux = -dx / distanceM;
        const uy = -dy / distanceM;
        const uz = -dz / distanceM;
        const relVx = (Number(vx) || 0) - (Number(ear.vx) || 0);
        const relVy = (Number(vy) || 0) - (Number(ear.vy) || 0);
        const relVz = (Number(vz) || 0) - (Number(ear.vz) || 0);
        const closingMps = clamp(relVx * ux + relVy * uy + relVz * uz, -95, 95);
        doppler = clamp(SPEED_OF_SOUND_MPS / Math.max(200, SPEED_OF_SOUND_MPS - closingMps), MIN_DOPPLER_RATE, MAX_DOPPLER_RATE);
    }
    const playbackRate = clamp((Number(basePitch) || 1.0) * doppler, 0.5, 2.0);

    // Air absorption: high frequencies attenuate progressively with distance,
    // capped by closed-cabin isolation when inside a vehicle/aircraft.
    const distFrac = clamp(distanceM / Math.max(1, maxDistM), 0, 1);
    const airCutoff = 18000 * Math.pow(1 - distFrac * 0.85, 2.2) + 1200;
    const cabinCap = exterior ? clamp(Number(ear.exteriorLowpassHz ?? 20000), 600, 20000) : 20000;
    const lowpassHz = clamp(Math.min(airCutoff, cabinCap), 600, 20000);

    return {
        audible: true,
        distanceM,
        gain,
        pan,
        dopplerRate: doppler,
        playbackRate,
        lowpassHz,
    };
}

// Wire a Web Audio source through optional low-pass filter -> gain -> stereo panner
// -> destination, returning the created nodes for callers that update or disconnect them.
export function connectSpatialChain(ctx, sourceNode, {
    gain = 1.0,
    pan = 0,
    lowpassHz = 20000,
    destination = null,
} = {}) {
    let tail = sourceNode;
    let filter = null;
    if (lowpassHz < 16000 && typeof ctx?.createBiquadFilter === 'function') {
        filter = ctx.createBiquadFilter();
        filter.type = 'lowpass';
        filter.frequency.value = clamp(lowpassHz, 600, 20000);
        filter.Q.value = 0.7;
        tail = tail.connect(filter);
    }
    const gainNode = ctx.createGain();
    gainNode.gain.value = clamp(gain, 0, 1);
    tail = tail.connect(gainNode);

    let panner = null;
    if (typeof ctx?.createStereoPanner === 'function') {
        panner = ctx.createStereoPanner();
        panner.pan.value = clamp(pan, -1, 1);
        tail = tail.connect(panner);
    }
    if (destination) tail.connect(destination);
    return { filter, gainNode, panner };
}
