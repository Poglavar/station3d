import test from 'node:test';
import assert from 'node:assert/strict';

import {
    createFeatureCollectionJsonParseTask,
} from '../core/cooperative-feature-collection-json.js';

test('one very large authored feature yields within its coordinates and preserves every triangle', () => {
    const triangle = [[[1.25, 2, 3], [4, 5, 6], [7, 8, 9], [1.25, 2, 3]]];
    const value = { features: [{}, { properties: { name: 'roof' },
        geometry: { type: 'MultiPolygon', coordinates: Array(6000).fill(triangle) } }, {}] };
    const text = JSON.stringify(value);
    const task = createFeatureCollectionJsonParseTask(text);
    let steps = 0, out;
    do {
        out = task.step();
        if (out.phase === 'parse-coordinates') steps++;
    } while (!out.done);
    assert.ok(steps >= 3);
    assert.deepEqual(out.result, value);
    for (const invalid of [text.replace(']}}', ',]}}'), text.replace('1.25', '1.')]) {
        assert.throws(() => finish(createFeatureCollectionJsonParseTask(invalid)), SyntaxError);
    }
    const unusual = text.replace('"roof"', '{"geometry":{"type":"MultiPolygon","coordinates":[]}}');
    assert.deepEqual(finish(createFeatureCollectionJsonParseTask(unusual)).result, JSON.parse(unusual));
    const extraFields = text.replace(']}}', ']},"metadata":{"values":[]}}');
    assert.deepEqual(finish(createFeatureCollectionJsonParseTask(extraFields)).result, JSON.parse(extraFields));
    const empty = '{"features":[{"geometry":{"type":"MultiPolygon","coordinates":['
        + ' '.repeat(140000) + ']}}]}';
    assert.deepEqual(finish(createFeatureCollectionJsonParseTask(empty)).result, JSON.parse(empty));
});

function finish(task) {
    let outcome;
    let steps = 0;
    do {
        outcome = task.step();
        steps += 1;
        assert.ok(steps < 10_000, 'decoder did not finish');
    } while (!outcome.done);
    return { ...outcome, steps };
}

test('cooperatively decodes a FeatureCollection without changing its shape', () => {
    const expected = {
        type: 'FeatureCollection',
        bbox: [15.97, 45.80, 15.99, 45.82],
        source: { survey: 'GDI', note: 'braces {[]} and a quote: "' },
        features: [
            {
                type: 'Feature',
                properties: { object_id: 1, label: 'A ] } , [ building' },
                geometry: {
                    type: 'Polygon',
                    coordinates: [[[15.98, 45.81], [15.981, 45.81], [15.98, 45.81]]],
                },
            },
            {
                type: 'Feature',
                properties: { object_id: 2 },
                geometry: null,
            },
        ],
    };
    const task = createFeatureCollectionJsonParseTask(JSON.stringify(expected), {
        scanCharactersPerStep: 19,
        featuresPerStep: 1,
    });
    const outcome = finish(task);

    assert.ok(outcome.steps > 4, 'small scan slices should require multiple resumptions');
    assert.deepEqual(outcome.result, expected);
});

test('header and features share a scan budget, leaving the envelope a separate step', () => {
    const text = '{"features":[{},{},{}]}';
    const task = createFeatureCollectionJsonParseTask(text, { scanCharactersPerStep: 17 });
    const first = task.step();
    assert.equal(first.cursor, 17);
    assert.equal(first.featureCount, 1);
    const second = task.step();
    assert.equal(second.featureCount, 3);
    assert.equal(second.done, false);
    assert.deepEqual(task.step().result, JSON.parse(text));
});

test('nested coordinate arrays, escaped delimiters and splits retain both step limits', () => {
    const expected = {
        features: Array.from({ length: 10 }, (_, i) => ({
            properties: { label: 'č😀\\\"}][{\\\\', i },
            geometry: { coordinates: [[[[i, i + 1], [2, 3]]], [{ more: [null, '{}'] }]] },
        })),
        metadata: { attribution: 'test' },
    };
    const text = JSON.stringify(expected);
    for (const limit of [1, 2, 3, 5, 23, 128, text.length]) {
        const task = createFeatureCollectionJsonParseTask(text, {
            scanCharactersPerStep: limit, featuresPerStep: 2,
        });
        let last = { cursor: 0, featureCount: 0 };
        for (let steps = 0; !last.done; steps++) {
            assert.ok(steps <= text.length + 1);
            const next = task.step();
            assert.ok(next.cursor - last.cursor <= limit);
            assert.ok(next.featureCount - last.featureCount <= 2);
            last = next;
        }
        assert.deepEqual(last.result, expected);
        assert.equal(task.step().result, last.result);
    }
    for (const invalid of ['{"a":[1,2}', '{"a":]}', '{"a":[{},]}', '{"a":"unterminated}']) {
        assert.throws(() => finish(createFeatureCollectionJsonParseTask(
            '{"features":[' + invalid + ']}', { scanCharactersPerStep: 2 },
        )), SyntaxError);
    }
});

test('only selects a top-level features key', () => {
    const expected = {
        type: 'FeatureCollection',
        metadata: { features: ['not', 'the', 'collection'] },
        features: [{ type: 'Feature', properties: { id: 7 }, geometry: null }],
    };
    const outcome = finish(createFeatureCollectionJsonParseTask(JSON.stringify(expected), {
        scanCharactersPerStep: 11,
    }));
    assert.deepEqual(outcome.result, expected);
});

test('rejects invalid feature-array grammar and malformed collection envelopes', () => {
    assert.throws(
        () => finish(createFeatureCollectionJsonParseTask('{"features":[')),
        SyntaxError,
    );
    assert.throws(
        () => finish(createFeatureCollectionJsonParseTask('{"type":"FeatureCollection"}')),
        /no top-level features array/,
    );
    assert.throws(
        () => finish(createFeatureCollectionJsonParseTask('{"features":[null]}')),
        /entries must be objects/,
    );
    assert.throws(
        () => finish(createFeatureCollectionJsonParseTask('{"features":[{},]}')),
        /Trailing comma/,
    );
    assert.throws(
        () => finish(createFeatureCollectionJsonParseTask('{"features":[] garbage}')),
        SyntaxError,
    );
});
