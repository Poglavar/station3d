import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import * as THREE from 'three';
import { createCooperativeBuildTask } from '../core/cooperative-build-task.js';
import { statedBuildingSteps } from '../core/stated-building.js';
import { indexBuildingTile, readBuildingBatch } from '../../../tools/lib/indexed-building-provider.mjs';
import { buildingTileSourceForLocation } from '../core/locations.js';
import { createSharedTileSession } from '../core/shared-tile-session.js';
import {
    packBuildingPart, restoreBuildingPart, pruneBuildingParts, createBuildingPartStore,
} from '../core/building-part-store.js';
import { createBuildingMeshLoader } from '../core/building-mesh-stream.js';
import {
    decodeMeshBatch, indexedMesh, meshBatches, meshPositions,
} from '../core/indexed-building-mesh.js';
import { localizeGdiFace } from '../core/gdi-face-localization.js';
import { DEG_TO_RAD, EARTH_RADIUS_M } from '../core/math.js';
import { featureLocalBounds } from '../core/view-priority.js';
import { buildLandmarkWalkIndex } from '../core/landmark-walk-surfaces.js';
import { boxProjectedUvs } from '../core/brick-texture.js';

const anchorLat = 30, anchorLon = -1;
const profile = { buildings: 'mesh', buildingMeshFormat: 'indexed-v1' };
const { key } = buildingTileSourceForLocation(profile);
function model(height = 18) {
    const a = [-1, 30, 2], b = [-1, 30.0000005, height], c = [-1.000012, 30, 8];
    const d = [-1.000012, 30.0000005, height];
    return {
        type: 'Feature',
        properties: { object_id: 14, z_min: 2, material: { kind: 'brick' } },
        geometry: { type: 'MultiPolygon', coordinates: [[[a, b, c, a]], [[c, b, d, c]]] },
    };
}
async function bake(...features) {
    const packets = new Map();
    const tile = await indexBuildingTile({ type: 'FeatureCollection', features }, (id, p) => packets.set(id, p));
    return { packets, tile, refs: tile.features.map(f => f.geometry) };
}
const decoder = {
    decode: (buffer, refs) => decodeMeshBatch(buffer, refs, anchorLat, anchorLon),
    stop() {},
};
function source(packets, options = {}) {
    const calls = [];
    async function fetchParts(url, { signal }) {
        const ids = url.split('?ids=')[1].split(',');
        calls.push({ ids, signal, abortedAtDispatch: signal.aborted });
        return new Response(await readBuildingBatch(ids, id => packets.get(id)));
    }
    const load = createBuildingMeshLoader({ key, anchorLat, anchorLon, decoder, fetchParts, ...options });
    const request = (tile, signal = new AbortController().signal) => load({ signal, loadLive: async () => tile });
    return { calls, request, load };
}

test('stored projections survive worker transfer and only apply at their exact survey origin', async () => {
    const { packets, tile, refs: [ref] } = await bake(model());
    const live = indexedMesh((await source(packets).request(tile)).features[0].geometry);
    const saving = packBuildingPart(live, ref);
    const sent = structuredClone(live, { transfer: [live.vertices.buffer, live.local.buffer] });
    const row = await saving;
    const restored = await restoreBuildingPart(row, ref, anchorLat, anchorLon);
    assert.deepEqual(restored, sent);
    assert.equal(restored.local.buffer, row.projection.buffer);
    const shifted = await restoreBuildingPart(row, ref, anchorLat + 1, anchorLon + 1);
    assert.notEqual(shifted.local.buffer, row.projection.buffer);
    assert.deepEqual(shifted, (await decodeMeshBatch(row.packet, [ref], anchorLat + 1, anchorLon + 1))[0]);
    assert.deepEqual(shifted.indices, sent.indices);
});

test('obsolete or damaged records miss locally and damaged derived coordinates are rebuilt', async () => {
    const { packets, tile, refs: [ref, other] } = await bake(model(), model(40));
    const live = indexedMesh((await source(packets).request(tile)).features[0].geometry);
    const row = await packBuildingPart(live, ref);
    const restore = (value, r = ref) => restoreBuildingPart(value, r, anchorLat, anchorLon);
    assert.equal(await restore({ ...row, version: 0 }), null);
    assert.equal(await restore(row, other), null);
    assert.equal(await restore(row, { ...ref, bytes: ref.bytes + 1 }), null);
    row.projection[10] += 1000;
    assert.deepEqual(await restore(row), live);
    new Uint8Array(row.packet)[16] ^= 1;
    assert.equal(await restore(row), null);
});

