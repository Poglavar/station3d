// Production proposal queries and road task boundaries must keep the same
// mask decision while a yielded build is waiting for publication.
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import * as groundReadEvidence from '../core/ground-read-evidence.js';
import { getBackgroundActivitySnapshot, registerBackgroundActivityReader } from '../core/background-activity.js';
import { retainReadSnapshot } from '../core/read-snapshot-lifetime.js';

const source = readFileSync(new URL('../world/proposals.js', import.meta.url), 'utf8');
const square = (a, b) => [[a, a], [b, a], [b, b], [a, b], [a, a]];
const feature = (a, b) => ({ geometry: { type: 'Polygon', coordinates: [square(a, b)] }, properties: {} });
function fixture() {
    const runtime = vm.createContext({});
    const declarations = source.slice(source.indexOf('let maskPolygons ='), source.indexOf('// The subset contributed'));
    const helpers = source.slice(source.indexOf('function ringAabb('), source.indexOf('export function getProposalsBuildingsGroup('));
    vm.runInContext((declarations + helpers).replace(/^export /gm, ''), runtime);
    return runtime;
}

test('proposal downloads report activity through decoding and release it on exit or error', async () => {
    const start = source.indexOf('async function fetchPlannedData(');
    const runtime = vm.createContext({ proposalSessionToken: 1, registerBackgroundActivityReader });
    vm.runInContext(source.slice(start, source.indexOf('\n}', start) + 2), runtime);
    const activity = () => getBackgroundActivitySnapshot().find(e => e.label === 'planned-buildings');
    const body = Promise.withResolvers();
    runtime.fetch = () => ({ ok: true, json: () => body.promise });
    const request = runtime.fetchPlannedData('model');
    await Promise.resolve();
    assert.equal(activity().fetching, 1);
    runtime.proposalSessionToken++;
    assert.equal(activity(), undefined);
    body.resolve('decoded');
    assert.equal(await request, 'decoded');
    runtime.fetch = () => ({ ok: false, status: 503 });
    await assert.rejects(runtime.fetchPlannedData('plan'), /503/);
    assert.equal(activity(), undefined);
});

test('a live comparison replaces building plots without invalidating the road mask', () => {
    const f = fixture();
    const start = source.indexOf('export function isFeatureMaskedByProposalBuildings(');
    vm.runInContext(source.slice(start, source.indexOf('\n}', start) + 2).replace('export ', ''), f);
    f.livePlanPlots = [];
    f.buildingMaskPolygons = [];
    const read = f.captureProposalMaskSnapshot();
    f.addMaskPolygon(square(0, 10), null, [], f.livePlanPlots);
    const original = feature(1, 2);
    f.livePlanVisible = true;
    assert.equal(f.isFeatureMaskedByProposalBuildings(original), true);
    assert.equal(f.isFeatureMaskedByProposalBuildings(original, false), false);
    assert.equal(f.isFeatureMaskedByProposalBuildings({ ...original, properties: { __proposalBuilding: true } }), false);
    assert.equal(f.isFeatureMaskedByProposalBuildings(feature(11, 12)), false);
    assert.equal(read.isCurrent(), true);
    assert.equal(read.isFeatureMasked(original), false);
    f.livePlanVisible = false;
    assert.equal(f.isFeatureMaskedByProposalBuildings(original), false);
});

test('one immutable proposal read is shared until an edit; source coordinates and holes remain owned', () => {
    const f = fixture(), empty = f.captureProposalMaskSnapshot();
    assert.equal(f.captureProposalMaskSnapshot(), empty);
    const outer = square(0, 10), hole = square(3, 7), aabb = { minLat: 0, maxLat: 10, minLon: 0, maxLon: 10 };
    f.addMaskPolygon(outer, aabb, [hole]);
    const read = f.captureProposalMaskSnapshot();
    assert.equal(empty.isCurrent(), false); assert.equal(empty.isFeatureMasked(feature(1, 2)), false);
    assert.equal(read.isFeatureMasked(feature(1, 2)), true);
    assert.equal(read.isFeatureMasked(feature(4, 5)), false);
    assert.equal(read.isFeatureMasked(feature(21, 22)), false);
    outer.forEach(p => { p[0] += 100; p[1] += 100; });
    hole.forEach(p => { p[0] += 100; p[1] += 100; });
    aabb.minLat = 100;
    assert.equal(read.isFeatureMasked(feature(1, 2)), true);
    assert.equal(read.isFeatureMasked(feature(4, 5)), false);
    assert.equal(f.captureProposalMaskSnapshot(), read, 'no per-road copying for unchanged masks');
    f.addMaskPolygon(square(20, 30));
    assert.equal(read.isCurrent(), false); assert.equal(read.isFeatureMasked(feature(21, 22)), false);
    assert.equal(f.captureProposalMaskSnapshot().isFeatureMasked(feature(21, 22)), true);
    // Execute the actual session reset statements, rather than simulating a
    // reset by only changing the diagnostic revision in this fixture.
    const reset = source.match(/        maskPolygons = \[\];\n        maskRevision\+\+;\n        maskReadSnapshot = null;/)?.[0];
    assert.ok(reset, 'proposal teardown must reset its snapshot owner');
    vm.runInContext(reset, f);
    assert.equal(f.captureProposalMaskSnapshot().isFeatureMasked(feature(1, 2)), false);
    assert.equal(read.isFeatureMasked(feature(1, 2)), true);
});

