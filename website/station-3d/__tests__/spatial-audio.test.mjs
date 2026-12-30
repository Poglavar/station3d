import test from 'node:test';
import assert from 'node:assert/strict';

import {
    computeSpatialSound,
    resetSpatialAudioListener,
    setSpatialAudioListener,
} from '../core/spatial-audio.js';

test('computeSpatialSound attenuates strongly with 3D distance and silences street horns at airplane altitude', () => {
    resetSpatialAudioListener();
    setSpatialAudioListener({ x: 0, y: 1.7, z: 0, rightX: 1, rightZ: 0, exteriorGain: 1.0 });

    const near = computeSpatialSound({ x: 8, y: 1.0, z: 0, refDistM: 6, maxDistM: 90 });
    const far = computeSpatialSound({ x: 52, y: 1.0, z: 0, refDistM: 6, maxDistM: 90 });
    assert.equal(near.audible, true);
    assert.equal(far.audible, true);
    assert.ok(near.gain > far.gain * 5, `near (${near.gain}) should be much louder than far (${far.gain})`);
    assert.ok(near.lowpassHz > far.lowpassHz, 'distant sound loses high frequencies via air absorption');

    // Airplane 220 m directly above the car on the street: must be completely silent!
    setSpatialAudioListener({ x: 0, y: 220, z: 0, rightX: 1, rightZ: 0, exteriorGain: 0.0 });
    const fromAir = computeSpatialSound({ x: 0, y: 1.0, z: 0, refDistM: 6, maxDistM: 90 });
    assert.equal(fromAir.audible, false);
    assert.equal(fromAir.gain, 0);

    // Even with exteriorGain=1 (e.g. open jetpack 110 m high), 3D vertical distance silences a 90 m horn
    setSpatialAudioListener({ x: 0, y: 110, z: 0, rightX: 1, rightZ: 0, exteriorGain: 1.0 });
    const jetpackHigh = computeSpatialSound({ x: 0, y: 1.0, z: 0, refDistM: 6, maxDistM: 90 });
    assert.equal(jetpackHigh.audible, false);
    assert.equal(jetpackHigh.gain, 0);
});

test('computeSpatialSound pans left/right and applies physical Doppler pitch shift', () => {
    resetSpatialAudioListener();
    setSpatialAudioListener({ x: 0, y: 1.7, z: 0, rightX: 1, rightZ: 0, vx: 0, vy: 0, vz: 0 });

    const rightCar = computeSpatialSound({ x: 20, y: 1.0, z: 0, vx: -25, vz: 0, maxDistM: 200 });
    const leftCar = computeSpatialSound({ x: -20, y: 1.0, z: 0, vx: -25, vz: 0, maxDistM: 200 });

    assert.ok(rightCar.pan > 0.8, `expected strong right pan, got ${rightCar.pan}`);
    assert.ok(leftCar.pan < -0.8, `expected strong left pan, got ${leftCar.pan}`);

    // rightCar moves -X toward listener at x=0 (approaching) -> pitch UP (> 1.06)
    // leftCar moves -X away from listener at x=0 (receding) -> pitch DOWN (< 0.94)
    assert.ok(rightCar.dopplerRate > 1.06, `approaching Doppler > 1.06, got ${rightCar.dopplerRate}`);
    assert.ok(leftCar.dopplerRate < 0.94, `receding Doppler < 0.94, got ${leftCar.dopplerRate}`);
});