test('a later session requests only missing packet IDs and still uses current feature metadata', async () => {
    const { packets, tile, refs } = await bake(model(), model(40), model(60));
    const first = await source(packets).request(tile);
    const records = new Map();
    for (const i of [0, 2]) {
        const part = indexedMesh(first.features[i].geometry);
        records.set(refs[i].id, await packBuildingPart(part, refs[i]));
    }
    const lookup = list => Promise.all(list.map(ref =>
        restoreBuildingPart(records.get(ref.id), ref, anchorLat, anchorLon)));
    const options = { decoder: { ...decoder, lookup } };
    const next = source(packets, options);
    tile.features[0].properties = { ...tile.features[0].properties, object_id: 17 };
    const actual = await next.request(tile);
    assert.deepEqual(next.calls.map(c => c.ids), [[refs[1].id]]);
    assert.equal(actual.features[0].properties.object_id, 17);
    assert.deepEqual(actual.features.map(f => indexedMesh(f.geometry)),
        first.features.map(f => indexedMesh(f.geometry)));
    records.set(refs[1].id, await packBuildingPart(indexedMesh(actual.features[1].geometry), refs[1]));
    const allHits = source(packets, options);
    assert.deepEqual(await allHits.request(tile), actual);
    assert.equal(allHits.calls.length, 0);
});

test('denied storage never downgrades indexed transfer or delays later batches', async () => {
    const { packets, tile, refs } = await bake(model(), model(40));
    const unavailable = createBuildingPartStore();
    assert.deepEqual(await unavailable.lookup(refs, anchorLat, anchorLon), []);
    let attempts = 0;
    const { calls, request } = source(packets, { decoder: { ...decoder, lookup: async () => {
        attempts++;
        throw new DOMException('Denied', 'SecurityError');
    } } });
    for (const feature of tile.features) {
        const data = await request({ ...tile, features: [feature] });
        assert.ok(indexedMesh(data.features[0].geometry));
    }
    assert.equal(calls.length, 2);
    assert.equal(attempts, 1);
});

test('a stalled optional lookup yields to the network once and cannot disable indexed transfers', async t => {
    const { packets, tile } = await bake(model(), model(40));
    const deadline = new AbortController();
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    t.mock.method(AbortSignal, 'timeout', ms => ms === 180 ? deadline.signal : timeout(ms));
    let attempts = 0;
    const { request, calls } = source(packets, { decoder: { ...decoder,
        lookup: (_, signal) => new Promise((resolve, reject) => {
            attempts++;
            signal.addEventListener('abort', () => reject(signal.reason), { once: true });
            deadline.abort(new DOMException('Stalled', 'TimeoutError'));
        }),
    } });
    for (const feature of tile.features) {
        const data = await request({ ...tile, features: [feature] });
        assert.ok(indexedMesh(data.features[0].geometry));
    }
    assert.equal(attempts, 1);
    assert.equal(calls.length, 2);
    // The final waiter releases its batch controller after a successful read.
    assert.ok(calls.every(call => !call.abortedAtDispatch));
});

test('evicting the final waiter cancels its pending disk read without starting a network request', async () => {
    const { packets, tile } = await bake(model());
    const controller = new AbortController();
    const started = Promise.withResolvers();
    const { request, calls } = source(packets, { decoder: { ...decoder,
        lookup: (_, signal) => new Promise((resolve, reject) => {
            started.resolve(signal);
            signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        }),
    } });
    const data = request(tile, controller.signal);
    const signal = await started.promise;
    controller.abort();
    await assert.rejects(data, { name: 'AbortError' });
    assert.ok(signal.aborted);
    assert.equal(calls.length, 0);
});

test('persistent eviction uses recency, byte and count ceilings and accounts for replacements once', () => {
    const a = { id: 'a', used: 2, bytes: 5 };
    const b = { id: 'b', used: 1, bytes: 7 };
    const c = { id: 'c', used: 3, bytes: 8 };
    assert.deepEqual(pruneBuildingParts([a, b], [c], 13, 3), ['b']);
    assert.deepEqual(pruneBuildingParts([a, b], [c], 20, 1), ['b', 'a']);
    assert.deepEqual(pruneBuildingParts([a, b], [{ ...b, bytes: 3 }], 8, 2), []);
    assert.deepEqual(pruneBuildingParts([a, b], [c], 7, 3), ['b', 'a', 'c']);
});

