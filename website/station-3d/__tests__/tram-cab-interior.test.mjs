import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';

import { CAB_DISPLAY_SIZE_M, createCabInterior, deskMount } from '../models/vehicles/cab-interior.js';
import {
    CAB_DISPLAY_HEIGHT, CAB_DISPLAY_WIDTH, CAB_SIGN_HEIGHT, MIN_TEXT_PX,
    cabDisplayModel, cabDisplayScale, cabSignModel, drawCabDisplay, drawCabSign,
} from '../models/vehicles/cab-display.js';
import { setLang, t } from '../core/i18n.js';

// Records what is written where; letters are taken as 0.56 of their height wide.
function recorder() {
    const written = [];
    const ctx = new Proxy({ font: '' }, {
        get(target, key) {
            if (key in target) return target[key];
            if (key === 'measureText') return (s) => ({ width: String(s).length * 0.56 * parseFloat(target.font.split(' ')[1]) });
            if (key === 'fillText') {
                return (s, x, y, maxWidth = Infinity) => {
                    const px = parseFloat(target.font.split(' ')[1]);
                    const width = Math.min(maxWidth, String(s).length * 0.56 * px);
                    const left = target.textAlign === 'center' ? x - width / 2 : (target.textAlign === 'right' ? x - width : x);
                    written.push({ s: String(s), px, left, right: left + width, top: y - px * 0.4, bottom: y + px * 0.4 });
                };
            }
            return () => {};
        },
    });
    return { ctx, written };
}

test('nothing in the cab comes inside the camera\'s 0.5 m near plane', () => {
    const cab = createCabInterior();
    cab.updateMatrixWorld(true);
    const eye = new THREE.Vector3();
    const closest = new THREE.Vector3();
    const triangle = new THREE.Triangle();
    cab.traverse((mesh) => {
        if (!mesh.geometry) return;
        const p = mesh.geometry.attributes.position;
        const index = mesh.geometry.index;
        const count = index ? index.count : p.count;
        let nearest = Infinity;
        for (let i = 0; i < count; i += 3) {
            const at = (k) => new THREE.Vector3().fromBufferAttribute(p, index ? index.getX(i + k) : i + k).applyMatrix4(mesh.matrixWorld);
            triangle.set(at(0), at(1), at(2));
            if (triangle.getArea() < 1e-12) continue;
            triangle.closestPointToPoint(eye, closest);
            nearest = Math.min(nearest, closest.length());
        }
        assert.ok(nearest > 0.5, `${mesh.name || 'part'} is ${nearest.toFixed(3)} m from the eye`);
    });
});

test('the display is on the desk ahead, facing the driver', () => {
    const { position, basis } = deskMount(0, 0.5);
    const out = new THREE.Vector3().setFromMatrixColumn(basis, 2);
    const toEye = position.clone().negate().normalize();
    assert.ok(out.dot(toEye) > 0.98, 'the panel faces the eye');
    const below = Math.atan2(-position.y, -position.z) * 180 / Math.PI;
    assert.ok(below > 18 && below < 27, `${below.toFixed(1)}° below level`);
    // An upright 390 x 844 phone still shows it whole.
    const shownPx = 844 / 2 / Math.tan(Math.PI / 6) * CAB_DISPLAY_SIZE_M.width / position.length();
    assert.ok(shownPx < 390, `${shownPx.toFixed(0)} px wide`);
});

const driving = {
    speedKmh: 47.6, speedLimitKmh: 50, throttle: -0.5, altitudeM: 121.6, gradePct: -1.24, tripM: 12345, hour: 13.5,
    doorsOpen: false, night: true, passengers: 187, capacity: 200, balanceEur: 1234,
};

test('the display says what the tram does', () => {
    const m = cabDisplayModel(driving);
    assert.equal(m.speed, 48);
    assert.equal(m.overspeed, false);
    assert.equal(m.drive, 'cab.braking');
    assert.deepEqual(m.rows.map(([, value]) => value), ['−1.2 %', '122 m', '12.35 km']);
    assert.equal(m.clock, '13:30');
    assert.equal(cabDisplayModel({ ...driving, speedKmh: 53 }).overspeed, true);
    assert.equal(cabDisplayModel({ gradePct: -0.01 }).rows[0][1], '0.0 %');
});

