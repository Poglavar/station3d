// Locks the scheduling bands that put the initial visible building tiles ahead
// of speculative corridor and ordinary streamed work.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { buildingTileBuildPriority } from '../core/building-tile-priority.js';
import { classifyViewPriority, tileLocalBounds } from '../core/view-priority.js';

function layerPriority(view = null) {
    const source = readFileSync(new URL('../world/buildings.js', import.meta.url), 'utf8');
    const context = {
        buildingTileBuildPriority, initialNearTileKeys: new Set(['0_0']),
        buildingDeliveryPressure: true, classifyBuildingWorkItem: tile => tile.viewPriority(),
    };
    function load(name) {
        const start = source.indexOf(`function ${name}(`);
        assert.ok(start >= 0);
        vm.runInNewContext(source.slice(start, source.indexOf('\n}', start) + 2), context);
    }
    if (view) {
        Object.assign(context, { classifyViewPriority, currentBuildingView: () => view, buildViewRevision: 1 });
        load('classifyBuildingWorkItem');
    }
    load('tileBuildPriority');
    load('createTileBuildSchedule');
    return context;
}

function item(score, tier = 'visible', staged = false) {
    return {
        viewPriority: () => ({ score, tier }), isInProgress: () => staged, isDone: () => false,
    };
}

test('a full source can finish a nearby tile without interleaving every building in its row', () => {
    const layer = layerPriority();
    const jobs = [
        { key: '1_0', tile: item(110), items: [item(101), item(90), item(70)] },
        { key: '2_0', tile: item(105), items: [item(100), item(80), item(60)] },
    ];
    const drain = () => {
        const remaining = jobs.map(job => ({ ...job, items: job.items.slice() }));
        const score = job => layer.tileBuildPriority(job.key, job.items, job.tile);
        const order = [];
        while (remaining.length) {
            remaining.sort((a, b) => score(b) - score(a));
            const job = remaining[0];
            order.push(job.key);
            job.items.shift();
            if (!job.items.length) remaining.shift();
        }
        return order;
    };
    assert.deepEqual(drain(), ['1_0', '1_0', '1_0', '2_0', '2_0', '2_0']);
    layer.buildingDeliveryPressure = false;
    assert.deepEqual(drain(), ['1_0', '2_0', '1_0', '2_0', '1_0', '2_0']);
});

test('a tile cannot lend its visibility to hidden work or displace staged transactions', () => {
    const layer = layerPriority();
    const priority = (feature, tile) => layer.tileBuildPriority('1_0', [feature], tile);
    assert.equal(priority(item(4, 'hidden'), item(100)), 4);
    assert.equal(priority(item(4, 'peripheral'), item(100)), 4);
    assert.equal(priority(item(4), item(100, 'support')), 4);
    assert.equal(priority(item(130), item(100)), 130);
    assert.equal(priority(item(4), null), 4, 'retained replacements keep their feature order');
    assert.equal(priority(item(4, 'visible', true), item(100)),
        buildingTileBuildPriority(4, { inProgress: true }));
    assert.equal(layer.tileBuildPriority('0_0', [item(4)], item(100)),
        buildingTileBuildPriority(4, { initialNear: true }));
});

test('turning around re-ranks an unfinished row even when the finalizers cannot run', () => {
    const view = { observerX: 50, observerZ: 0, headingDeg: 0 };
    const layer = layerPriority(view);
    function job(z) {
        const bounds = tileLocalBounds(0, z, 100);
        const finalizer = { ...item(-Number.MAX_SAFE_INTEGER), visibilityBounds: bounds };
        const feature = {
            ...item(0), visibilityBounds: { minX: 48, maxX: 52, minZ: bounds.minZ + 10, maxZ: bounds.minZ + 15 },
            viewPriority: () => layer.classifyBuildingWorkItem(feature),
        };
        return () => layer.tileBuildPriority(`0_${z}`, [feature, finalizer], finalizer);
    }
    const north = job(-3);
    const south = job(2);
    assert.ok(north() > south());
    assert.equal(north(), classifyViewPriority(tileLocalBounds(0, -3, 100), view).score);
    view.headingDeg = 180;
    layer.buildViewRevision++;
    assert.ok(south() > north());
    assert.equal(south(), classifyViewPriority(tileLocalBounds(0, 2, 100), view).score);
});

test('only untouched jobs can reuse priority across feature boundaries', () => {
    const layer = layerPriority();
    layer.buildViewRevision = 1;
    layer.advanceBuildingFeatureWorkItem = work => work.step();
    let reads = 0;
    let staged = false;
    let done = false;
    const feature = {
        isInProgress: () => staged,
        isDone: () => done,
        viewPriority() { reads++; return { score: 90, tier: 'visible' }; },
        step() { staged = !staged; return staged ? 'repeat' : 'wait'; },
    };
    const job = layer.createTileBuildSchedule('1_0', [feature, item(50)], item(100));
    for (let i = 0; i < 50; i++) assert.equal(job.priority(), 100);
    assert.equal(reads, 1);
    layer.buildViewRevision++;
    assert.equal(job.priority(), 100);
    assert.equal(reads, 2);
    layer.buildingDeliveryPressure = false;
    assert.equal(job.priority(), 90);
    assert.equal(job.advance(feature), 'repeat');
    assert.equal(job.priority(), buildingTileBuildPriority(90, { inProgress: true }));
    assert.equal(job.advance(feature), 'wait');
    assert.equal(job.priority(), 90);
    layer.initialNearTileKeys.add('1_0');
    assert.equal(job.priority(), buildingTileBuildPriority(90, { initialNear: true }));
    layer.initialNearTileKeys.clear();
    feature.step = () => { done = true; };
    job.advance(feature);
    assert.equal(job.priority(), 50);
});

test('initial reveal tiles outrank every ordinary corridor tile', () => {
    const worstInitialView = buildingTileBuildPriority(-1e13, { initialNear: true });
    const bestCorridorView = buildingTileBuildPriority(1e13);

    assert.ok(worstInitialView > bestCorridorView);
});

test('a staged building transaction finishes before an unstarted initial tile', () => {
    const stagedCorridor = buildingTileBuildPriority(-1e13, { inProgress: true });
    const bestInitial = buildingTileBuildPriority(1e13, { initialNear: true });

    assert.ok(stagedCorridor > bestInitial);
});

test('an initial tile with staged work is the highest priority class', () => {
    const stagedInitial = buildingTileBuildPriority(-1e13, {
        initialNear: true,
        inProgress: true,
    });
    const stagedCorridor = buildingTileBuildPriority(1e13, { inProgress: true });

    assert.ok(stagedInitial > stagedCorridor);
});

test('invalid view scores cannot escape their scheduling class', () => {
    assert.equal(buildingTileBuildPriority(Number.NaN), 0);
    assert.equal(buildingTileBuildPriority(Infinity, { initialNear: true }), 1e14);
});