test('only streamed mesh opts in, with a distinct key and exactly one loader per source', () => {
    assert.equal(key, 'buildings:buildings-mesh&fill=overture&format=indexed-v1');
    assert.equal(buildingTileSourceForLocation({ buildings: 'mesh' }).querySuffix, '&fill=overture');
    assert.equal(buildingTileSourceForLocation({ ...profile, buildings: 'gdi' }).querySuffix, '&fill=overture');
    assert.equal(buildingTileSourceForLocation({ ...profile, buildingEndpoint: 'custom' }).querySuffix, '');
    assert.equal(createBuildingMeshLoader({ key: 'other' }), null);
    let created = 0, closed = 0;
    const fetchController = new AbortController();
    const session = createSharedTileSession({ anchorLat, anchorLon, fetchController, requestTimeoutMs: 200 });
    const options = { key, label: 'buildings', url: () => '', createPayloadLoader(opts) {
        assert.deepEqual(opts, { key, anchorLat, anchorLon, sourceSignal: fetchController.signal, requestTimeoutMs: 200 });
        created++;
        return Object.assign(() => {}, { dispose: () => closed++ });
    } };
    assert.equal(session.getSource(options), session.getSource(options));
    session.abort();
    assert.deepEqual([created, closed], [1, 1]);
});

test('one indexed packet preserves selection metadata, bounds, absolute heights, triangle and walk order', async () => {
    const feature = model(), twin = model();
    twin.properties = { object_id: 15, material: { kind: 'metal' }, z_min: 7 };
    const { packets, tile } = await bake(feature, twin);
    assert.equal(packets.size, 1);
    const { request, calls } = source(packets);
    const data = await request(tile);
    assert.deepEqual(data.features, [feature, twin]);
    const [a, b] = data.features;
    assert.equal(indexedMesh(a.geometry), indexedMesh(b.geometry));
    assert.equal(indexedMesh(a.geometry).vertices.length, 12);
    assert.equal(calls[0].ids.length, 1);
    const scale = DEG_TO_RAD * EARTH_RADIUS_M;
    for (const [actual, expected] of [[a, feature], [b, twin]]) {
        const base = actual.properties.z_min;
        const positions = meshPositions(actual.geometry, base, anchorLat, anchorLon);
        const faces = expected.geometry.coordinates.flatMap(polygon =>
            localizeGdiFace(polygon, base, anchorLat, anchorLon, scale * Math.cos(anchorLat * DEG_TO_RAD), scale).flat());
        assert.deepEqual([...positions], faces);
        assert.deepEqual(boxProjectedUvs(positions, 1.8), boxProjectedUvs(faces, 1.8));
        assert.deepEqual(buildLandmarkWalkIndex(Float32Array.from(positions)),
            buildLandmarkWalkIndex(Float32Array.from(faces)));
        assert.deepEqual(featureLocalBounds(actual, anchorLat, anchorLon),
            featureLocalBounds(expected, anchorLat, anchorLon));
        positions.fill(0);
        assert.deepEqual([...meshPositions(actual.geometry, base, anchorLat, anchorLon)], faces);
    }
    assert.equal(tile.features[0].geometry.type, 'IndexedMesh');
});

test('inline and indexed triangle depth runs leave the physical model intact', async () => {
    const feature = model();
    feature.properties.material.depth_lift_mm = [[1, 1, 2]];
    const { packets, tile } = await bake(feature);
    const data = await source(packets).request(tile);
    for (const { properties, geometry } of [feature, data.features[0]]) {
        const options = { zMin: 2, anchorLat, anchorLon, liftY: 3, color: new THREE.Color(), walkable: true };
        const build = depthLiftMm => {
            const steps = statedBuildingSteps(geometry, { ...options, depthLiftMm });
            let step;
            do { step = steps.next(); } while (!step.done);
            return step.value;
        };
        const original = build();
        const { depthLift, ...physical } = build(properties.material.depth_lift_mm);
        assert.deepEqual(depthLift, Float32Array.from([0, 0, 0, 0.002, 0.002, 0.002]));
        assert.deepEqual({ ...physical, depthLift: null }, original);
    }
});