for (const lang of ['hr', 'en']) {
    test(`every word on the display is readable, inside it and clear of the others (${lang})`, () => {
        globalThis.window ??= new EventTarget();
        setLang(lang);
        for (const state of [driving, { ...driving, doorsOpen: true, night: false, throttle: 0, speedKmh: 0 }]) {
            for (const compact of [false, true]) {
                const { ctx, written } = recorder();
                drawCabDisplay(ctx, state, t, { compact });
                assert.ok(written.length >= 3);
                for (const w of written) {
                    assert.ok(w.px >= MIN_TEXT_PX, `"${w.s}" is ${w.px} px`);
                    assert.ok(w.left >= 0 && w.right <= CAB_DISPLAY_WIDTH && w.top >= 0 && w.bottom <= CAB_DISPLAY_HEIGHT, `"${w.s}" runs off`);
                    assert.ok(!/^(cab|hud)\./.test(w.s), `"${w.s}" has no translation`);
                }
                written.forEach((a, i) => written.slice(i + 1).forEach((b) => {
                    const apart = a.right <= b.left || b.right <= a.left || a.bottom <= b.top || b.bottom <= a.top;
                    assert.ok(apart, `"${a.s}" overlaps "${b.s}"`);
                }));
            }
        }
    });
}

for (const [line, stop, detail] of [
    ['➡ Kamenarka · 305 m', 'Kamenarka', '305 m'],
    ['➡ Trg bana Josipa Jelačića · 1.3 km', 'Trg bana Josipa Jelačića', '1.3 km'],
    ['🛑 Na stanici: Murati · Polazak za 6 s', 'Murati', 'Polazak za 6 s'],
    ['🛑 At station: Trg bana Josipa Jelačića · Departs in 12 s', 'Trg bana Josipa Jelačića', 'Departs in 12 s'],
    ['Kamenarka', 'Kamenarka', ''],
]) {
    test(`the sign above the desk shows "${stop}" large and whole`, () => {
        const model = cabSignModel(line);
        assert.deepEqual([model.stop, model.detail], [stop, detail]);
        const { ctx, written } = recorder();
        drawCabSign(ctx, line);
        assert.deepEqual(written.map(w => w.s), detail ? [stop, detail] : [stop]);
        for (const w of written) {
            assert.ok(w.px >= 54, `"${w.s}" is only ${w.px} px`);
            assert.ok(w.left >= 0 && w.right <= CAB_DISPLAY_WIDTH && w.top >= 0 && w.bottom <= CAB_SIGN_HEIGHT, `"${w.s}" runs off`);
        }
        if (written[1]) assert.ok(written[0].right <= written[1].left, 'the stop and the distance are apart');
    });
}

test('a tram without passengers of its own shows no account', () => {
    assert.deepEqual(cabDisplayModel({ speedKmh: 10 }).account, []);
    assert.deepEqual(cabDisplayModel(driving).account.map(([name]) => name), ['cab.passengers', 'cab.revenue']);
});

test('the sign stands above the display and below the track ahead', () => {
    const cab = createCabInterior();
    const { sign } = cab.userData;
    assert.equal(sign.visible, false, 'nothing to say, nothing there');
    cab.updateMatrixWorld(true);
    const box = new THREE.Box3().setFromObject(sign);
    const below = (y, z) => Math.atan2(-y, -z) * 180 / Math.PI;
    const display = deskMount(0, 1).position;
    assert.ok(below(box.min.y, box.max.z) < below(display.y, display.z), 'it does not cover the display');
    assert.ok(below(box.max.y, box.min.z) > 6, `its top is ${below(box.max.y, box.min.z).toFixed(1)}° below level`);
});

test('the display is drawn at about the size it is seen', () => {
    const at = (viewHeightPx) => cabDisplayScale({ viewHeightPx, widthM: 0.436, distanceM: 0.91 });
    assert.ok(at(900) < at(1800));
    assert.ok(Math.abs(at(1800) * CAB_DISPLAY_WIDTH - 1.2 * 1559 * 0.436 / 0.91) < 40);
    assert.equal(at(undefined), 1);
});