test('the real yielded road task consumes its captured mask and rejects a changed proposal revision', () => {
    const f = fixture(), observations = [];
    const capture = f.captureProposalMaskSnapshot;
    f.captureProposalMaskSnapshot = () => {
        const read = capture();
        return { isCurrent: read.isCurrent, isFeatureMasked(value) {
            const masked = read.isFeatureMasked(value); observations.push(masked); return masked;
        } };
    };
    Object.assign(f, { ...groundReadEvidence, retainReadSnapshot, profNow: () => 0, profAdd() {},
        roadReplacementPublicationReadyForOsmId: () => false, surfacePublications: null,
        roadRenderQueryBounds: () => null, anchorLat: 0, anchorLon: 0,
    });
    const roads = readFileSync(new URL('../world/roads.js', import.meta.url), 'utf8');
    vm.runInContext(roads.slice(roads.indexOf('function createRoadFeatureTask('), roads.indexOf('function buildRoadFeatureGroup('))
        + roads.slice(roads.indexOf('function prepareRoadFeature('), roads.indexOf('function appendRoadRingSurface(')), f);
    const road = feature(1, 2);
    // A standalone rail aborts after masking; the road compiler's other
    // geometry branches are covered by the full road/terrain builder tests.
    road.properties.railway_type = 'rail';
    const ground = { roadFormation: null, verticalAlignments: null, isCurrent: () => true };
    const task = f.createRoadFeatureTask(road, 'a', ground);
    assert.equal(task.step(), 'more'); assert.equal(task.isCurrent(), true);
    f.addMaskPolygon(square(0, 10));
    assert.equal(task.isCurrent(), false);
    assert.equal(task.step(), 'abort');
    assert.deepEqual(observations, [false], 'setup uses the earlier captured decision even if called after staleness');
    const retry = f.createRoadFeatureTask(road, 'a', ground);
    assert.equal(retry.step(), 'more'); assert.equal(retry.step(), 'abort');
    assert.deepEqual(observations, [false, true]);
});

test('captured rail masks retain line crossing and hole decisions after the live proposal changes', () => {
    const f = fixture();
    const line = coordinates => ({ geometry: { type: 'LineString', coordinates } });
    f.addMaskPolygon(square(0, 10), null, [square(3, 7)]);
    const old = f.captureProposalMaskSnapshot();
    assert.equal(old.isLineStringMasked(line([[-2, 2], [12, 2]])), true);
    assert.equal(old.isLineStringMasked(line([[4, 4], [6, 6]])), false);
    const distant = line([[21, 21], [22, 22]]);
    assert.equal(old.isLineStringMasked(distant), false);
    f.addMaskPolygon(square(20, 30));
    assert.equal(old.isCurrent(), false);
    assert.equal(old.isLineStringMasked(distant), false);
    assert.equal(f.captureProposalMaskSnapshot().isLineStringMasked(distant), true);
});

test('planned buildings and proposals that arrive after their session ended are discarded', async () => {
    let release;
    const answer = new Promise(resolve => { release = resolve; });
    const ingested = [];
    const runtime = vm.createContext({
        proposalSessionToken: 1,
        fetchPlannedData: () => answer,
        loadRecordsById: () => answer,
        fetchOne: null,
        getWorldProvider: () => null,
        plannedBuildingsProposal: () => ({ goal: 'buildings' }),
        BUILDING_GOALS: new Set(['buildings']),
        ingestBuildings: proposal => ingested.push(proposal),
        finalizeProposalRoadCorridors: () => {},
        console,
    });
    for (const name of ['loadProposals', 'loadPlannedBuildings']) {
        const start = source.indexOf(`async function ${name}(`);
        vm.runInContext(source.slice(start, source.indexOf('\n}', start) + 2), runtime);
    }
    const late = [runtime.loadProposals(['7'], null, 1), runtime.loadPlannedBuildings('/planned', 1)];
    runtime.proposalSessionToken += 1;
    release([{ goal: 'buildings' }]);
    await Promise.all(late);
    assert.equal(ingested.length, 0);

    await Promise.all([runtime.loadProposals(['7'], null, 2), runtime.loadPlannedBuildings('/planned', 2)]);
    assert.equal(ingested.length, 2);
});