test('flat model faces reuse packet vertices only across identical render normals', async () => {
    const feature = model();
    const [front, side] = feature.geometry.coordinates;
    // Leave repeated points with distinct normals and coplanar runs.
    feature.geometry.coordinates = Array.from({ length: 2050 }, (_, i) => i % 16 < 8 ? front : side);
    const { packets, tile } = await bake(feature);
    const indexed = (await source(packets).request(tile)).features[0].geometry;
    const build = (geometry, extra = {}) => {
        const steps = statedBuildingSteps(geometry, {
            zMin: 2, anchorLat, anchorLon, liftY: 1, finish: [0x123456, 999],
            walkable: true, compactNormals: true, ...extra,
        });
        let result;
        const phases = new Set();
        while (!(result = steps.next()).done) phases.add(result.value);
        return { phases, ...result.value };
    };
    const plain = build(feature.geometry);
    const packed = build(indexed);
    assert.ok(packed.drawIndex instanceof Uint16Array);
    assert.ok(packed.phases.has('landmark-reuse'));
    assert.ok(packed.phases.has('landmark-compact'));
    assert.equal(packed.drawIndex.length, plain.position.length / 3);
    assert.ok(packed.position.length < plain.position.length / 2);
    for (const [name, size] of [['position', 3], ['normal', 3], ['statedFinish', 2]]) {
        const expanded = new plain[name].constructor(plain[name].length);
        packed.drawIndex.forEach((v, i) => {
            expanded.set(packed[name].subarray(v * size, (v + 1) * size), i * size);
        });
        assert.deepEqual(expanded, plain[name], name);
    }
    for (const role of ['walls', 'floors']) {
        const { corners, tris, entries, ...rest } = packed.index[role];
        assert.ok(corners instanceof Uint16Array);
        const expanded = new Float32Array(corners.length * 3);
        corners.forEach((v, i) => expanded.set(tris.subarray(v * 3, v * 3 + 3), i * 3));
        assert.deepEqual({ ...rest, tris: expanded, entries: Uint32Array.from(entries) }, plain.index[role]);
    }
    assert.equal(packed.cell, plain.cell);
    assert.equal(build(indexed, { texture: { scale: 2 } }).drawIndex, undefined);
    assert.equal(build(indexed, { depthLiftMm: [[0, 1, 2]] }).drawIndex, undefined);
    assert.equal(build(indexed, { anchorLat: anchorLat + 0.0001 }).drawIndex, undefined);
});

test('large inline and indexed landmarks yield throughout and preserve render and walk buffers', async () => {
    const feature = model();
    const faces = feature.geometry.coordinates;
    feature.geometry.coordinates = Array.from({ length: 1025 }, (_, i) => faces[i % 2]);
    const { packets, tile } = await bake(feature);
    const data = await source(packets).request(tile);
    const indexed = data.features[0].geometry;
    const raw = meshPositions(indexed, 2, anchorLat, anchorLon);
    const expected = new THREE.BufferGeometry();
    expected.setAttribute('position', new THREE.Float32BufferAttribute(raw, 3));
    expected.computeVertexNormals();
    const lifted = Float32Array.from(raw);
    for (let i = 1; i < lifted.length; i += 3) lifted[i] += 3.125;
    for (const geometry of [feature.geometry, indexed]) {
        const steps = statedBuildingSteps(geometry, {
            zMin: 2, anchorLat, anchorLon, liftY: 3.125, color: { r: 1, g: 0.5, b: 0 },
            texture: { scale: 2 }, walkable: true,
        });
        const phases = new Set();
        let step;
        while (!(step = steps.next()).done) phases.add(step.value);
        for (const phase of ['landmark-project', 'landmark-attributes', 'landmark-walk-faces']) {
            assert.ok(phases.has(phase), phase);
        }
        const result = step.value;
        assert.deepEqual(result.position, expected.attributes.position.array);
        assert.deepEqual(result.normal, expected.attributes.normal.array);
        assert.deepEqual(result.uv, Float32Array.from(boxProjectedUvs(raw, 2)));
        assert.deepEqual(result.index, buildLandmarkWalkIndex(lifted));
        assert.equal(result.colors.length, raw.length);
        assert.ok(result.colors.every((v, i) => v === [1, 0.5, 0][i % 3]));
    }
});

