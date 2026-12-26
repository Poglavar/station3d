// A ground-relative rail is seated on the terrain under it; terrain that has not loaded is bridged, never read as the datum.
import test from 'node:test';
import assert from 'node:assert/strict';

import { RailFormationModel } from '../core/rail-formation.js';

const anchorLat = 45.8;
const anchorLon = 16.0;
const OFFSET_M = 2;

// A straight rail about 390 m long running east from the anchor, authored 2 m above its ground.
function railOver(baseSceneYAtLocal) {
    const coordinates = [];
    for (let index = 0; index <= 10; index += 1) {
        coordinates.push([anchorLon + index * 0.0005, anchorLat, OFFSET_M]);
    }
    return new RailFormationModel({
        anchorLat,
        anchorLon,
        features: [{
            type: 'Feature',
            properties: {
                kind: 'rail',
                railMode: 'train',
                elevationMode: 'ground-relative',
                proposalId: 'p1',
                source: 'cb-proposal',
            },
            geometry: { type: 'LineString', coordinates },
        }],
        baseSceneYAtLocal,
        absoluteSceneYAtHeight: heightM => heightM,
    });
}

const railYAt = (model, x) => model.formationAtLocal(x, 0)?.railY ?? null;

test('the rail holds its last known ground where terrain has not loaded', () => {
    const model = railOver(x => (x < 200 ? 150 : null));
    assert.equal(railYAt(model, 50), 150 + OFFSET_M);
    assert.equal(railYAt(model, 250), 150 + OFFSET_M,
        'unknown terrain is not 0 m: the rail must not fall to its offset above the datum');
    assert.equal(railYAt(model, 350), 150 + OFFSET_M);
});

test('a gap in the terrain is bridged between the ground on either side', () => {
    const model = railOver(x => (x < 150 ? 100 : x > 250 ? 110 : null));
    assert.equal(railYAt(model, 50), 100 + OFFSET_M);
    assert.equal(railYAt(model, 300), 110 + OFFSET_M);
    const inGap = railYAt(model, 200);
    assert.ok(inGap > 100 + OFFSET_M && inGap < 110 + OFFSET_M,
        `inside the gap the rail lies between its neighbours, got ${inGap}`);
});

test('a rail with no known ground anywhere is not built', () => {
    const model = railOver(() => null);
    assert.equal(railYAt(model, 50), null);
    assert.equal(railYAt(model, 300), null);
});
