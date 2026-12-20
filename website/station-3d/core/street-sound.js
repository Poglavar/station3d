// Local metres and seconds. No scene traversal or audio nodes in the mixer.
import { dopplerRate } from './film-engine-audio.js';

const clamp = (x, lo = 0, hi = 1) => Math.min(hi, Math.max(lo, x));
const MAJOR = new Set(['motorway', 'trunk', 'primary', 'secondary']);
export const SOUND_RADIUS_M = 110;
export const CAR_VOICES = 5;
export const TRAM_VOICES = 2;

export function soundSurface(material, type) {
    switch (material) {
        case 'sett': case 'cobblestone': case 'unhewn_cobblestone': case 'paving_stones':
        case 'pedestrian-pavers': return 'stone';
        case 'grass': case 'grass_paver': case 'decor-green': case 'decor-forest':
        case 'decor-flowerbed': return 'grass';
        case 'gravel': case 'fine_gravel': case 'dirt': case 'earth': case 'unpaved':
        case 'ground': case 'sand': case 'construction-gravel': case 'decor-sand': return 'gravel';
        case 'wood': case 'woodchips': return 'wood';
        case 'asphalt': case 'road-asphalt': case 'parking-asphalt': return 'asphalt';
        case 'concrete': case 'concrete-path': case 'decor-paving': case 'decor-edging':
        case 'cycle-base': case 'cycle-red': return 'concrete';
        default:
            if (type === 'pedestrian') return 'stone';
            if (['path', 'footway', 'steps', 'cycleway'].includes(type)) return 'concrete';
            return 'asphalt';
    }
}

// Use the same winning road triangle as support. A painted path has no
// geometry of its own. Never borrow a material from a bridge overhead.
export function sampleStreetGround(roadY, railY, paint, x, z, y) {
    const hit = {};
    const options = { maxY: y + 0.6, hit };
    const top = roadY(x, z, options);
    const track = railY(x, z, options);
    const part = top != null && top >= y - 1.5 ? hit.part : null;
    const type = part?.surfaceType;
    const major = MAJOR.has(type);
    // The top strip is paved on a street tramway and ballast on heavy rail.
    if (track != null && track >= y - 1.5 && (!part || track >= top - 0.01)) {
        return { surface: hit.quad.heavyRail ? 'gravel' : 'stone', trackbed: true, major };
    }
    const material = part?.surfaceMaterial || (!part?.drivable && paint?.paintAt(x, z)?.record?.materialKey);
    return { surface: soundSurface(material, type), major };
}

const footsteps = {
    // heel frequency and weight, scuff low/high cuts, duration, level
    asphalt:  [120, 1,   700,  2600, 0.042, 1],
    concrete: [147, 1,   950,  3700, 0.032, 1.1],
    stone:    [181, 1.1, 1200, 5200, 0.026, 1.45],
    wood:     [205, 1.2, 420,  1900, 0.056, 1.2],
    grass:    [88, 0.45, 490,  2100, 0.155, 1.7],
    gravel:   [101, 0.7, 1200, 6100, 0.115, 2],
};

export function footstepProfile(surface, rain = 0) {
    const [hz, weight, low, high, duration, gain] = footsteps[surface] || footsteps.asphalt;
    const wet = clamp(rain);
    return { hz, weight, low, high: high + 2300 * wet, duration: duration + 0.055 * wet,
        gain: gain * (1 + 0.6 * wet) };
}

export function tyreProfile(surface, rain) {
    const wet = clamp(rain);
    const stone = surface === 'stone';
    const soft = surface === 'grass' || surface === 'gravel';
    return {
        hz: (stone ? 530 : soft ? 870 : 1450) + wet * 2800,
        level: (stone ? 2.2 : soft ? 1.25 : 1) * (1 + wet * 0.6),
        bumps: stone ? 0.68 : soft ? 0.25 : 0,
    };
}

// Intersect the actual sight line with nearby wall spans. Stop at one
// obstruction so overlapping outlines and facade slices never stack losses.
export function behindWall(ear, source, footprints) {
    const dx = source.x - ear.x, dz = source.z - ear.z;
    for (const f of footprints) {
        if (f.minX > Math.max(ear.x, source.x) || f.maxX < Math.min(ear.x, source.x)
            || f.minZ > Math.max(ear.z, source.z) || f.maxZ < Math.min(ear.z, source.z)) continue;
        if (f.landmarkWalk) {
            // A diagonal's bounding box can cover a whole block. Reject a
            // model entirely to one side of the line before slicing it.
            const lo = dx * ((dx >= 0 ? f.minZ : f.maxZ) - ear.z)
                - dz * ((dz >= 0 ? f.maxX : f.minX) - ear.x);
            const hi = dx * ((dx >= 0 ? f.maxZ : f.minZ) - ear.z)
                - dz * ((dz >= 0 ? f.minX : f.maxX) - ear.x);
            const margin = 0.01 * (Math.abs(dx) + Math.abs(dz));
            if (lo > margin || hi < -margin) continue;
        }
        for (const w of f.segments) {
            const ex = w.bx - w.ax, ez = w.bz - w.az;
            const det = dx * ez - dz * ex;
            if (Math.abs(det) < 1e-8) continue;
            const ax = w.ax - ear.x, az = w.az - ear.z;
            const t = (ax * ez - az * ex) / det;
            const u = (ax * dz - az * dx) / det;
            if (t <= 0 || t >= 1 || u < 0 || u > 1) continue;
            const y = ear.y + (source.y - ear.y) * t;
            const base = w.baseY ?? f.baseY ?? source.y - 1;
            const top = w.topY ?? f.topY ?? base + (f.heightM ?? 12);
            if (y >= base && y <= top) return true;
        }
    }
    return false;
}

