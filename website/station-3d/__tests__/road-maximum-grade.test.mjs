// A road's tagged maximum grade is read as a ratio; a percent sign always means a percentage.
import test from 'node:test';
import assert from 'node:assert/strict';

import { roadMaximumGrade } from '../core/road-vertical-alignment.js';

const FALLBACK = 0.06;
const grade = value => roadMaximumGrade({ max_grade: value }, FALLBACK);

test('a value written with a percent sign is a percentage whatever its size', () => {
    assert.equal(grade('8%'), 0.08);
    assert.equal(grade('1.5%'), 0.015);
    assert.equal(grade('1%'), 0.01, 'not a ratio of 1, which is a 100% ramp');
    assert.equal(grade('0.5%'), 0.005);
});

test('a bare number above 1 is a percentage and at most 1 is a ratio', () => {
    assert.equal(grade(8), 0.08);
    assert.equal(grade('12'), 0.12);
    assert.equal(grade(0.08), 0.08);
    assert.equal(grade('0.05'), 0.05);
});

test('a missing or unusable value takes the fallback', () => {
    assert.equal(roadMaximumGrade({}, FALLBACK), FALLBACK);
    assert.equal(roadMaximumGrade(null, FALLBACK), FALLBACK);
    assert.equal(grade(null), FALLBACK);
    assert.equal(grade('steep'), FALLBACK);
    assert.equal(grade('-3%'), FALLBACK);
    assert.equal(grade(0), FALLBACK);
});

test('the tag is read from either spelling and from nested tags', () => {
    assert.equal(roadMaximumGrade({ maxgrade: '10%' }, FALLBACK), 0.1);
    assert.equal(roadMaximumGrade({ tags: { max_grade: '4%' } }, FALLBACK), 0.04);
    assert.equal(roadMaximumGrade({ tags: { maxgrade: '4%' } }, FALLBACK), 0.04);
});
