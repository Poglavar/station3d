import test from 'node:test';
import assert from 'node:assert/strict';

import {
    BREAKABLE_SPECS,
    checkVehicleBreakableHits,
    createDebrisPiecesForBreak,
    stepBreakableDebris,
} from '../core/breakable-props.js';

test('checkVehicleBreakableHits detects street-level props along vehicle footprint and ignores other vertical decks', () => {
    const candidates = [
        { id: 'lamp-1', kind: 'lamp', x: 0, y: 120, z: 2.0, broken: false },
        { id: 'sign-1', kind: 'road-sign', x: 0.6, y: 120, z: 1.2, broken: false },
        { id: 'underpass-lamp', kind: 'lamp', x: 0, y: 112, z: 1.5, broken: false },
        { id: 'far-tree', kind: 'tree', x: 14, y: 120, z: 2.0, broken: false },
    ];
    const vehicle = {
        x: 0,
        y: 120,
        z: 0,
        fwdX: 0,
        fwdZ: 1,
        halfWidthM: 0.95,
        halfLengthM: 2.35,
        speedMps: 12,
    };

    const res = checkVehicleBreakableHits(vehicle, candidates);
    assert.deepEqual(res.hits.map(h => h.prop.id), ['lamp-1', 'sign-1']);
    assert.ok(res.speedRetention > 0.75 && res.speedRetention < 0.95, 'slows slightly without stopping the car');

    // Too slow to snap a tree
    const slowRes = checkVehicleBreakableHits(
        { ...vehicle, speedMps: 1.5 },
        [{ id: 'tree-1', kind: 'tree', x: 0, y: 120, z: 2.0, broken: false }],
    );
    assert.equal(slowRes.hits.length, 0);
});

test('every breakable object kind produces distinct plausible debris that tumbles and settles on the ground', () => {
    const kinds = Object.keys(BREAKABLE_SPECS);
    assert.deepEqual(kinds, ['lamp', 'tree', 'traffic-light', 'road-sign', 'trash-bin', 'bench', 'shelter']);

    for (const kind of kinds) {
        const prop = { id: `p-${kind}`, kind, x: 10, y: 100, z: 20, yaw: 0.4, height: 7.5, radius: 2.4 };
        const pieces = createDebrisPiecesForBreak(
            prop,
            { impDirX: 1, impDirZ: 0, impactSpeedMps: 14 },
            () => 0.5,
        );
        assert.ok(pieces.length >= 2, `${kind} should spawn multi-piece debris`);
        const dynamicCount = pieces.filter(p => !p.staticStump).length;
        assert.ok(dynamicCount >= 2, `${kind} should have dynamic tumbling debris`);

        let bounces = 0;
        for (let step = 0; step < 360; step += 1) {
            stepBreakableDebris(pieces, 0.02, () => 100, () => { bounces += 1; });
        }
        assert.ok(pieces.every(p => p.resting === true), `${kind} debris should come to rest on the ground`);
        for (const piece of pieces) {
            assert.ok(piece.y >= 99.9 && piece.y <= 104.0, `${kind} piece rested cleanly on ground (y=${piece.y})`);
        }
        if (kind === 'lamp' || kind === 'road-sign' || kind === 'trash-bin') {
            assert.ok(bounces >= 1, `${kind} should trigger secondary ground-bounce sound`);
        }
    }
});
