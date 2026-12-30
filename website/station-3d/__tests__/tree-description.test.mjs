import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { packTrees, readTree, TREE_STRIDE } from '../core/tree-description.js';

const at = [15.9642, 45.8046];

test('a described tree keeps its stated height, whatever its kind', () => {
    for (const kind of ['broadleaf', 'conifer', 'columnar', 'ornamental', 'a kind not known yet']) {
        assert.equal(readTree({ coordinate: at, kind, heightM: 7.4 }).heightM, 7.4);
    }
});

test('kinds differ in shape: conifers get needles, a columnar tree is narrower, an ornamental one wider', () => {
    const [leafy, conifer, columnar, ornamental, unknown] = ['broadleaf', 'conifer', 'columnar', 'ornamental', 'oak']
        .map(kind => readTree({ coordinate: at, kind, heightM: 10 }));
    assert.deepEqual([leafy, conifer, columnar, ornamental].map(tree => tree.conifer), [false, true, true, false]);
    assert.ok(columnar.crownRadiusM < conifer.crownRadiusM && leafy.crownRadiusM < ornamental.crownRadiusM);
    assert.deepEqual(unknown, leafy);
});

test('a bare position reads as a leafy tree of a size its position decides', () => {
    const bare = readTree(at);
    assert.deepEqual(bare, readTree({ lng: at[0], lat: at[1] }));
    assert.ok(bare.heightM >= 6.5 && bare.heightM <= 11);
    assert.equal(readTree({ kind: 'conifer' }), null);
    assert.equal(readTree(null), null);
});

test('packed trees carry place, height, crown and a tone that says leafy or conifer', () => {
    const trees = [readTree({ coordinate: at, kind: 'broadleaf', heightM: 8 }), readTree({ coordinate: at, kind: 'conifer', heightM: 12 })];
    const packed = packTrees(trees, () => ({ x: 3, y: 1.5, z: -4 }));
    assert.equal(packed.length, 2 * TREE_STRIDE);
    assert.deepEqual([...packed.slice(0, 4)], [3, 1.5, -4, 8]);
    assert.ok(packed[5] < 4 && packed[TREE_STRIDE + 5] >= 4);
});

test('a plan\'s park is planted from the design it carries, in either generation of the record', () => {
    const source = readFileSync(new URL('../world/proposals.js', import.meta.url), 'utf8');
    const start = source.indexOf('function decorationsForKind('), end = source.indexOf('function ingestParks(');
    const decorationsForKind = new Function(`${source.slice(start, end)}; return decorationsForKind;`)();
    const design = { trees: [{ coordinate: at, kind: 'conifer', heightM: 14.6 }] };
    for (const key of ['decorationDesign', 'decorations']) {
        const read = decorationsForKind({ structureProposal: { kind: 'park', [key]: design } }, 'parkGraphics', 'park');
        assert.deepEqual(read, { value: design, authored: true });
    }
    assert.equal(decorationsForKind({ structureProposal: { kind: 'park' } }, 'parkGraphics', 'park').authored, false);
});
