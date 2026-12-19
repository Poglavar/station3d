import { test } from 'node:test';
import assert from 'node:assert/strict';
import { auditModel, checkFrames } from '../../../tools/lib/explorer-audit.mjs';

const a = [1, 2, 100], b = [1.00002, 2, 100], c = [1.00002, 2, 102];
function part(points, material = {}) {
    return {
        properties: { material: { kind: 'glass', ...material } },
        geometry: { type: 'MultiPolygon', coordinates: [[[...points, points[0]]]] },
    };
}

test('model checks respect winding, deliberate lifts and the surveyed datum', () => {
    const model = { ground_z_m: 100, features: [part([a, b, c]), part([c, b, a])] };
    assert.deepEqual(auditModel(model).findings, ['coincident triangles']);
    model.features[1].properties.material.depth_lift_mm = [[0, 1, 3]];
    assert.deepEqual(auditModel(model).findings, []);
    assert.equal(auditModel(model).panes, 2);
    assert.deepEqual(auditModel(model, 99).findings, ['above ground']);
    assert.throws(() => auditModel({ features: [] }), /ground/);
});

test('missing light paths are flagged without overriding authored glass', () => {
    const model = { ground_z_m: 100, features: [part([a, b, [1, 2.00001, 100]])] };
    assert.deepEqual(auditModel(model).findings, ['unlit glass']);
    model.features.push(part([a, b, c], { emissive: 'ffbf70' }));
    assert.deepEqual(auditModel(model).findings, []);
});

test('a blank frame and a transient disappearance fail while a sustained view change passes', () => {
    const street = [10, 30, 30, 255, 75, 43, 26, 255];
    const sky = [100, 200, 245, 255, 130, 170, 190, 255];
    const blue = [100, 200, 245, 255, 100, 200, 245, 255];
    assert.deepEqual(checkFrames([street, sky, sky]), []);
    assert.deepEqual(checkFrames([street, blue, street]), [{ frame: 1, reason: 'blank' }]);
    assert.deepEqual(checkFrames([street, sky, street]), [{ frame: 1, reason: 'flash' }]);
    assert.throws(() => checkFrames([]), /Too few/);
});