// A small cross samples neighbouring green space even on a paved path. A
// single verge beside an avenue should not turn the whole street into a park.
export function streetAmbience(ear, sample, traffic) {
    let green = 0, avenue = 0;
    for (const [dx, dz] of [[0, 0], [12, 0], [-12, 0], [0, 12], [0, -12]]) {
        const point = sample(ear.x + dx, ear.z + dz, ear.groundY);
        if (point.surface === 'grass') green++;
        if (point.major) avenue = 1;
    }
    for (const car of traffic) {
        if (MAJOR.has(car.highway)) {
            const distance = Math.hypot(car.x - ear.x, car.z - ear.z);
            avenue = Math.max(avenue, clamp((45 - distance) / 30));
        }
    }
    const park = clamp((green - 1) / 2) * (1 - 0.85 * avenue);
    return { park, avenue: avenue * (1 - park), residential: (1 - park) * (1 - avenue) };
}

function movingSource(item, ear, previous, dt) {
    const tram = item.state === 'rail-moving';
    const source = { x: item.x, y: item.y + 0.65, z: item.z };
    const dx = source.x - ear.x, dz = source.z - ear.z;
    const distance = Math.hypot(dx, source.y - ear.y, dz);
    const range = tram ? SOUND_RADIUS_M : 70;
    if (!(distance < range)) return null;
    const tracked = previous && dt > 0 && dt < 0.5;
    const motion = tracked ? Math.hypot(source.x - previous.x, source.z - previous.z) / dt : 0;
    // Timetable trams may only supply positions. Ignore teleportation and
    // camera cuts when differentiating range (listener motion included).
    const speed = item.speedMps || (tram && motion < 45 ? motion : 0);
    const closing = tracked ? (previous.distance - distance) / dt : 0;
    const rate = Math.abs(closing) < 85 && motion < 65 ? dopplerRate(closing) : 1;
    const pan = clamp((dx * ear.rightX + dz * ear.rightZ) / Math.max(distance, 1), -0.95, 0.95);
    const roll = clamp(speed / (tram ? 10 : 15));
    const level = Math.min(1, speed / 1.5) * (0.32 + 0.68 * roll)
        * (1 - distance / range) / (1 + distance / (tram ? 22 : 10));
    const turning = tracked ? Math.abs(Math.sin(item.heading - previous.heading)) / dt : 0;
    return { ...source, id: item.id, heading: item.heading, distance, tram, speed, rate, pan, level,
        surface: item.surface, highway: item.highway, curve: clamp((turning - 0.03) / 0.25) * roll };
}

// All observations expire on the next tick. Keep a little hysteresis at
// the voice limit, and reserve tram slots even on a busy road.
export function createStreetMixer() {
    let history = new Map(), lastTime = -Infinity, nextWalls = 0, nextBed = 0;
    let walls = [], bed;
    return function mix({ now, ear, traffic, sample, buildings, rain = 0, driving = null }) {
        const dt = now - lastTime;
        const cars = [], trams = [], next = new Map();
        for (const item of traffic) {
            if (item.state !== 'moving' && item.state !== 'rail-moving') continue;
            const previous = history.get(item.id);
            const voice = movingSource(item, ear, previous, dt);
            if (!voice) continue;
            next.set(item.id, voice);
            if (voice.level < 0.002) continue;
            voice.priority = voice.level * (previous?.selected ? 1.2 : 1);
            (voice.tram ? trams : cars).push(voice);
        }
        history = next;
        lastTime = now;
        const strongest = (a, b) => b.priority - a.priority;
        const voices = cars.sort(strongest).slice(0, CAR_VOICES)
            .concat(trams.sort(strongest).slice(0, TRAM_VOICES));
        if (voices.length && now >= nextWalls) {
            walls = buildings(ear.x, ear.z, SOUND_RADIUS_M, { minY: ear.y - 1, maxY: ear.y, deferSegments: true });
            nextWalls = now + 0.35;
        }
        for (const voice of voices) {
            voice.selected = true;
            const blocked = behindWall(ear, voice, walls);
            voice.cutoff = blocked ? (voice.tram ? 650 : 480) : 11000;
            if (blocked) {
                voice.level *= voice.tram ? 0.44 : 0.24;
                voice.pan *= 0.62;
            }
            if (!voice.tram) {
                const ground = sample(voice.x, voice.z, voice.y - 0.65);
                const surface = ground.trackbed || !voice.surface ? ground.surface : soundSurface(voice.surface, voice.highway);
                voice.tyre = tyreProfile(surface, rain);
            }
        }
        if (driving && driving.speed > 0.3) {
            const surface = sample(driving.x, driving.z, driving.y).surface;
            voices.push({ id: 'own-tyres', own: true, speed: driving.speed, rate: 1, pan: 0,
                level: 0.8 * clamp(driving.speed / 16), cutoff: 8500, tyre: tyreProfile(surface, rain) });
        }
        if (!bed || now >= nextBed) {
            bed = streetAmbience(ear, sample, traffic);
            nextBed = now + 0.75;
        }
        return { voices, bed };
    };
}
