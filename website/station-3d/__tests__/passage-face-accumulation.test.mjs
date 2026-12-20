import test from 'node:test';
import assert from 'node:assert/strict';
import { makeFaceAccumulator, recoverFaces, extractOuterFootprintRing } from '../world/building-facade.js';

test('ordinary passage planes use exact numeric buckets, including reverse and signed zero normals', () => {
    const acc = makeFaceAccumulator();
    for (const z of [-0.051, -0.049, 0, 0.049, 0.051]) {
        acc.push([0, 0, z], [1, 0, z], [0, 1, z]);
        acc.push([0, 0, z], [0, 1, z], [1, 0, z]);
    }
    const planes = acc.faces();
    assert.deepEqual([...planes.values()].map(f => f.tris.length), [1, 1, 3, 3, 1, 1]);
    assert.ok([...planes.keys()].every(Number.isSafeInteger));
    assert.deepEqual(recoverFaces(planes).map(f => f.normal[2]), [1, -1, 1, -1, 1, -1]);
});

test('plane buckets preserve first-seen wall order and separate large survey offsets', () => {
    const acc = makeFaceAccumulator();
    const points = [[-2, -3], [2, -3], [2, 3], [-2, 3]];
    points.forEach(([x, z], i) => {
        const [u, v] = points[(i + 1) % points.length];
        acc.push([x, 0, z], [x, 8, z], [u, 8, v]);
        acc.push([x, 0, z], [u, 8, v], [u, 0, v]);
    });
    const faces = recoverFaces(acc.faces());
    assert.deepEqual(faces.map(f => f.width), [4, 6, 4, 6]);
    // The first wall normal is -Z, so its horizontal tangent starts at +X.
    assert.deepEqual(extractOuterFootprintRing(faces).verts, [
        { x: 2, z: -3 }, { x: -2, z: -3 }, { x: -2, z: 3 }, { x: 2, z: 3 },
    ]);
    for (const z of [1e12, 1e12 + 0.1, -1e12]) {
        acc.push([0, 0, z], [1, 0, z], [0, 1, z]);
    }
    assert.equal(acc.faces().size, 7);
});

test('oblique walls keep their original plane groups through rounding boundaries', () => {
    const acc = makeFaceAccumulator(), expected = new Map();
    for (let i = 0; i < 2048; i++) {
        const a = i * Math.PI / 512;
        const x = Math.cos(a), z = Math.sin(a);
        const slope = (i % 7 - 3) * 0.02;
        const start = [0, 0, i < 1024 ? -1.82 : 1.82];
        const triangle = [start, [x, 0, z + start[2]], [0, 1, start[2] + slope]];
        acc.push(...triangle);
        const cross = [-(triangle[1][2] - start[2]), -x * (triangle[2][2] - start[2]), x];
        const length = Math.sqrt(cross.reduce((sum, n) => sum + n * n, 0));
        const normal = cross.map(n => n / length);
        const plane = normal.map(n => Math.round(n / 0.05));
        plane.push(Math.round(normal[2] * start[2] / 0.1));
        const key = plane.join('/');
        if (!expected.has(key)) expected.set(key, []);
        expected.get(key).push(start);
    }
    assert.deepEqual([...acc.faces().values()].map(f => f.tris.map(t => t[0])), [...expected.values()]);
});

test('footprint extents survive scratch corner reuse and a late ground-level triangle', () => {
    const all = makeFaceAccumulator(), footprint = makeFaceAccumulator({ footprintOnly: true });
    const scratch = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
    const push = (...tri) => {
        all.push(...tri);
        for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) scratch[i][j] = tri[i][j];
        footprint.push(...scratch);
    };
    // A setback, a pair on a sloped plane, reversed winding, plus a roof.
    push([0, 0.5, 0], [1, 0.5, 0], [0, 1, 0]);
    push([3, 5, 3.5], [6, 5, 3.5], [3, 10, 4]);
    push([-2, 0, 0], [-2, 3, 0], [2, 0, 0]);
    push([-4, 0, 3], [3, 0, 3], [3, 5, 3.5]);
    push([3, 0, 3], [5, 0, 3], [3, 0, 5]);
    const expected = recoverFaces(all.faces()).filter(f => f.vMin < 0.5);
    assert.equal(expected.length, 2);
    assert.equal(expected[0].width, 10);
    assert.deepEqual(recoverFaces(footprint.faces()), expected);
    assert.ok([...footprint.faces().values()].every(f => !f.tris));
});
