// Execute the production greenery adapter with real paint records. Unrelated
// vegetation factories are collaborators; any colour-path height call fails.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import * as THREE from 'three';
import { createDecorGroundPaintOwnerSteps, decorPaintWindowFor } from '../core/decor-ground-paint.js';
import { decorSurfaceEdgingPolygonsSteps, decorSurfaceEdgingTypeIndex } from '../core/decor-surface-edging.js';
import { createGroundCompositePlanSteps } from '../core/ground-composite-plan.js';
import { captureGroundPaintStyles } from '../core/ground-paint-styles.js';
import { SURFACE_CLASS } from '../core/surface-hierarchy.js';
const source = readFileSync(new URL('../world/decor.js', import.meta.url), 'utf8');
const code = source.slice(source.indexOf('const registeredDecorPaintStyles'), source.indexOf('async function buildCrossingsGroup'));
const exhaust = steps => { for (;;) { const n = steps.next(); if (n.done) return n.value; } };
const area = ring => ring.reduce((sum, p, i) => {
    const q = ring[(i + 1) % ring.length]; return sum + p.x * q.z - q.x * p.z;
}, 0) / 2;
const square = (size, x = 0) => [{x,z:0},{x:x+size,z:0},{x:x+size,z:size},{x,z:size}];

function harness(hidden = []) {
    const recipes = new Map(), maps = new Map(), calls = [];
    const receiver = {key:'ground',verticalBand:'ground',coverageRevision:'1',
        bounds:{minX:-100,minZ:-100,maxX:100,maxZ:100}};
    const texture = () => {
        const map = new THREE.DataTexture(new Uint8Array([255,255,255,255]),1,1);
        map.colorSpace = THREE.SRGBColorSpace; map.wrapS = map.wrapT = THREE.RepeatWrapping;
        return map;
    };
    const grass = texture(), soil = texture(), concrete = texture();
    const context = vm.createContext({ THREE, SURFACE_CLASS,
        groundPaint:{receiver,registerStyle:(key, recipe, map) => {recipes.set(key,recipe); maps.set(key,map);}},
        getGrassTexture:()=>grass,getFlowerbedTexture:()=>soil,getSidewalkTexture:()=>concrete,
        roadGroundPaintStyle:()=>({key:'road',revision:'1'}), GRASS_UV_PER_M:1/3,FLOWERBED_UV_PER_M:1/1.7,
        SIDEWALK_UV_PER_M:1/4,EDGING_SLAB_LEN_M:.8,EDGING_MIN_AREA_M2:30,
        createDecorGroundPaintOwnerSteps,decorPaintWindowFor,decorSurfaceEdgingPolygonsSteps,decorSurfaceEdgingTypeIndex,
        hiddenInspectionLayerIds:()=>new Set(hidden),safeSurfaceId:x=>x,
        terrainReference:{roadFormation:null},getLocation:()=>({terrain:{surfaceStyle:'grass'}}),
        terrainBaseY:()=>{throw new Error('colour construction sampled terrain');},
        DEG_TO_RAD:Math.PI/180,EARTH_RADIUS_M:6371000,GREENERY_RADIUS_M:1100,GREENERY_CLIP_MARGIN_M:64,
        DECOR_MARKING_DRAPE_CHUNK_VERTICES:1,DECOR_MERGE_COPY_CHUNK_VALUES:30000,
        querySpatialIndex:index=>index.entries,radiusBounds:()=>({}),getDecorRoadSurfaceIndex:()=>null,
        cleanRing:ring=>ring,ringSelfIntersects:()=>false,normaliseSurfaceType:type=>type,
        signedRingArea:area,polygonAreaM2:({outerRing,holeRings=[]})=>Math.abs(area(outerRing))-holeRings.reduce((s,r)=>s+Math.abs(area(r)),0),
        clipRingToWindow:ring=>ring,createBuildYieldState:()=>({}),maybeYieldBuild:async(_,cancel)=>!cancel(),
        resetBuildYieldState:()=>{},disposeGroup:group=>group?.clear(),
        buildForestTreesGroup:async polygons=>{calls.push(['forest',polygons.length]);return null;},
        buildFlowerbedsGroup:async polygons=>{calls.push(['flowers',polygons.length]);return null;},
        buildFountainRimMesh:()=>null,runwaySpawnCandidates:()=>[],prepareGreeneryPublicationGroup:()=>{},
    });
    vm.runInContext(code, context);
    const build = (entries, cancel = () => false) => context.buildGreeneryGroup({entries},0,0,0,0,cancel);
    const plan = group => exhaust(createGroundCompositePlanSteps({receiver,
        records:group.userData.groundPaintOwners.flatMap(owner=>owner.records),
        limits:{records:64,vertices:8192,verticesPerRecord:8192,oversized:64}}));
    return {build,plan,receiver,recipes,maps,calls,context};
}