test('cancelling a staged part releases its ID for a neighbour without publishing partial collision', () => {
    const world = readFileSync(new URL('../world/buildings.js', import.meta.url), 'utf8');
    const start = world.indexOf('function createStatedBuildingTask(');
    const reservedBuildingIds = new Map(), loadedBuildingIds = new Set();
    const buildingsGroup = new THREE.Group(), publications = [];
    const streamedBuildingTiles = new Map([['1_0', {}], ['2_0', {}]]);
    const context = vm.createContext({
        THREE, reservedBuildingIds, loadedBuildingIds, buildingsGroup, anchorLat, anchorLon, streamedBuildingTiles,
        createCooperativeBuildTask, statedBuildingSteps, terrainReference: null, statedMaterialsDrawn: 0,
        noteBuildingBuildPhase() {}, isBlockedBuildingObjectId: () => false, isFeatureMaskedByProposalBuildings: () => false,
        statedMaterialFamily: () => ({ color: new THREE.Color(), material: new THREE.MeshBasicMaterial() }),
        statedTextureConfig: () => null, setPassageAwareMaterial() {}, recordTileBuilding() {},
        registerLandmarkWalkSurfaces(key, index, tile) { publications.push([key, index.walls.count, tile]); },
        captureBuildingMeshesForBatching() {}, tagNewChildren() {}, registerBuildingEntityTree() {},
    });
    const skip = world.indexOf('function noteSkippedBuilding(');
    vm.runInContext(world.slice(skip, world.indexOf('\n}\n', skip) + 2), context);
    vm.runInContext(world.slice(start, world.indexOf('\n}\n', start) + 2), context);
    const owner = context.createStatedBuildingTask(model(), '0_0');
    const neighbour = context.createStatedBuildingTask(model(), '1_0');
    assert.ok(owner.step().readyToPublish);
    assert.equal(neighbour.step().phase, 'reservation-wait');
    owner.cancel();
    assert.equal(reservedBuildingIds.size, 0);
    assert.ok(neighbour.step().readyToPublish);
    assert.equal(buildingsGroup.children.length, 0);
    assert.equal(publications.length, 0);
    assert.equal(neighbour.step().result, 1);
    const duplicate = context.createStatedBuildingTask(model(), '2_0');
    assert.ok(duplicate.step().readyToPublish);
    assert.equal(duplicate.step().result, 0);
    assert.equal(buildingsGroup.children.length, 1);
    assert.deepEqual(publications, [['stated:14', 2, '1_0']]);
    assert.equal(streamedBuildingTiles.get('1_0').skippedBuildingIds, undefined);
    assert.deepEqual([...streamedBuildingTiles.get('2_0').skippedBuildingIds], ['stated:14']);
    assert.equal(reservedBuildingIds.size, 0);
});

test('unusual faces, survey meshes and holes stay inline', async () => {
    const features = [model(), model(), model(), model()];
    delete features[0].properties.material;
    features[1].geometry.coordinates[0][0].pop();
    features[2].geometry.coordinates[0].push([]);
    features[3].geometry.coordinates[0][0][3] = [-1, 30, 3];
    const { packets, tile } = await bake(...features);
    assert.equal(packets.size, 0);
    assert.deepEqual(tile.features, features);
});

test('concurrent tiles share a read through cancellation and a warm return, new revisions miss', async () => {
    const { packets, tile } = await bake(model(), model(19));
    const one = i => ({ ...tile, features: [tile.features[i]] });
    const { request, calls } = source(packets);
    const controller = new AbortController();
    const first = request(one(0), controller.signal);
    const second = request(one(0));
    await Promise.resolve();
    controller.abort();
    await assert.rejects(first, { name: 'AbortError' });
    const result = await second;
    assert.equal(calls.length, 1);
    assert.equal(indexedMesh((await request(one(0))).features[0].geometry), indexedMesh(result.features[0].geometry));
    assert.deepEqual((await request(one(1))).features, [model(19)]);
    assert.equal(calls.length, 2);
    const cold = source(packets, { maxBytes: 1 });
    await cold.request(one(0));
    await cold.request(one(0));
    assert.equal(cold.calls.length, 2);
});

test('the last tile leaving aborts its read, and a failed packet can be retried', async () => {
    const { packets, tile, refs } = await bake(model());
    const controller = new AbortController();
    let started;
    const read = new Promise(resolve => { started = resolve; });
    const pending = source(packets, { fetchParts: (_, { signal }) => new Promise((_, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason));
        started(signal);
    }) });
    const request = pending.request(tile, controller.signal);
    const signal = await read;
    controller.abort();
    await assert.rejects(request, { name: 'AbortError' });
    assert.ok(signal.aborted);
    const saved = packets.get(refs[0].id);
    const broken = source(packets);
    packets.set(refs[0].id, Buffer.alloc(saved.length));
    await assert.rejects(broken.request(tile), /digest/);
    packets.set(refs[0].id, saved);
    assert.deepEqual((await broken.request(tile)).features, [model()]);
    await assert.rejects(broken.request({ features: [] }), /manifest/);
    const wrong = structuredClone(tile);
    wrong.features[0].geometry.bytes++;
    await assert.rejects(broken.request(wrong), /size/);
});

