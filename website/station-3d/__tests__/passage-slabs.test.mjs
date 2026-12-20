import test from 'node:test';
import assert from 'node:assert/strict';
import { createPassageSlabs, updatePassageSlabs, PASSAGE_SLICES } from '../core/passage-slabs.js';

function candidates({ masks, origin, scale }, point) {
    return point.reduce((bits, value, axis) => {
        const offset = Math.fround(Math.fround(value) - origin[axis]);
        const cell = Math.trunc(Math.fround(Math.fround(offset * scale[axis]) + 2));
        return bits & masks[3 * Math.max(0, Math.min(PASSAGE_SLICES - 1, cell)) + axis];
    }, -1);
}

function passage(i) {
    const a = i * Math.PI / 13;
    return {
        centerX: 20000 - i * 18, centerY: 3 + i, centerZ: -30000 + i * 19,
        rightX: Math.cos(a), rightZ: Math.sin(a),
        alongX: -Math.sin(a), alongZ: Math.cos(a),
        halfWidth: 2, halfHeight: 3, halfDepth: 14,
    };
}

test('rotated passage corners and interiors retain their bits across all 24 slots', () => {
    const slabs = createPassageSlabs();
    const volumes = Array.from({ length: 24 }, (_, i) => passage(i));
    updatePassageSlabs(slabs, volumes, 0.35);
    volumes.forEach((v, i) => {
        for (const x of [-2, 0, 2]) for (const y of [-3, 0, 3]) for (const z of [-14, 0, 14]) {
            const point = [v.centerX + x * v.rightX + z * v.alongX,
                v.centerY + y, v.centerZ + x * v.rightZ + z * v.alongZ];
            assert.ok(candidates(slabs, point) & (1 << i));
        }
    });
    assert.equal(candidates(slabs, [20000, 100, -30000]), 0);
    assert.equal(candidates(slabs, [20000, 3, -29600]), 0);
    assert.equal(candidates(slabs, [21000, 3, -30000]), 0);
});

test('moving and clearing active volumes updates already bound arrays and drops stale bits', () => {
    const slabs = createPassageSlabs();
    const bound = { ...slabs };
    updatePassageSlabs(slabs, [passage(0), passage(23)], 0.35);
    assert.equal(candidates(bound, [20000, 3, -30000]), 1);
    updatePassageSlabs(slabs, [passage(23)], 0.35);
    assert.equal(candidates(bound, [20000, 3, -30000]), 0);
    assert.equal(candidates(bound, [19586, 26, -29563]), 1);
    updatePassageSlabs(slabs, [], 0.35);
    assert.equal(candidates(bound, [19586, 26, -29563]), 0);
});

test('skewed bases use inverse bounds and singular bases fall back to the exact loop', () => {
    const slabs = createPassageSlabs();
    const v = { ...passage(0), alongX: 1, alongZ: 0.1 };
    updatePassageSlabs(slabs, [v], 0.35);
    assert.equal(candidates(slabs, [19998, 3, -29840]), 1);
    updatePassageSlabs(slabs, [{ ...v, alongZ: 0 }], 0.35);
    assert.equal(candidates(slabs, [20000, 3, 10000]), -1);
});
