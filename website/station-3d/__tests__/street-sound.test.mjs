import test from 'node:test';
import assert from 'node:assert/strict';
import {
    behindWall, CAR_VOICES, createStreetMixer, footstepProfile, sampleStreetGround,
    soundSurface, streetAmbience, TRAM_VOICES, tyreProfile,
} from '../core/street-sound.js';
import { createStructuralTramTrackbedSupportIndex } from '../core/structural-tram-corridor.js';
import { createRenderedRoadSurfaceRegistry } from '../core/rendered-road-surface.js';
import { buildLandmarkWalkIndex, landmarkWallFootprint } from '../core/landmark-walk-surfaces.js';

const ear = { x: 0, y: 1.6, z: 0, rightX: 1, rightZ: 0, groundY: 0 };
const car = { id: 'one', state: 'moving', speedMps: 15, heading: 0, x: -20, z: 2, y: 0 };
const tram = { ...car, id: 'two', state: 'rail-moving' };
const sample = () => ({ surface: 'asphalt', major: false });
const scene = { now: 0, ear, sample, buildings: () => [], traffic: [car] };
const wall = { segments: [{ ax: -2, az: -2, bx: -2, bz: 5, baseY: 0, topY: 10 }] };

test('passing traffic pans, approaches, recedes and follows a head turn', () => {
    const mix = createStreetMixer();
    const [far] = mix(scene).voices;
    const at = (now, x, head = ear) => mix({ ...scene, now, ear: head, traffic: [{ ...car, x }] }).voices[0];
    const approaching = at(0.1, -18.5);
    assert.ok(approaching.pan < -0.9 && approaching.level > far.level);
    assert.ok(approaching.rate > 1.04 && approaching.rate < 1.05);
    const passing = at(1.3, 0);
    assert.equal(passing.pan, 0);
    assert.equal(passing.rate, 1, 'no interpolation across a long stall');
    const leaving = at(1.4, 1.5);
    assert.ok(leaving.rate < 1 && leaving.pan > 0 && leaving.level < passing.level);
    assert.ok(at(1.5, 3, { ...ear, rightX: -1 }).pan < 0);
    assert.equal(at(1.6, 40).rate, 1, 'no velocity spike after relocation');
    assert.equal(at(1.7, 85), undefined);
});

test('relative velocity cancels for a following vehicle and does not survive despawn', () => {
    const mix = createStreetMixer();
    mix(scene);
    assert.equal(mix({ ...scene, now: 0.1, ear: { ...ear, x: 1.5 },
        traffic: [{ ...car, x: -18.5 }] }).voices[0].rate, 1);
    mix({ ...scene, now: 0.2, traffic: [] });
    assert.equal(mix({ ...scene, now: 0.3 }).voices[0].rate, 1);
});

test('a corner removes treble, retains tram rumble and opens up on clearing the wall', () => {
    const mix = createStreetMixer();
    const traffic = [car, tram];
    const [open, clear] = mix({ ...scene, traffic }).voices;
    const [quiet, roundCorner] = mix({ ...scene, traffic, now: 0.4, buildings: () => [wall, wall] }).voices;
    assert.ok(quiet.cutoff < open.cutoff && quiet.level < open.level);
    assert.ok(roundCorner.cutoff < clear.cutoff && roundCorner.level < clear.level);
    assert.ok(roundCorner.level > clear.level * 0.4);
    assert.ok(Math.abs(roundCorner.pan) < Math.abs(clear.pan));
    const revealed = mix({ ...scene, traffic: [{ ...tram, x: -1, heading: 0.12 }],
        now: 0.5, buildings: () => [wall] }).voices[0];
    assert.equal(revealed.cutoff, clear.cutoff);
    assert.ok(revealed.curve > 0);
    for (const source of [{ ...car, x: 5 }, { ...car, z: 100 }, { ...car, x: -1 }]) {
        assert.equal(behindWall(ear, source, [wall]), false);
    }
    assert.equal(behindWall({ ...ear, y: 30 }, car, [wall]), false);
});

test('timetable trams with positions only start rolling on movement', () => {
    const mix = createStreetMixer();
    const ride = (now, x) => mix({ ...scene, now, traffic: [{ ...tram, x, speedMps: 0 }] });
    assert.equal(ride(0, -31).voices.length, 0);
    assert.ok(Math.abs(ride(0.1, -30).voices[0].speed - 10) < 1e-6);
    assert.equal(ride(0.2, -30).voices.length, 0);
});

