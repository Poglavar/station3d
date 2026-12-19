// Landmarks light up through the CITY's dusk switch, not their own layer.
//
// The regression this exists for: the bespoke landmark layer owned the only
// code that raised emissiveIntensity (applyLateNight / setNightLights). When
// that layer was unmounted, every lit window and LED strip on every landmark
// went permanently dark and nothing reported it — the parts still arrived, the
// materials still carried their emissive COLOUR, and the intensity just stayed
// at 0 forever. Run: npm run test:unit (in website/station-3d).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    statedNightIntensity, NIGHT_STATED_EMISSIVE, NIGHT_STATED_EDGE_LIGHT_FACTOR,
} from '../core/stated-night-lights.js';
import { glassProfile, roomLevels, updateRoomLevels, writePane, markCrownSteps, filterSpecularHighlights, applyPaneLighting } from '../core/window-occupancy.js';
import { ShaderLib } from 'three';

test('room schedules vary by use, fade through midnight and leave no lights by day', () => {
    const sample = hour => {
        updateRoomLevels(true, hour);
        return Array.from(roomLevels.value);
    };
    const evening = sample(21), late = sample(3);
    assert.ok(evening[0] > evening[1] && evening[2] > evening[3]);
    assert.ok(evening.every((level, i) => level > late[i]));
    assert.deepEqual(sample(21), evening);
    assert.deepEqual(sample(24), sample(0));
    const before = sample(23.999), after = sample(0);
    assert.ok(after.every((level, i) => Math.abs(level - before[i]) < 0.005));
    updateRoomLevels(false, 12);
    assert.deepEqual(Array.from(roomLevels.value), [0, 0, 0, 0]);
});

test('a glass pane has a single stable room across both triangles and anchor changes', () => {
    const profile = glassProfile({ kind: 'glass', window_use: 'office' });
    const p = [0, 3, 0, 2, 3, 0, 2, 5, 0, 0, 3, 0, 2, 5, 0, 0, 5, 0];
    const uv = new Float32Array(12);
    writePane(uv, p, 0, 0, profile, 1000, 500);
    writePane(uv, p, 9, 0, profile, 1000, 500);
    for (let i = 0; i < 12; i += 2) {
        assert.equal(uv[i], uv[0]);
        assert.equal(uv[i + 1], 2);
    }
    const copy = new Float32Array(6);
    writePane(copy, p.map((v, i) => i % 3 ? v : v + 100), 0, 0, profile, 900, 500);
    assert.deepEqual(copy, uv.slice(0, 6));
    assert.equal(glassProfile({ kind: 'litGlass', emissive: 'ff0000' }), 0);
    assert.equal(glassProfile({ kind: 'metal' }), 0);
    const roof = new Float32Array(6);
    writePane(roof, p, 0, 1, profile, 0, 0);
    assert.ok(roof.every(v => v === 0));
    const shader = { ...ShaderLib.standard, uniforms: {} };
    applyPaneLighting(shader);
    assert.equal(shader.uniforms.uRooms, roomLevels);
    assert.match(shader.vertexShader, /vRoom = uv;/);
    assert.match(shader.fragmentShader, /totalEmissiveRadiance \+= tint/);
});

test('only the highest eligible office or hotel panes get a crown accent', () => {
    const points = [0, 21, 0, 2, 21, 0, 2, 23, 0, 0, 24, 0, 2, 24, 0, 2, 26, 0];
    for (const type of [1, 2, 3, 4, 5]) {
        const uv = new Float32Array(12);
        for (const i of [0, 9]) writePane(uv, points, i, 0, type, 0, 0);
        Array.from(markCrownSteps(uv, points, type, 26));
        assert.equal(uv[1], type);
        const expected = type === 2 || type === 3 ? type + 10 : type;
        for (const index of [7, 9, 11]) assert.equal(uv[index], expected);
    }
    const shader = { ...ShaderLib.standard };
    filterSpecularHighlights(shader);
    assert.match(shader.fragmentShader, /roughnessFactor = max/);
});

