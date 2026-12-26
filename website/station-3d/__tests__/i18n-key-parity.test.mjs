// Keeps the English and Croatian translation tables in step: every key exists
// in both, and each key interpolates the same {placeholder} names in both.
import assert from 'node:assert/strict';
import test from 'node:test';

import { translationTables } from '../core/i18n.js';

const LANGUAGES = ['en', 'hr'];

function placeholders(text) {
    return [...new Set([...String(text).matchAll(/\{(\w+)\}/g)].map(match => match[1]))].sort();
}

// Returns one line per mismatch; an empty list means the tables agree.
function translationTableMismatches(tables) {
    const problems = [];
    for (const lang of LANGUAGES) {
        const other = LANGUAGES.find(code => code !== lang);
        for (const key of Object.keys(tables[lang])) {
            if (!Object.hasOwn(tables[other], key)) problems.push(`${key}: in ${lang}, missing from ${other}`);
        }
    }
    for (const key of Object.keys(tables.en)) {
        if (!Object.hasOwn(tables.hr, key)) continue;
        const en = placeholders(tables.en[key]);
        const hr = placeholders(tables.hr[key]);
        if (en.join(',') !== hr.join(',')) {
            problems.push(`${key}: en uses {${en.join('},{')}} but hr uses {${hr.join('},{')}}`);
        }
    }
    return problems;
}

test('both languages define exactly the same keys with the same placeholders', () => {
    assert.deepEqual(Object.keys(translationTables).sort(), LANGUAGES);
    assert.deepEqual(translationTableMismatches(translationTables), []);
});

test('the parity check reports a missing key and a renamed placeholder', () => {
    const broken = {
        en: { 'a.one': 'One', 'a.two': 'Line {n}', 'a.three': 'Only English' },
        hr: { 'a.one': 'Jedan', 'a.two': 'Linija {broj}', 'a.four': 'Samo hrvatski' },
    };
    assert.deepEqual(translationTableMismatches(broken).sort(), [
        'a.four: in hr, missing from en',
        'a.three: in en, missing from hr',
        'a.two: en uses {n} but hr uses {broj}',
    ]);
});