test('a moving voice reaches a previously uncut wall within the same sound window', () => {
    const index = buildLandmarkWalkIndex([
        -5, 0, 1, -5, 0, 3, -5, 4, 3,
        -5, 0, 1, -5, 4, 3, -5, 4, 1,
    ]);
    const model = { landmarkWalk: index, minX: -5, maxX: -5, minZ: 1, maxZ: 3 };
    let reads = 0;
    const buildings = (...args) => { reads++; return [landmarkWallFootprint(model, ...args)]; };
    const mix = createStreetMixer();
    const at = (now, z) => mix({ ...scene, now, traffic: [{ ...car, z }], buildings }).voices[0].cutoff;
    assert.equal(at(0, 20), 11000);
    assert.equal(index.walls.query, 0, 'wall sits inside the bounds but away from the ray');
    assert.equal(at(.1, 8), 480);
    assert.equal(at(.2, 9), 480);
    assert.equal(index.walls.query, 1);
    assert.equal(reads, 1);
    const sliced = landmarkWallFootprint(model, 0, 0, 110, { minY: .6, maxY: 1.6 });
    const plain = { segments: sliced.segments };
    for (let x = -10; x <= 10; x++) for (let z = -10; z <= 10; z++) {
        const source = { x, z, y: 1 };
        assert.equal(behindWall(ear, source, [sliced]), behindWall(ear, source, [plain]));
        assert.equal(behindWall(source, ear, [sliced]), behindWall(source, ear, [plain]));
    }
});

test('the loudest sources fit a bounded pool and the player only adds rolling tyres', () => {
    const traffic = Array.from({ length: 60 }, (_, i) =>
        ({ ...(i >= 50 ? tram : car), x: i + 1, id: String(i) }));
    traffic.unshift({ ...car, x: 0, state: 'parked' }, { ...tram, x: 0, state: 'rail-wrecked' });
    let reads = 0;
    const mix = createStreetMixer();
    const params = { ...scene, traffic, buildings: () => { reads++; return []; },
        driving: { x: 0, y: 0, z: 0, speed: 10 } };
    const { voices } = mix(params);
    assert.equal(voices.length, CAR_VOICES + TRAM_VOICES + 1);
    assert.equal(voices.filter(v => v.tram).length, TRAM_VOICES);
    assert.equal(voices[0].id, '0');
    assert.equal(voices.at(-1).own, true);
    assert.equal(voices.at(-1).pan, 0);
    mix({ ...params, now: 0.1 });
    assert.equal(reads, 1);
    assert.deepEqual(mix({ ...scene, now: 0.2, traffic: [], driving: { speed: 0 } }).voices, []);
});

test('wheel and foot contact follow the winning triangle, material tags and painted ground', () => {
    const roads = createRenderedRoadSurfaceRegistry();
    const top = (y, surfaceMaterial, surfaceType) => ({ surfaceMaterial, surfaceType, drivable: true,
        positions: [0, y, 0, 4, y, 0, 0, y, 4] });
    roads.replace('decks', [top(0, 'sett', 'residential'), top(7, 'asphalt', 'primary')]);
    const paint = { paintAt: () => ({ record: { materialKey: 'decor-green' } }) };
    const ground = (x, y) => sampleStreetGround(roads.supportYAt, () => null, paint, x, 1, y);
    assert.deepEqual(ground(1, 0), { surface: 'stone', major: false });
    assert.deepEqual(ground(1, 7), { surface: 'asphalt', major: true });
    assert.equal(ground(5, 0).surface, 'grass');
    assert.equal(soundSurface('pedestrian-pavers'), 'stone');
    assert.equal(soundSurface('construction-gravel'), 'gravel');
    const step = footstepProfile('asphalt');
    assert.ok(footstepProfile('grass').weight < step.weight);
    assert.ok(footstepProfile('gravel').duration > step.duration);
    assert.ok(footstepProfile('stone').hz > step.hz);
    assert.ok(footstepProfile('concrete', 1).high > footstepProfile('concrete').high);
    const dry = tyreProfile('asphalt', 0);
    const wet = tyreProfile('asphalt', 1);
    assert.ok(wet.hz > dry.hz && wet.level > dry.level);
    const { voices } = createStreetMixer()({ ...scene, traffic: [{ ...car, surface: 'cobblestone' }] });
    assert.ok(voices[0].tyre.bumps > dry.bumps);
});

