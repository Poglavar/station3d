import test from 'node:test';
import assert from 'node:assert/strict';
import {
    MAX_TILE_FETCHES, MAX_TILE_FETCHES_WHILE_BAKING, fractionalTile, modelFetchLimit, orderBakedTiles, tileFetchLimit,
} from '../core/baked-tile-order.js';
import { lonLatToTile } from '../core/baked-city-tile.js';

const names = (tiles, count) => tiles.slice(0, count).map(t => `${t.x},${t.y}`);

test('driving west, both tiles ahead come before anything beside or behind', () => {
    const order = orderBakedTiles({ x: 10.5, y: 20.5 }, { x: -3, y: 0 }, 2);
    assert.deepEqual(names(order, 3), ['10,20', '9,20', '8,20']);
    const place = (x, y) => order.findIndex(t => t.x === x && t.y === y);
    assert.ok(place(11, 20) > place(9, 19), 'the tile behind waits for the ones diagonally ahead');
    assert.equal(order.length, 25, 'the whole square is still asked for');
});

test('a turn changes the order at once', () => {
    assert.deepEqual(names(orderBakedTiles({ x: 10.5, y: 20.5 }, { x: 0, y: 1 }, 2), 3), ['10,20', '10,21', '10,22']);
});

test('close to a side edge the neighbour there is not forgotten', () => {
    const order = orderBakedTiles({ x: 10.5, y: 20.02 }, { x: -1, y: 0 }, 2);
    assert.ok(names(order, 3).includes('10,19'));
});

test('without a direction the nearest come first', () => {
    const order = orderBakedTiles({ x: 10.9, y: 20.5 }, null, 2);
    assert.deepEqual(names(order, 2), ['10,20', '11,20']);
});

test('while the server bakes, few requests are out so the order can still change', () => {
    assert.equal(tileFetchLimit(0), MAX_TILE_FETCHES);
    assert.equal(tileFetchLimit(120), MAX_TILE_FETCHES);
    assert.equal(tileFetchLimit(6000), MAX_TILE_FETCHES_WHILE_BAKING);
    assert.equal(modelFetchLimit(6000, true, 6), 2, 'buildings give way to the ground');
    assert.equal(modelFetchLimit(6000, false, 6), 6);
    assert.equal(modelFetchLimit(120, true, 6), 6);
});

test('the fractional position lies in the tile the rest of the engine names', () => {
    const at = fractionalTile(15.956, 45.779, 16);
    const tile = lonLatToTile(15.956, 45.779, 16);
    assert.deepEqual([Math.floor(at.x), Math.floor(at.y)], [tile.x, tile.y]);
});
