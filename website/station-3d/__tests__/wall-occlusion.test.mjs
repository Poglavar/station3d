import test from 'node:test';
import assert from 'node:assert/strict';
import {
    BoxGeometry, BufferGeometry, DoubleSide, Float32BufferAttribute, InstancedMesh,
    Matrix4, Mesh, MeshStandardMaterial, PerspectiveCamera, Raycaster, Scene, Vector3,
} from 'three';
import { createWallCoverage } from '../core/wall-coverage.js';
import { excavationBounds, passageBounds } from '../core/wall-openings.js';
import { createWallOcclusion, installWallOcclusion, registerOccludingWall } from '../core/wall-occlusion.js';

const wallVertices = [-16, -12, -20, 16, -12, -20, 0, 16, -20];
const item = object => ({ object, geometry: object.geometry, material: object.material });
function example() {
    const camera = new PerspectiveCamera(65, 1.5, 0.5, 2000), scene = new Scene();
    const geo = new BufferGeometry();
    geo.setAttribute('position', new Float32BufferAttribute(wallVertices, 3));
    geo.computeBoundingBox();
    const wall = new Mesh(geo, new MeshStandardMaterial({ side: DoubleSide }));
    const far = new Mesh(new BoxGeometry(5, 4, 5), new MeshStandardMaterial());
    far.position.z = -200;
    far.geometry.computeBoundingBox();
    wall.userData.overtureAggregate = far.userData.overtureAggregate = true;
    wall.castShadow = far.castShadow = true;
    scene.add(far, wall);
    const state = { gaps: [] };
    registerOccludingWall(wall, () => state.gaps);
    const trim = createWallOcclusion();
    const filter = (items = [item(far), item(wall)]) => {
        scene.updateMatrixWorld(true);
        camera.updateMatrixWorld(true);
        return trim(items, scene, camera, 1152, 662);
    };
    return { scene, camera, wall, far, filter, state };
}

test('a far draw can be hidden without changing shadows, picking or neighbouring order', () => {
    const { far, wall, filter } = example();
    const list = [item(wall), item(far), item(wall)];
    assert.equal(filter(list), 1);
    assert.deepEqual(list.map(i => i.object), [wall, wall]);
    assert.equal(far.visible && far.castShadow, true);
    assert.equal(far.geometry.drawRange.count, Infinity);
    const ray = new Raycaster(new Vector3(), new Vector3(0, 0, -1));
    assert.equal(ray.intersectObject(far)[0].object, far);
    assert.equal(filter([item(far)]), 0, 'unloaded or masked wall');
    far.position.z = -110;
    assert.equal(filter(), 0, 'the nearest corner must be behind the entire near band');
});

test('no visibility result survives motion, a tilt, a depth change or a floating-origin rebase', () => {
    const { scene, camera, far, filter } = example();
    for (const reversed of [true, false]) {
        camera._reversedDepth = reversed;
        camera.updateProjectionMatrix();
        assert.equal(filter(), 1);
        camera.position.x = 16;
        assert.equal(filter(), 0);
        camera.position.x = 0;
        camera.rotation.y = Math.PI;
        assert.equal(filter(), 0);
        camera.rotation.y = 0;
        camera.position.z = -19;
        assert.equal(filter(), 0, 'never trust walls touching the near plane');
        camera.position.z = 0;
        camera.position.y = 30;
        camera.lookAt(far.position);
        assert.equal(filter(), 0);
        camera.rotation.set(0, 0, 0);
        scene.position.set(-2400, 0, 2800);
        camera.position.copy(scene.position);
        assert.equal(filter(), 1);
        scene.position.setScalar(0);
        camera.position.setScalar(0);
    }
});