test('bounded ordered batches and malformed data fail closed before publication', async () => {
    const { packets, refs } = await bake(model(), model(19));
    assert.deepEqual([...meshBatches(Array(33).fill(refs[0]))].map(b => b.length), [32, 1]);
    assert.equal([...meshBatches(refs.map(r => ({ ...r, bytes: 5000000 })))].length, 2);
    assert.throws(() => [...meshBatches([{ ...refs[0], bytes: 17000000 }])], /reference/);
    await assert.rejects(readBuildingBatch(['../'], () => assert.fail()), /IDs/);
    await assert.rejects(readBuildingBatch([refs[0].id], () => null), /Missing/);
    const buffer = Buffer.concat([...packets.values()]);
    await assert.rejects(decoder.decode(new ArrayBuffer(4), refs), /length/);
    await assert.rejects(decoder.decode(Uint8Array.from(buffer).buffer, [...refs].reverse()), /digest/);
    for (const [offset, pattern] of [[0, /packet/], [8, /packet/], [16, /vertex/], [-2, /index/]]) {
        const corrupt = Buffer.from(packets.get(refs[0].id));
        if (offset === 16) corrupt.writeDoubleLE(NaN, offset);
        else corrupt.writeUInt16LE(65535, offset < 0 ? corrupt.length + offset : offset);
        const id = createHash('sha256').update(corrupt).digest('hex');
        await assert.rejects(decoder.decode(Uint8Array.from(corrupt).buffer, [{ id, bytes: corrupt.length }]), pattern);
    }
});

test('large vertex sets use 32-bit indices and preserve the final face', async () => {
    const feature = model();
    feature.geometry.coordinates = Array.from({ length: 21846 }, (_, i) => {
        const a = [-1, 30, i], b = [-2, 30, i], c = [-2, 31, i];
        return [[a, b, c, a]];
    });
    const { packets, tile } = await bake(feature);
    const { features } = await source(packets).request(tile);
    const part = indexedMesh(features[0].geometry);
    assert.ok(part.indices instanceof Uint32Array);
    assert.equal(part.indices.at(-1), 65537);
    assert.deepEqual(features[0].geometry.coordinates.at(-1), feature.geometry.coordinates.at(-1));
});

test('a late tile keeps the second batch alive when the first batch loses its only waiter', async () => {
    const { packets, tile } = await bake(...Array.from({ length: 33 }, (_, i) => model(i)));
    const controller = new AbortController();
    const calls = [];
    let started;
    const firstRead = new Promise(resolve => { started = resolve; });
    const { request } = source(packets, { fetchParts: async (url, { signal }) => {
        const ids = url.split('?ids=')[1].split(',');
        calls.push(ids.length);
        if (calls.length === 1) return new Promise((_, reject) => {
            signal.addEventListener('abort', () => reject(signal.reason));
            started();
        });
        return new Response(await readBuildingBatch(ids, id => packets.get(id)));
    } });
    const first = request(tile, controller.signal);
    await firstRead;
    const second = request({ ...tile, features: tile.features.slice(-1) });
    await Promise.resolve();
    controller.abort();
    await assert.rejects(first, { name: 'AbortError' });
    assert.deepEqual((await second).features, [model(32)]);
    assert.deepEqual(calls, [32, 1]);
});

test('expanded response length and HTTP failures are checked before worker dispatch', async () => {
    const { packets, tile, refs } = await bake(model());
    const sizes = [refs[0].bytes + 1, refs[0].bytes - 1, 0];
    const { request } = source(packets, {
        fetchParts: async () => {
            const size = sizes.shift();
            return new Response(new Uint8Array(size), { status: size ? 200 : 503 });
        },
        decoder: { decode: () => assert.fail('Unexpected decode') },
    });
    await assert.rejects(request(tile), /Oversized/);
    await assert.rejects(request(tile), /Incomplete/);
    await assert.rejects(request(tile), /503/);
});