test('a paved tram strip over asphalt has a different texture from a rail bridge above it', () => {
    const quad = (y, heavyRail) => ({ heavyRail, a: { x: 0, z: 0, y }, b: { x: 1, z: 0, y },
        c: { x: 1, z: 1, y }, d: { x: 0, z: 1, y } });
    const rails = createStructuralTramTrackbedSupportIndex([quad(0.03, false), quad(6, true)]);
    const road = (x, z, { hit }) => {
        hit.part = { drivable: true, surfaceMaterial: 'asphalt', surfaceType: 'primary' };
        return 0;
    };
    const sample = (x, z, y) => sampleStreetGround(road, rails.supportYAtLocal, null, x, z, y);
    assert.equal(sample(0.5, 0.5, 0).surface, 'stone');
    assert.equal(sample(0.5, 0.5, 6).surface, 'gravel');
    assert.equal(sample(1.5, 0.5, 0).surface, 'asphalt');
    const onTrack = { ...car, surface: 'asphalt', x: 0.5, z: 0.5 };
    const { voices } = createStreetMixer()({ ...scene, traffic: [onTrack], sample });
    assert.ok(voices[0].tyre.bumps > 0);
});

test('a path through a park, a residential street and a major avenue have different beds', () => {
    const green = (x, z) => ({ surface: x || z ? 'grass' : 'concrete' });
    assert.equal(streetAmbience(ear, green, []).park, 1);
    assert.equal(streetAmbience(ear, sample, [car]).residential, 1);
    assert.equal(streetAmbience(ear, () => ({ major: true }), []).avenue, 1);
    const blend = streetAmbience(ear, green, [{ ...car, highway: 'primary' }]);
    assert.ok(blend.park > 0 && blend.avenue > 0);
    assert.equal(blend.park + blend.avenue + blend.residential, 1);
});

test('street audio waits for unlock, reuses voices and releases the graph on exit', async t => {
    const { startStreetAudio } = await import('../ui/street-audio.js');
    const { getAudioDestination, setAudioMuted, setAudioDucked } = await import('../core/audio-unlock.js');
    const events = new Map();
    const counts = { reads: 0, created: 0, started: 0, stopped: 0, closed: 0 };
    const param = () => ({
        value: 0, cancelScheduledValues() {},
        setValueAtTime(value) { this.value = value; },
        setTargetAtTime(value) { assert.ok(Number.isFinite(value)); this.value = value; },
    });
    const node = () => ({
        gain: param(), frequency: param(), playbackRate: param(), pan: param(), Q: param(),
        connect(destination) { return destination; }, disconnect() {}, setPeriodicWave() {},
        start() { counts.started++; }, stop() { counts.stopped++; },
    });
    const ctx = {
        state: 'running', currentTime: 0, sampleRate: 8000, destination: {},
        createOscillator: node, createGain: node, createBiquadFilter: node,
        createStereoPanner: node, createBufferSource: node, createPeriodicWave() {},
        createBuffer: () => ({ duration: 3, getChannelData: () => new Float32Array(24000) }),
        async close() { counts.closed++; },
    };
    globalThis.document = globalThis.window = {
        hidden: false,
        addEventListener(type, cb) { events.set(type, cb); },
        removeEventListener(type) { events.delete(type); },
        AudioContext: function () { counts.created++; return ctx; },
    };
    t.after(() => { delete globalThis.window; delete globalThis.document; });
    const read = () => { counts.reads++; return { ...scene, traffic: [car, tram] }; };
    const session = startStreetAudio();
    assert.equal(session.update(0, read), false);
    assert.equal(counts.created, 0);
    events.get('pointerdown')();
    assert.equal(session.update(1, read), true);
    assert.equal(session.update(20, read), false);
    assert.equal(counts.reads, 1);
    const started = counts.started;
    assert.ok(started > 0);
    session.update(100, () => ({ ...scene, traffic: [] }));
    session.update(200, () => ({ ...scene, traffic: [tram, { ...car, id: 'replacement' }] }));
    assert.equal(counts.started, started);
    const master = getAudioDestination(ctx).gain;
    setAudioDucked(true);
    assert.ok(master.value > 0 && master.value < 1);
    setAudioDucked(false);
    setAudioMuted(true);
    assert.equal(master.value, 0);
    assert.equal(session.update(300, read), false);
    setAudioMuted(false);
    assert.equal(session.update(310, read), true);
    document.hidden = true;
    events.get('visibilitychange')();
    assert.equal(session.update(400, read), false);
    document.hidden = false;
    events.get('visibilitychange')();
    assert.equal(session.update(450, read), true);
    session.stop();
    assert.equal(events.has('visibilitychange'), false);
    assert.equal(counts.created, 1);
    assert.equal(counts.closed, 1);
    assert.equal(counts.stopped, counts.started);
});