test('a late passage, an excavation or a hidden owner invalidates the usable part of a wall', () => {
    const { state, filter, wall } = example();
    const gate = { centerX: 0, centerY: 0, centerZ: -20, rightX: 1, rightZ: 0,
        alongX: 0.2, alongZ: 1, halfWidth: 3, halfHeight: 4, halfDepth: 3 };
    assert.equal(filter(), 1);
    state.gaps = passageBounds([gate]);
    assert.equal(filter(), 0);
    state.gaps = passageBounds([{ ...gate, centerX: 100 }]);
    assert.equal(filter(), 1);
    state.gaps = passageBounds([{ ...gate, rightX: 0 }]);
    assert.equal(filter(), 0, 'degenerate passage axes are inconclusive');
    state.gaps = [excavationBounds([{ x: -1, z: -21 }, { x: 1, z: -21 }], 1)];
    assert.equal(filter(), 0, 'include the mask filtering footprint');
    state.gaps = [];
    assert.equal(filter(), 1);
    const p = wall.geometry.attributes.position;
    p.array.fill(0);
    p.needsUpdate = true;
    assert.equal(filter(), 0);
    p.array.set(wallVertices);
    p.needsUpdate = true;
    assert.equal(filter(), 1);
    wall.geometry.setDrawRange(0, 0);
    assert.equal(filter(), 0);
});

test('only changed local openings restart the bounded wall scan', () => {
    const { state, filter, wall } = example();
    // The one usable face lies just beyond the first frame's quota.
    const vertices = new Float32Array(4097 * 9);
    vertices.set(wallVertices, 4096 * 9);
    wall.geometry.setAttribute('position', new Float32BufferAttribute(vertices, 3));
    wall.geometry.computeBoundingBox();
    const gate = { centerX: -14, centerY: 0, centerZ: -20, rightX: 1, rightZ: 0,
        alongX: 0, alongZ: 1, halfWidth: 0.5, halfHeight: 1, halfDepth: 1 };
    const right = { ...gate, centerX: 14 };
    state.gaps = passageBounds([gate, right]);
    assert.equal(filter(), 0);
    state.gaps = passageBounds([right, { ...gate, centerX: 500 }, gate]);
    assert.equal(filter(), 1, 'reordered and distant passages retain partial progress');
    state.gaps = passageBounds([right, { ...gate, centerX: 0 }]);
    assert.equal(filter(), 0, 'a real change cannot use stale coverage');
    assert.equal(filter(), 0, 'the new passage stays open on completion');
    state.gaps = passageBounds([right, gate]);
    assert.equal(filter(), 0);
    assert.equal(filter(), 1);
    wall.geometry.attributes.position.needsUpdate = true;
    state.gaps = passageBounds([gate, right]);
    assert.equal(filter(), 0, 'a changed position wins over identical cuts');
});

test('cutouts, displacement, changed shaders, stencils and overrides always fail open', () => {
    for (const prop of [{ alphaTest: 0.1 }, { transparent: true }, { alphaHash: true },
        { side: 0 }, { displacementMap: {} }, { depthWrite: false }, { wireframe: true },
        { depthTest: false }, { stencilWrite: true }, { onBeforeCompile() {} },
        { polygonOffset: true, polygonOffsetFactor: 2 }]) {
        const { wall, filter } = example();
        Object.assign(wall.material, prop);
        assert.equal(filter(), 0, Object.keys(prop)[0]);
    }
    const { scene, wall, far, filter } = example();
    far.material.stencilWrite = true;
    assert.equal(filter(), 0);
    far.material.stencilWrite = false;
    scene.overrideMaterial = wall.material;
    assert.equal(filter(), 0);
    scene.overrideMaterial = null;
    wall.position.x = 4;
    assert.equal(filter(), 0, 'wall geometry must share the absolute frame of the cuts');
});