test('evicting shared parts in either order preserves surviving selection, heights and support', async () => {
    for (const heights of [[18, 19], [19, 18]]) {
        const [a, b] = heights.map(h => model(h));
        const { packets, tile } = await bake(a, b);
        const { calls, request, load } = source(packets, { maxBytes: 240 });
        const one = i => ({ ...tile, features: [tile.features[i]] });
        const held = (await request(one(0))).features[0];
        const positions = () => meshPositions(held.geometry, 2, anchorLat, anchorLon);
        const before = buildLandmarkWalkIndex(positions());
        assert.deepEqual((await request(one(1))).features, [b]);
        assert.deepEqual((await request(one(1))).features, [b]);
        assert.equal(calls.length, 2, 'warm part should remain cached');
        const returned = (await request(one(0))).features[0];
        assert.equal(calls.length, 3, 'oldest packet is refetched');
        assert.notEqual(indexedMesh(held.geometry), indexedMesh(returned.geometry));
        assert.deepEqual(returned, a);
        assert.deepEqual(buildLandmarkWalkIndex(positions()), before);
        load.dispose();
        assert.deepEqual(held, a, 'a visible owner can outlive the source');
    }
});

test('failed indexed reads fall back once in the same slot and cannot publish partial tiles', async () => {
    const { tile } = await bake(model());
    const { load } = source(new Map());
    const calls = [];
    const sourceUrl = () => '/buildings-mesh?bbox=0,0,1,1&fill=overture&format=indexed-v1';
    const plainUrl = sourceUrl().split('&format=')[0];
    const plain = { type: 'FeatureCollection', features: [model(32)] };
    const controller = new AbortController();
    const request = { sourceUrl, signal: controller.signal, loadLive: async (url = sourceUrl()) => {
        calls.push(url);
        return url === plainUrl ? plain : tile;
    } };
    assert.deepEqual(await load(request), plain);
    assert.deepEqual(await load(request), plain);
    assert.deepEqual(calls, [sourceUrl(), plainUrl, plainUrl]);
    await assert.rejects(load({ ...request, loadLive: async () => tile }), /Invalid inline/);
    controller.abort();
    await assert.rejects(load(request), { name: 'AbortError' });
    assert.equal(calls.length, 3);
    load.dispose();
});

test('a temporary part failure falls back for that tile and leaves indexed reads enabled', async () => {
    const { packets, tile } = await bake(model());
    const plain = { type: 'FeatureCollection', features: [model(32)] };
    const sourceUrl = () => '/tile?bbox=a&format=indexed-v1';
    const signal = new AbortController().signal;
    for (const fail of [
        () => { throw new DOMException('Stalled', 'TimeoutError'); },
        () => { throw new DOMException('Stream closed', 'AbortError'); },
        () => { throw new TypeError('Network failure'); },
        () => new Response(null, { status: 408 }),
        () => new Response(null, { status: 429 }),
        () => new Response(null, { status: 503 }),
    ]) {
        let batches = 0;
        const { load } = source(packets, { fetchParts: async url => {
            if (++batches === 1) return fail();
            return new Response(await readBuildingBatch(url.split('?ids=')[1].split(','), id => packets.get(id)));
        } });
        const calls = [];
        const request = { sourceUrl, signal, loadLive: async (url = sourceUrl()) => {
            calls.push(url);
            return url === sourceUrl() ? tile : plain;
        } };
        assert.deepEqual(await load(request), plain);
        assert.deepEqual((await load(request)).features, [model()]);
        assert.deepEqual(calls, [sourceUrl(), '/tile?bbox=a', sourceUrl()]);
        assert.equal(batches, 2);
        load.dispose();
    }
});

test('a caller cancelling an indexed part never starts an inline fallback or disables indexed reads', async () => {
    const { packets, tile } = await bake(model());
    const controller = new AbortController();
    const { load } = source(packets, { fetchParts: async url => {
        if (!controller.signal.aborted) {
            controller.abort();
            throw new TypeError('Cancelled transfer');
        }
        return new Response(await readBuildingBatch(url.split('?ids=')[1].split(','), id => packets.get(id)));
    } });
    const calls = [], sourceUrl = () => '/tile?bbox=a&format=indexed-v1';
    const request = { sourceUrl, loadLive: async (url = sourceUrl()) => { calls.push(url); return tile; } };
    await assert.rejects(load({ ...request, signal: controller.signal }), { name: 'AbortError' });
    assert.deepEqual((await load({ ...request, signal: new AbortController().signal })).features, [model()]);
    assert.deepEqual(calls, [sourceUrl(), sourceUrl()]);
    load.dispose();
});

