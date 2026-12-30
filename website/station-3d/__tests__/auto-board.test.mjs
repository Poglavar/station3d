import test from 'node:test';
import assert from 'node:assert/strict';

import { AUTO_BOARD_LIMIT_MS, createAutoBoard } from '../core/auto-board.js';

test('a long load does not use up the time for finding a tram', () => {
    const search = createAutoBoard(0);
    assert.equal(search.keepsLooking(90000, true), true, 'still loading after 90 s');
    assert.equal(search.keepsLooking(90016, false), true, 'the city has just appeared');
    assert.equal(search.keepsLooking(90000 + AUTO_BOARD_LIMIT_MS - 1, false), true);
    assert.equal(search.keepsLooking(90000 + AUTO_BOARD_LIMIT_MS, false), false, 'no tram came');
});