test('curtain walls interpolate room boundaries and decorative glass stays uniform', () => {
    const points = [0, 0, 0, 24, 0, 0, 24, 30, 0];
    const uv = new Float32Array(6);
    writePane(uv, points, 0, 0, glassProfile({ kind: 'glass' }), 0, 0);
    assert.deepEqual([...uv], [0, 21, 7.5, 21, 7.5, 21]);
    const profile = glassProfile({ kind: 'glass', window_use: 'hotel', window_layout: 'curtain' });
    writePane(uv, points, 0, 0, profile, 0, 0);
    assert.deepEqual([...uv], [0, 23, 7.5, 23, 7.5, 23]);
    const accent = glassProfile({ kind: 'glass', window_layout: 'accent' });
    const facets = new Float32Array(6);
    writePane(facets, points, 0, 0.9, accent, 0, 0);
    assert.deepEqual([...facets], [0, 7, 0, 7, 0, 7]);
    assert.equal(glassProfile({ kind: 'glass', window_layout: 'accent', texture: {} }), 0);
});

test('untagged full-height glazing shares one room grid across the diagonal', () => {
    const points = [0, 4, 0, 28.7, 4, 0, 28.7, 73.6, 0, 0, 4, 0, 28.7, 73.6, 0, 0, 73.6, 0];
    const uv = new Float32Array(12);
    for (const i of [0, 9]) writePane(uv, points, i, 0, 1, 0, 0);
    assert.deepEqual([...uv], [0, 21, 8.96875, 21, 8.96875, 21, 0, 21, 8.96875, 21, 0, 21]);
    for (const [width, height, normalY, use, tag] of [
        [41, 2.6, 0, 2, 22], [3.3, 10, 0, 3, 23], [28, 0.8, 0, 1, 0],
        [28, 20, 0.8, 1, 0], [1, 20, 0, 1, 0], [28, 20, 0, 5, 0],
    ]) {
        const sample = new Float32Array(6);
        writePane(sample, [0, 0, 0, width, 0, 0, width, height, 0], 0, normalY, use, 0, 0);
        assert.equal(sample[1], tag);
    }
});

test('nothing glows by day', () => {
    // A landmark burning its night windows at noon is as wrong as one dark at
    // midnight, and far more obvious.
    for (const kind of ['litGlass', 'edgeLight', 'glass', 'concrete', 'metal']) {
        assert.equal(statedNightIntensity(kind, false), 0, kind);
    }
});

test('a stated night light comes on after dark', () => {
    assert.ok(statedNightIntensity('litGlass', true) > 0);
    assert.ok(statedNightIntensity('edgeLight', true) > 0);
});

test('LED strips burn hotter than lit windows', () => {
    // Not cosmetic: the strips read as light SOURCES and the windows as rooms
    // behind glass. Equalise them and Cibona loses the thing it is actually
    // recognisable by after dark, because the shaft goes almost black.
    const strip = statedNightIntensity('edgeLight', true);
    const window_ = statedNightIntensity('litGlass', true);
    assert.ok(strip > window_, `edge light ${strip} must exceed lit glass ${window_}`);
    assert.equal(strip, NIGHT_STATED_EMISSIVE * NIGHT_STATED_EDGE_LIGHT_FACTOR);
});

test('a kind nobody has modelled yet still lights up', () => {
    // The set of material kinds is DATA — the server sends whatever the bake
    // stored, and a new landmark may introduce one. An unknown kind must fall
    // back to the ordinary lit level, never to darkness, or the next landmark
    // to invent 'neonSign' ships silently unlit.
    assert.equal(statedNightIntensity('neonSign', true), NIGHT_STATED_EMISSIVE);
    assert.equal(statedNightIntensity(undefined, true), NIGHT_STATED_EMISSIVE);
});