test('an instance bucket needs explicit eligibility and refreshed bounds after moving', () => {
    const { scene, wall, far, filter } = example();
    const trees = new InstancedMesh(far.geometry, far.material, 2);
    scene.add(trees);
    const visible = () => filter([item(wall), item(trees)]) === 0;
    trees.setMatrixAt(0, new Matrix4().makeTranslation(0, 0, -200));
    trees.setMatrixAt(1, new Matrix4().makeTranslation(2, 0, -180));
    assert.equal(visible(), true);
    trees.userData.staticWallOcclusionTarget = true;
    assert.equal(visible(), false);
    trees.setMatrixAt(0, new Matrix4().makeTranslation(1, 0, -18));
    trees.instanceMatrix.needsUpdate = true;
    assert.equal(visible(), true);
});

test('even a narrow gap between projected faces admits a distant object', () => {
    const camera = new PerspectiveCamera(65, 1.5, 0.5, 2000);
    const mask = createWallCoverage(), m = camera.projectionMatrix.elements;
    const far = new Vector3(-3, -3, -205), end = new Vector3(3, 3, -195);
    for (const gap of [0.001, -1]) {
        mask.reset(1000, 600, 0.5);
        mask.projectTriangle(m, [-16, -12, -20, -gap, -12, -20, -gap, 16, -20], 0);
        mask.projectTriangle(m, [16, -12, -20, gap, -12, -20, gap, 16, -20], 0);
        assert.equal(mask.coversBox(m, far, end), gap < 0);
    }
});

test('only an exact shared diagonal can hide an object spanning both triangles', () => {
    const camera = new PerspectiveCamera(65, 1.5, 0.5, 2000);
    const m = camera.projectionMatrix.elements, mask = createWallCoverage();
    const a = [-10, -9, -18], b = [10, -9, -20], c = [10, 9, -20], d = [-10, 9, -18];
    const probe = (pair, end) => {
        mask.reset(1000, 620, 0.5);
        const paired = mask.projectTriangle(m, pair.flat(), 0, end);
        const hidden = mask.coversBox(m, new Vector3(-2, -2, -210), new Vector3(2, 2, -190));
        return [!!paired, hidden];
    };
    for (const first of [[a, b, c], [c, a, b], [b, c, a], [c, b, a]]) {
        for (const second of [[c, a, d], [a, d, c], [d, c, a], [a, c, d]]) {
            assert.deepEqual(probe([...first, ...second]), [true, true]);
        }
    }
    assert.deepEqual(probe([a, b, c, a, c, d], 9), [false, false], 'outside this frame’s budget');
    for (const second of [
        [[-10.00001, -9, -18], c, d], // almost coincident
        [[-20, -18, -36], c, d], // same projection, different depth
        [a, c, b], [a, c, c], [a, c, [5, -5, -20]], // same side or degenerate
        [a, c, [-16, -12, -20]], // outside the endpoint of the diagonal
        [a, c, [-10, 9, -101]], [a, c, [-10, 9, -0.5]],
    ]) assert.deepEqual(probe([a, b, c, ...second]), [false, false], JSON.stringify(second));
});

test('the colour pass pairs a wall but never covers a cut across its diagonal', () => {
    const { state, filter, wall } = example();
    const a = [-12, -10, -20], b = [12, -10, -20], c = [12, 10, -20], d = [-12, 10, -20];
    wall.geometry.setAttribute('position', new Float32BufferAttribute([a, b, c, a, c, d].flat(), 3));
    wall.geometry.computeBoundingBox();
    assert.equal(filter(), 1);
    state.gaps = [{ minX: -0.01, maxX: 0.01, minY: -1, maxY: 1, minZ: -21, maxZ: -19 }];
    assert.equal(filter(), 0);
});