test('a temporary manifest HTTP error cannot downgrade subsequent tiles on a one-slot source', async t => {
    const original = globalThis.fetch;
    const session = createSharedTileSession({
        anchorLat, anchorLon, fetchController: new AbortController(), maxConcurrentRequests: 1,
    });
    t.after(() => { session.abort(); globalThis.fetch = original; });
    const calls = [], features = [model()];
    globalThis.fetch = async url => {
        calls.push(url);
        if (calls.length === 1) return new Response(null, { status: 503 });
        const format = url.endsWith('&format=indexed-v1') ? { meshFormat: 'indexed-v1' } : {};
        return Response.json({ type: 'FeatureCollection', features, ...format });
    };
    let generated = 0;
    const shared = session.getSource({
        label: 'buildings', key, url: () => '/tile?bbox=' + (++generated) + '&format=indexed-v1',
        createPayloadLoader: createBuildingMeshLoader, tileM: 100, ring: 0, keepRing: 0,
    });
    const delivered = [];
    shared.subscribe({ onFetch: rows => delivered.push(rows) });
    for (const x of [0, 200]) {
        shared.ensureAround(x, 0);
        for (let i = 0; i < 100 && delivered.length < (x ? 2 : 1); i++) {
            await new Promise(resolve => setTimeout(resolve, 5));
        }
    }
    assert.deepEqual(calls, ['/tile?bbox=1&format=indexed-v1', '/tile?bbox=1', '/tile?bbox=2&format=indexed-v1']);
    assert.deepEqual(delivered, [features, features]);
});

test('legacy provider recovery uses one request slot and the same bbox without changing source identity', async t => {
    const original = globalThis.fetch;
    const session = createSharedTileSession({
        anchorLat, anchorLon, fetchController: new AbortController(), maxConcurrentRequests: 1,
    });
    t.after(() => { session.abort(); globalThis.fetch = original; });
    const calls = [], features = [model()];
    let generated = 0;
    globalThis.fetch = async url => {
        calls.push(url);
        return Response.json({ type: 'FeatureCollection', features });
    };
    const shared = session.getSource({
        label: 'buildings', key, url: () => '/tile?bbox=' + (++generated) + '&format=indexed-v1',
        createPayloadLoader: createBuildingMeshLoader, tileM: 100, ring: 0, keepRing: 0,
    });
    const delivered = [];
    shared.subscribe({ onFetch: rows => delivered.push(rows) });
    shared.ensureAround(0, 0);
    for (let i = 0; i < 100 && !shared.getDebugCounts().loaded; i++) {
        await new Promise(resolve => setTimeout(resolve, 5));
    }
    assert.deepEqual(calls, ['/tile?bbox=1&format=indexed-v1', '/tile?bbox=1']);
    assert.deepEqual(delivered, [features]);
    assert.equal(shared.getDebugCounts().pending, 0);
});

test('one network slot delivers material and inline features to both subscribers without nested grants', async t => {
    const feature = model(), survey = model();
    delete survey.properties.material;
    const { tile, packets } = await bake(feature, survey);
    const original = globalThis.fetch;
    const session = createSharedTileSession({
        anchorLat, anchorLon, fetchController: new AbortController(), maxConcurrentRequests: 1,
    });
    t.after(() => { session.abort(); globalThis.fetch = original; });
    const calls = [];
    globalThis.fetch = async url => {
        calls.push(url);
        if (url === '/tile') return Response.json(tile);
        return new Response(await readBuildingBatch(url.split('?ids=')[1].split(','), id => packets.get(id)));
    };
    const shared = session.getSource({
        label: 'buildings', key, url: () => '/tile',
        createPayloadLoader: opts => createBuildingMeshLoader({ ...opts, decoder }),
        tileM: 100, ring: 0, keepRing: 0,
    });
    const results = [];
    for (let i = 0; i < 2; i++) shared.subscribe({ onFetch: features => results.push(features) });
    shared.ensureAround(0, 0);
    for (let i = 0; i < 100 && !shared.getDebugCounts().loaded; i++) {
        await new Promise(resolve => setTimeout(resolve, 5));
    }
    assert.equal(calls.length, 2);
    assert.deepEqual(results, [[feature, survey], [feature, survey]]);
    assert.equal(results[0], results[1]);
    assert.equal(shared.getDebugCounts().pending, 0);
});