test('a cancelled road wait leaves reusable colours but all placement uses the latest receivers', async () => {
    const hidden = [], {context,receiver,plan} = harness(hidden);
    const index = {entries:[
        {type:'parking',rings:[square(10)],groundPaintEligible:true},
        {type:'forest',rings:[square(10,20)],groundPaintEligible:true},
    ]};
    const build = (source = index, lon = 0) => context.buildGreeneryGroup(source,0,0,0,lon,()=>false);
    const prepared = [], layouts = [], projections = [];
    let ready = false, roads = 1, cleaned = 0;
    Object.assign(context, {
        cleanRing:ring => { cleaned++; return ring; },
        *createDecorGroundPaintOwnerSteps(args) {
            const result = yield* createDecorGroundPaintOwnerSteps(args);
            prepared.push(result);
            return result;
        },
        waitForPublishedRoadFormation:async () => ready,
        getDecorRoadSurfaceIndex:() => roads,
        buildParkingLayouts:(_outer,_holes,_bounds,roadIndex) => { layouts.push(roadIndex); return []; },
        appendParkingLayoutsMarkings:out => out.push(0,0,0,1,0,0,1,0,1),
        parkingReceiverTriangles:() => {},
        *projectReceiverDetailSteps({isCurrent}) {
            assert.ok(isCurrent());
            projections.push(context.terrainReference.revision);
            return {positions:[],usage:{}};
        },
    });
    assert.equal(await build(), null);
    assert.ok(prepared.some(o => o.records[0].materialKey === 'decor-forest'),
        'land use beyond the first parking lot can prepare while roads are busy');
    assert.deepEqual(layouts, []);
    assert.deepEqual(projections, []);
    const firstPass = cleaned;
    assert.equal(await build(), null);
    assert.equal(cleaned, firstPass, 'another cancellation during the same wait skips the polygon loop');
    ready = true;
    const count = prepared.length;
    context.terrainReference.revision = 2;
    const group = await build();
    assert.equal(cleaned, firstPass, 'completed paint already holds the validated outer and hole rings');
    assert.equal(prepared.length, count, 'a new height generation keeps completed XZ work');
    assert.ok(group.userData.groundPaintOwners.every(o => prepared.includes(o)));
    assert.equal(plan(group).paintAt(22,5,receiver).materialKey,'decor-forest');
    hidden.push('landuse-forest','surface-edging');
    roads++;
    context.terrainReference.revision++;
    const changed = await build();
    assert.equal(plan(changed).paintAt(22,5,receiver),null);
    assert.deepEqual(layouts,[1,2]);
    assert.deepEqual(projections,[2,3]);
    hidden.length = 0;
    receiver.coverageRevision = '2';
    await build();
    assert.equal(prepared.length, 2 * count, 'coverage revision changes invalidate paint');
    await build(index, .001);
    assert.equal(prepared.length, 3 * count, 'a new clipping window starts empty');
    await build({...index}, .001);
    assert.equal(prepared.length, 4 * count, 'a new source index starts empty');
});

test('warm paint preserves holes, multiple edging chunks and live inspection filters', async () => {
    const hidden = [], {context,receiver,plan} = harness(hidden);
    const index = {entries:[{type:'paving',rings:[square(10),square(2,3)],groundPaintEligible:true}]};
    context.decorSurfaceEdgingPolygonsSteps = rings => decorSurfaceEdgingPolygonsSteps(rings,{segmentsPerStep:2});
    const build = (cancel = () => false) => context.buildGreeneryGroup(index,0,0,0,0,cancel);
    const first = await build();
    const owners = first.userData.groundPaintOwners;
    assert.equal(owners.length,5);
    context.cleanRing = context.ringSelfIntersects = () => { throw new Error('repeated ring work'); };
    assert.equal(await build(() => true),null,'cache hits still check cancellation');
    hidden.push('surface-edging');
    const filtered = await build();
    assert.equal(filtered.userData.groundPaintOwners.length,1);
    assert.equal(plan(filtered).paintAt(4,1,receiver),null);
    hidden.length = 0;
    const next = await build();
    assert.equal(next.userData.groundPaintOwners.length,owners.length);
    owners.forEach((owner,i) => assert.equal(next.userData.groundPaintOwners[i],owner));
    assert.equal(plan(next).paintAt(0,5,receiver).materialKey,'decor-edging');
});

test('production land-use adapter builds holed paint and edging without a drape or height samples', async () => {
    const f = harness();
    const group = await f.build([{type:'paving',rings:[square(10),square(2,3)],groundPaintEligible:true},
        {type:'forest',rings:[square(10,20)],groundPaintEligible:true}]);
    assert.equal(group.children.length,0,'colour contributes no mesh or collision geometry');
    assert.equal(group.userData.terrainLanduseMask,undefined);
    const plan = f.plan(group);
    assert.equal(plan.paintAt(2,5,f.receiver).materialKey,'decor-paving');
    assert.equal(plan.paintAt(4,1,f.receiver),null,'the mapped hole remains open');
    assert.equal(plan.paintAt(0,5,f.receiver).materialKey,'decor-edging');
    assert.equal(plan.paintAt(22,5,f.receiver).materialKey,'decor-forest');
    assert.deepEqual(f.calls,[['forest',1],['flowers',0]],'volumetric vegetation keeps its source polygons');
    const captured = captureGroundPaintStyles(f.recipes);
    assert.equal(captured.recipes.length,8);
    assert.equal(new Set(captured.recipes.map(r=>r.albedoMap?.key).filter(Boolean)).size,3,
        'only grass and soil are new; concrete is shared');
});

test('hidden land-use categories remove only their paint and keep source vegetation', async () => {
    const f = harness(['landuse-forest','surface-edging']);
    const group = await f.build([{type:'forest',rings:[square(10)],groundPaintEligible:true},
        {type:'paving',rings:[square(10,20)],groundPaintEligible:true}]);
    const plan = f.plan(group);
    assert.equal(plan.paintAt(5,5,f.receiver),null);
    assert.equal(plan.paintAt(20,5,f.receiver).materialKey,'decor-paving');
    assert.equal(plan.commands.some(r=>r.materialKey==='decor-edging'),false);
    assert.ok(group.userData.groundPaintLayerIds.includes('landuse-forest'),'the hidden category remains available to re-enable');
    assert.deepEqual(f.calls,[['forest',1],['flowers',0]]);
    assert.equal(await f.build([{type:'paving',rings:[square(10)],groundPaintEligible:true}],()=>true),null,
        'cancellation cannot hand off a partial source set');
});