test('paired projections cover only the union of the two faces, even for folded walls', () => {
    const camera = new PerspectiveCamera(66, 1.65, 0.5, 2000);
    const m = camera.projectionMatrix.elements, mask = createWallCoverage();
    let seed = 193, covered = 0;
    const random = () => (seed = Math.imul(1664525, seed) + 1013904223 >>> 0) / 2 ** 32;
    function inside(a, b, c, p) {
        const side = (u, v) => (v.x - u.x) * (p.y - u.y) - (v.y - u.y) * (p.x - u.x);
        const sides = [side(a, b), side(b, c), side(c, a)];
        return Math.min(...sides) >= 0 || Math.max(...sides) <= 0;
    }
    for (let i = 0; i < 1000; i++) {
        const points = Array.from({ length: 4 }, () =>
            new Vector3((random() - 0.5) * 70, (random() - 0.5) * 60, -8 - random() * 50));
        const [a, b, c, d] = points;
        const pair = [a, b, c, d, a, c].flatMap(p => p.toArray());
        mask.reset(960, 600, 0.5);
        if (!mask.projectTriangle(m, pair, 0)) continue;
        const lo = new Vector3((random() - 0.5) * 112, (random() - 0.5) * 88, -210);
        const hi = lo.clone().addScalar(3 + 15 * random());
        if (!mask.coversBox(m, lo, hi)) continue;
        covered++;
        for (const p of points) p.project(camera);
        for (const x of [lo.x, hi.x]) for (const y of [lo.y, hi.y]) for (const z of [lo.z, hi.z]) {
            const p = new Vector3(x, y, z).project(camera);
            assert.ok(inside(a, b, c, p) || inside(d, a, c, p));
        }
    }
    assert.ok(covered > 20);
});

test('a perspective proof covers every projected box corner inside the actual triangle', () => {
    let seed = 41;
    const random = () => (seed = Math.imul(1664525, seed) + 1013904223 >>> 0) / 2 ** 32;
    const camera = new PerspectiveCamera(66, 1.65, 0.5, 2000);
    const mask = createWallCoverage(), m = camera.projectionMatrix.elements;
    const cross = (a, b, p) => (b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x);
    let hidden = 0;
    for (let n = 0; n < 800; n++) {
        const points = Array.from({ length: 3 }, () =>
            new Vector3((random() - 0.5) * 70, (random() - 0.5) * 60, -8 - random() * 50));
        const start = new Vector3((random() - 0.5) * 150, (random() - 0.5) * 99, -230);
        const end = start.clone().addScalar(3 + 15 * random());
        mask.reset(960, 600, 0.5);
        mask.projectTriangle(m, points.flatMap(p => p.toArray()), 0);
        if (!mask.coversBox(m, start, end)) continue;
        hidden++;
        const [a, b, c] = points.map(p => p.project(camera));
        for (const x of [start.x, end.x]) for (const y of [start.y, end.y]) for (const z of [start.z, end.z]) {
            const p = new Vector3(x, y, z).project(camera);
            const signs = [cross(a, b, p), cross(b, c, p), cross(c, a, p)];
            assert.ok(signs.every(t => t > 0) || signs.every(t => t < 0));
        }
    }
    assert.ok(hidden > 20);
});

test('the adapter filters only the current main list, even at nested render depths', () => {
    const { scene, camera, wall, far } = example();
    scene.updateMatrixWorld();
    let active, offscreen = null, calls = 0;
    const get = () => (active = { opaque: [item(far), item(wall)] });
    const render = () => { calls++; return active.opaque.length; };
    const renderer = { renderLists: { get }, shadowMap: { render },
        domElement: { width: 1152, height: 662 }, getRenderTarget: () => offscreen };
    const dispose = installWallOcclusion(renderer, scene, camera);
    const draw = (s, c) => {
        renderer.renderLists.get(s, 2);
        return renderer.shadowMap.render([], s, c);
    };
    assert.equal(draw(scene, camera), 1);
    assert.equal(draw(scene, camera.clone()), 2);
    assert.equal(draw(new Scene(), camera), 2);
    offscreen = {};
    assert.equal(draw(scene, camera), 2);
    offscreen = null;
    assert.equal(draw(scene, camera), 1);
    assert.equal(calls, 5);
    dispose();
    assert.equal(renderer.renderLists.get, get);
    assert.equal(renderer.shadowMap.render, render);
    assert.equal(draw(scene, camera), 2);
});
