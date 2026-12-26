// What the baker reads off building geometry for the facades: party walls, slab ends, old town, eaves.
import assert from 'node:assert/strict';
import test from 'node:test';
import { FACADE_FLAGS } from '../core/baked-building-fabric.js';
import { computeBuildingFacadeAttributes } from '../core/baked-city-tile.js';

function mesh() {
    const positions = [], indices = [], features = [];
    const quad = (...corners) => {
        const v = positions.length / 3;
        for (const c of corners) positions.push(...c);
        indices.push(v, v + 1, v + 2, v, v + 2, v + 3);
    };
    return {
        // An upright box; `extra` adds more quads to the same building.
        box(id, x0, z0, x1, z1, height, extra = []) {
            const firstIndex = indices.length;
            quad([x1, 0, z0], [x0, 0, z0], [x0, height, z0], [x1, height, z0]); // north
            quad([x0, 0, z1], [x1, 0, z1], [x1, height, z1], [x0, height, z1]); // south
            quad([x0, 0, z0], [x0, 0, z1], [x0, height, z1], [x0, height, z0]); // west
            quad([x1, 0, z1], [x1, 0, z0], [x1, height, z0], [x1, height, z1]); // east
            quad([x0, height, z0], [x0, height, z1], [x1, height, z1], [x1, height, z0]); // roof
            for (const corners of extra) quad(...corners);
            features.push({ featureId: id, firstIndex, indexCount: indices.length - firstIndex, surveyed: false, measuredRoof: true });
        },
        // Flags of the four walls of the n-th building, north, south, west, east.
        flags(n) {
            const built = computeBuildingFacadeAttributes({ positions: Float32Array.from(positions), indices: Uint32Array.from(indices), features });
            return [0, 1, 2, 3].map(side => built.style[indices[features[n].firstIndex + side * 6] * 4 + 2]);
        },
        height(n) {
            const built = computeBuildingFacadeAttributes({ positions: Float32Array.from(positions), indices: Uint32Array.from(indices), features });
            return built.style[indices[features[n].firstIndex] * 4 + 1] / 2;
        },
    };
}

test('a wall against a neighbour is a party wall, but a garage does not take the windows of a tower', () => {
    const row = mesh();
    row.box('a', 0, 0, 12, 12, 15);
    row.box('b', 12.4, 0, 24, 12, 14);
    assert.deepEqual(row.flags(0).map(f => Boolean(f & FACADE_FLAGS.PARTY)), [false, false, false, true]);
    assert.deepEqual(row.flags(1).map(f => Boolean(f & FACADE_FLAGS.PARTY)), [false, false, true, false]);

    const tower = mesh();
    tower.box('tower', 0, 0, 20, 20, 40);
    tower.box('garage', 20.4, 0, 30, 20, 3);
    assert.ok(tower.flags(0).every(f => !(f & FACADE_FLAGS.PARTY)));
});

test('only the narrow ends of a slab are slab ends', () => {
    const slab = mesh();
    slab.box('slab', 0, 0, 60, 12, 27);
    assert.deepEqual(slab.flags(0).map(f => Boolean(f & FACADE_FLAGS.END)), [false, false, true, true]);
    const point = mesh();
    point.box('point', 0, 0, 16, 16, 40);
    assert.ok(point.flags(0).every(f => !(f & FACADE_FLAGS.END)));
});

test('houses built wall to wall are old town, blocks in the open are not', () => {
    const town = mesh();
    for (let street = 0; street < 6; street += 1) {
        for (let house = 0; house < 12; house += 1) town.box(`t${street}-${house}`, house * 10, street * 20, house * 10 + 9.7, street * 20 + 13, 16);
    }
    assert.ok(town.flags(30).every(f => f & FACADE_FLAGS.OLD_FABRIC));
    const estate = mesh();
    for (let i = 0; i < 9; i += 1) estate.box(`e${i}`, (i % 3) * 70, Math.floor(i / 3) * 55, (i % 3) * 70 + 50, Math.floor(i / 3) * 55 + 12, 27);
    assert.ok(estate.flags(4).every(f => !(f & FACADE_FLAGS.OLD_FABRIC)));
});

test('a sliver of low wall beside a passage does not make a tower half a metre tall', () => {
    const tower = mesh();
    tower.box('tower', 0, 0, 40, 14, 32, [[[10, 0, 14.1], [12, 0, 14.1], [12, 0.5, 14.1], [10, 0.5, 14.1]]]);
    assert.equal(tower.height(0), 32);
});

test('a tower on a low base counts as a tower, a gabled house up to its eaves', () => {
    const podium = mesh();
    podium.box('podium', 0, 0, 20, 20, 30, [[[20, 0, 40], [60, 0, 40], [60, 5, 40], [20, 5, 40]], [[60, 0, 0], [20, 0, 0], [20, 5, 0], [60, 5, 0]]]);
    assert.equal(podium.height(0), 30);
    const house = mesh();
    house.box('house', 0, 0, 12, 9, 6, [[[0, 6, 0], [0, 6, 9], [0, 9, 5], [0, 9, 4]]]);
    assert.equal(house.height(0), 6);
});

test('a building hemmed in by lower neighbours keeps its windows', () => {
    const block = mesh();
    block.box('tall', 20, 20, 40, 40, 30);
    block.box('n', 20, 0, 40, 19.6, 16);
    block.box('s', 20, 40.4, 40, 60, 16);
    block.box('w', 0, 20, 19.6, 40, 16);
    block.box('e', 40.4, 20, 60, 40, 29);
    assert.deepEqual(block.flags(0).map(f => Boolean(f & FACADE_FLAGS.PARTY)), [false, false, false, true]);
});
