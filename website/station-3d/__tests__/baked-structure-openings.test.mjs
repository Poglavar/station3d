import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
    BAKED_PORTAL_CUT_MAX,
    clearBakedProjectCutouts,
    getBakedProjectCutoutState,
    isPointInsideBakedProjectCutout,
    setBakedStructureOpenings,
    updateBakedProjectCutoutsFromRailFormation,
} from '../core/baked-project-cutout.js';

const box = x => ({ x, z: 0, tangentX: 0, tangentZ: -1, beforeM: 8, afterM: 12, halfWidthM: 3, minY: 123, maxY: 133 });

test('the ground is open under a drawn structure, with no rail project at all, and closes with it', () => {
    setBakedStructureOpenings([box(100)]);
    updateBakedProjectCutoutsFromRailFormation(null);
    assert.equal(isPointInsideBakedProjectCutout(100, -11, 126), true, 'ahead');
    assert.equal(isPointInsideBakedProjectCutout(100, 11, 126), false, 'behind it');
    assert.equal(isPointInsideBakedProjectCutout(104, 0, 126), false, 'beside it');
    assert.equal(isPointInsideBakedProjectCutout(100, 0, 150), false, 'far above it');
    setBakedStructureOpenings([]);
    updateBakedProjectCutoutsFromRailFormation(null);
    assert.equal(isPointInsideBakedProjectCutout(100, 0, 126), false);
});

test('more openings than the shader holds are left closed', () => {
    setBakedStructureOpenings(Array.from({ length: BAKED_PORTAL_CUT_MAX + 5 }, (_, i) => box(i * 20)));
    updateBakedProjectCutoutsFromRailFormation(null);
    assert.equal(getBakedProjectCutoutState().portalCount, BAKED_PORTAL_CUT_MAX);
    setBakedStructureOpenings([]);
    clearBakedProjectCutouts();
});
