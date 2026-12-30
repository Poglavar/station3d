// Unit tests for the runtime baked-world replacement & orange-ghost resolver:
//   - finite [0, decisionLengthM] corridor matching (partial way replacement)
//   - <= 20° tangent + ref disambiguation (M603 vs crossing M202)
//   - ~2.5 m whole-piece rail superstructure splitting (leaving rail ballast ground intact)
//   - per-ring civil bore retirement, portal cap activation, cutout-split cap walls,
//     and co-bored siding displacement toggle
//   - whole-building collision ghosting vs deep-tunnel sparing

import test from 'node:test';
import assert from 'node:assert/strict';

import {
    createBakedTileCollision,
    decodeBakedCityTile,
    lonLatToTile,
    tileBoundsGeo,
} from '../core/baked-city-tile.js';
import { compileBakedCityTile } from '../core/baked-city-builder.js';
import { ProposalTrackImpactIndex } from '../core/proposal-track-impact.js';
import {
    compileReplacementDecisions,
    extractProjectRailClearanceSamples,
    matchPointTangentToDecisions,
    resolveBakedTileReplacements,
    splitPortalCapWallsAgainstCutouts,
} from '../core/baked-world-replacement.js';
import { geoToLocal } from '../core/math.js';

test('corridor matching enforces finite [0, decisionLengthM] overlap, <= 20 deg tangent, and ref equality', () => {
    const anchorLon = 14.46;
    const anchorLat = 45.322;
    const decisionLonStart = anchorLon;
    const decisionLonEnd = anchorLon + 0.002; // ~156 m east

    const decisions = compileReplacementDecisions({
        decisions: [{
            target: 'corridor:hz-m603',
            action: 'replace',
            ref: 'M603',
            mode: 'rail',
            polyline: [
                [decisionLonStart, anchorLat],
                [decisionLonEnd, anchorLat],
            ],
        }],
        anchorLon,
        anchorLat,
    });
    assert.equal(decisions.length, 1);

    // 1. Inside [0, decisionLengthM] with matching ref & parallel tangent -> MATCH
    const mid = geoToLocal(anchorLon + 0.001, anchorLat, anchorLon, anchorLat);
    assert.ok(matchPointTangentToDecisions(mid.x, mid.z, 1, 0, 'M603', decisions, { mode: 'rail' }));

    // 2. Upstream before decision start (collinear 0°!) -> REJECTED (prevents 1271239340 bleed!)
    const upstream = geoToLocal(anchorLon - 0.0005, anchorLat, anchorLon, anchorLat);
    assert.equal(matchPointTangentToDecisions(upstream.x, upstream.z, 1, 0, 'M603', decisions, { mode: 'rail' }), null);

    // 3. Different ref (M202 running parallel) -> REJECTED
    assert.equal(matchPointTangentToDecisions(mid.x, mid.z, 1, 0, 'M202', decisions, { mode: 'rail' }), null);

    // 4. Crossing at 35° (even without ref) -> REJECTED (> 20°)
    const rad35 = (35 * Math.PI) / 180;
    assert.equal(
        matchPointTangentToDecisions(mid.x, mid.z, Math.cos(rad35), Math.sin(rad35), '', decisions, { mode: 'rail' }),
        null,
    );

    // 5. Within 12° tangent and no way ref -> MATCH
    const rad12 = (12 * Math.PI) / 180;
    assert.ok(
        matchPointTangentToDecisions(mid.x, mid.z, Math.cos(rad12), Math.sin(rad12), '', decisions, { mode: 'rail' }),
    );
});

test('partial corridor replacement splits railSteel/railSleepers ~2.5m pieces while leaving upstream way and rail ground ballast intact', () => {
    const tile = lonLatToTile(14.46, 45.322, 16);
    const bounds = tileBoundsGeo(tile.z, tile.x, tile.y);
    const midLat = (bounds.south + bounds.north) * 0.5;
    const westLon = bounds.west + (bounds.east - bounds.west) * 0.15;
    const splitLon = bounds.west + (bounds.east - bounds.west) * 0.55;
    const eastLon = bounds.west + (bounds.east - bounds.west) * 0.85;

    const heights = new Float32Array(16).fill(20);
    const roads = [{
        type: 'Feature',
        properties: {
            osm_id: 1271239340,
            ref: 'M603',
            railway_type: 'rail',
            centerline_geometry: {
                type: 'LineString',
                coordinates: [[westLon, midLat], [eastLon, midLat]],
            },
        },
        geometry: {
            type: 'Polygon',
            coordinates: [[
                [westLon, midLat - 0.00003],
                [eastLon, midLat - 0.00003],
                [eastLon, midLat + 0.00003],
                [westLon, midLat + 0.00003],
                [westLon, midLat - 0.00003],
            ]],
        },
    }];

    const compiled = compileBakedCityTile({
        tile,
        elevationGrid: { width: 4, height: 4, bounds, heights },
        roads,
        gridSize: 17,
    });
    const decoded = decodeBakedCityTile(compiled.bytes);
    const anchorLon = decoded.originLon;
    const anchorLat = decoded.originLat;

    // Replace ONLY the eastern half [splitLon .. eastLon] of way 1271239340
    const decisions = compileReplacementDecisions({
        decisions: [{
            target: 'corridor:hz-m603',
            action: 'replace',
            ref: 'M603',
            mode: 'rail',
            polyline: [[splitLon, midLat], [eastLon, midLat]],
        }],
        anchorLon,
        anchorLat,
    });

    const result = resolveBakedTileReplacements({
        decoded,
        offsetX: 0,
        offsetZ: 0,
        anchorLon,
        anchorLat,
        compiledDecisions: decisions,
    });

    assert.equal(result.hasAnyChange, true);
    // Ground ballast (`rail`) must NEVER be retired or ghosted
    assert.equal(result.surfaceRetiredTris?.has('rail') || false, false);
    assert.equal(result.surfaceGhostTris?.has('rail') || false, false);

    // Both railSteel and railSleepers must have partial ghosting (roughly eastern half ghosted, western half intact!)
    for (const kind of ['railSteel', 'railSleepers']) {
        const mask = result.surfaceGhostTris?.get(kind);
        assert.ok(mask, `expected ghost mask for ${kind}`);
        let ghostCount = 0;
        let surviveCount = 0;
        for (let i = 0; i < mask.length; i += 1) {
            if (mask[i]) ghostCount += 1;
            else surviveCount += 1;
        }
        assert.ok(ghostCount > 0, `expected some ${kind} tris ghosted`);
        assert.ok(surviveCount > 0, `expected upstream ${kind} tris to survive intact`);
    }
});

test('co-bored tunnel retirement toggles cleanly between displacing siding and retaining existing bore, activating portal cap', () => {
    const tile = lonLatToTile(14.46, 45.322, 16);
    const bounds = tileBoundsGeo(tile.z, tile.x, tile.y);
    const midLon = (bounds.west + bounds.east) * 0.5;
    const midLat = (bounds.south + bounds.north) * 0.5;
    const dLon = (bounds.east - bounds.west) * 0.10;
    const dLat = (bounds.north - bounds.south) * 0.10;

    const width = 9;
    const height = 9;
    const heights = new Float32Array(width * height);
    for (let r = 0; r < height; r += 1) {
        const t = r / (height - 1);
        const h = t < 0.55 ? 34 : 34 - ((t - 0.55) / 0.45) * 24;
        for (let c = 0; c < width; c += 1) heights[r * width + c] = h;
    }

    const roads = [
        {
            type: 'Feature',
            properties: {
                osm_id: 171774034,
                ref: 'M603',
                railway_type: 'rail',
                centerline_geometry: { type: 'LineString', coordinates: [[midLon, midLat - dLat * 3.5], [midLon, midLat - dLat * 0.5]] },
            },
            geometry: { type: 'Polygon', coordinates: [[[midLon - dLon * 0.08, midLat - dLat * 3.5], [midLon + dLon * 0.08, midLat - dLat * 3.5], [midLon + dLon * 0.08, midLat - dLat * 0.5], [midLon - dLon * 0.08, midLat - dLat * 0.5], [midLon - dLon * 0.08, midLat - dLat * 3.5]]] },
        },
        {
            type: 'Feature',
            properties: {
                osm_id: 171835956,
                ref: 'M603',
                railway_type: 'rail',
                tunnel: 'yes',
                layer: -1,
                centerline_geometry: { type: 'LineString', coordinates: [[midLon, midLat - dLat * 0.5], [midLon, midLat + dLat * 3.5]] },
            },
            geometry: { type: 'Polygon', coordinates: [[[midLon - dLon * 0.08, midLat - dLat * 0.5], [midLon + dLon * 0.08, midLat - dLat * 0.5], [midLon + dLon * 0.08, midLat + dLat * 3.5], [midLon - dLon * 0.08, midLat + dLat * 3.5], [midLon - dLon * 0.08, midLat - dLat * 0.5]]] },
        },
        {
            type: 'Feature',
            properties: {
                osm_id: 990061662,
                railway_type: 'rail',
                tunnel: 'yes',
                layer: -1,
                centerline_geometry: { type: 'LineString', coordinates: [[midLon + dLon * 0.14, midLat - dLat * 0.5], [midLon + dLon * 0.14, midLat + dLat * 3.5]] },
            },
            geometry: { type: 'Polygon', coordinates: [[[midLon + dLon * 0.08, midLat - dLat * 0.5], [midLon + dLon * 0.20, midLat - dLat * 0.5], [midLon + dLon * 0.20, midLat + dLat * 3.5], [midLon + dLon * 0.08, midLat + dLat * 3.5], [midLon + dLon * 0.08, midLat - dLat * 0.5]]] },
        },
    ];

    const compiled = compileBakedCityTile({
        tile,
        elevationGrid: { width, height, bounds, heights },
        roads,
        gridSize: 33,
    });
    const decoded = decodeBakedCityTile(compiled.bytes);
    const decisions = compileReplacementDecisions({
        decisions: [{
            target: 'corridor:hz-m603',
            action: 'replace',
            ref: 'M603',
            mode: 'rail',
            polyline: [[midLon, midLat - dLat * 3.5], [midLon, midLat + dLat * 3.5]],
        }],
        anchorLon: decoded.originLon,
        anchorLat: decoded.originLat,
    });

    // Default: displaceCoBoredSiding = true -> retires shared bore, activates portal cap, reports co-bored siding
    const displaced = resolveBakedTileReplacements({
        decoded,
        offsetX: 0,
        offsetZ: 0,
        anchorLon: decoded.originLon,
        anchorLat: decoded.originLat,
        compiledDecisions: decisions,
        displaceCoBoredSiding: true,
    });
    assert.ok(displaced.coBoredDisplacements.length >= 1);
    assert.ok(displaced.coBoredDisplacements[0].displacedOsmIds.includes('990061662'));
    assert.ok(displaced.surfaceRetiredTris?.has('passage'), 'bore lining must retire cleanly (never alpha-ghosted)');
    assert.equal(displaced.surfaceGhostTris?.has('passage') || false, false, 'bore lining must never be alpha-ghosted');
    assert.ok(displaced.enabledPortalCaps?.some(v => v === 1), 'portal cap must activate when mouth ring retires');

    // Alternate: displaceCoBoredSiding = false -> retains shared bore civil lining while still reporting the conflict
    const retained = resolveBakedTileReplacements({
        decoded,
        offsetX: 0,
        offsetZ: 0,
        anchorLon: decoded.originLon,
        anchorLat: decoded.originLat,
        compiledDecisions: decisions,
        displaceCoBoredSiding: false,
    });
    assert.ok(retained.coBoredDisplacements.length >= 1);
    assert.equal(retained.coBoredDisplacements[0].displaced, false);
    assert.equal(retained.surfaceRetiredTris?.has('passage') || false, false, 'retained bore lining must stay intact');
    assert.equal(retained.enabledPortalCaps?.some(v => v === 1) || false, false, 'portal cap stays off when bore is retained');
});

test('whole-building collision ghosts at-grade hit buildings, disables their collision, and spares deep-tunnel buildings', () => {
    const tile = lonLatToTile(15.977, 45.813, 16);
    const bounds = tileBoundsGeo(tile.z, tile.x, tile.y);
    const midLon = (bounds.west + bounds.east) * 0.5;
    const midLat = (bounds.south + bounds.north) * 0.5;
    const dLon = (bounds.east - bounds.west) * 0.05;
    const dLat = (bounds.north - bounds.south) * 0.05;

    const heights = new Float32Array(16).fill(120);
    const geojsonBuildings = [
        {
            type: 'Feature',
            properties: { source: 'osm', object_id: 'hit-bldg', height: 14 },
            geometry: {
                type: 'Polygon',
                coordinates: [[
                    [midLon - dLon * 0.4, midLat - dLat * 0.4],
                    [midLon + dLon * 0.4, midLat - dLat * 0.4],
                    [midLon + dLon * 0.4, midLat + dLat * 0.4],
                    [midLon - dLon * 0.4, midLat + dLat * 0.4],
                    [midLon - dLon * 0.4, midLat - dLat * 0.4],
                ]],
            },
        },
        {
            type: 'Feature',
            properties: { source: 'osm', object_id: 'safe-bldg', height: 14 },
            geometry: {
                type: 'Polygon',
                coordinates: [[
                    [midLon + dLon * 3.0, midLat + dLat * 2.0],
                    [midLon + dLon * 3.8, midLat + dLat * 2.0],
                    [midLon + dLon * 3.8, midLat + dLat * 2.8],
                    [midLon + dLon * 3.0, midLat + dLat * 2.8],
                    [midLon + dLon * 3.0, midLat + dLat * 2.0],
                ]],
            },
        },
    ];

    const compiled = compileBakedCityTile({
        tile,
        elevationGrid: { width: 4, height: 4, bounds, heights },
        geojsonBuildings,
        gridSize: 17,
    });
    const decoded = decodeBakedCityTile(compiled.bytes);

    // Case 1: At-grade project track slicing directly through hit-bldg
    const surfaceTrack = {
        type: 'Feature',
        properties: { source: 'user', mode: 'rail', elevationMode: 'ground-relative' },
        geometry: {
            type: 'LineString',
            coordinates: [
                [midLon - dLon * 2, midLat, 0],
                [midLon + dLon * 2, midLat, 0],
            ],
        },
    };
    const impactSurface = new ProposalTrackImpactIndex({
        anchorLat: decoded.originLat,
        anchorLon: decoded.originLon,
        features: [surfaceTrack],
        halfWidthForFeature: () => 3.5,
        absoluteToSceneY: y => y,
    });
    const hitRes = resolveBakedTileReplacements({
        decoded,
        offsetX: 0,
        offsetZ: 0,
        anchorLon: decoded.originLon,
        anchorLat: decoded.originLat,
        proposalImpactIndex: impactSurface,
    });
    assert.equal(hitRes.ghostedBuildings.length, 1);
    assert.equal(hitRes.ghostedBuildings[0].id, 'osm:hit-bldg');

    const collision = createBakedTileCollision(decoded, 0, 0);
    collision.setCollisionMask(hitRes.collisionMask);
    const hitCenter = geoToLocal(midLon, midLat, decoded.originLon, decoded.originLat);
    assert.equal(collision.roofYAt(hitCenter.x, hitCenter.z, 200), null, 'ghosted building roof must be disabled');

    // Case 2: Deep bored tunnel (-14 m relative) passing underneath hit-bldg must spare it
    const deepTunnelTrack = {
        type: 'Feature',
        properties: { source: 'user', mode: 'rail' },
        geometry: {
            type: 'LineString',
            coordinates: [
                [midLon - dLon * 2, midLat, -14],
                [midLon + dLon * 2, midLat, -14],
            ],
        },
    };
    const impactDeep = new ProposalTrackImpactIndex({
        anchorLat: decoded.originLat,
        anchorLon: decoded.originLon,
        features: [deepTunnelTrack],
        halfWidthForFeature: () => 3.5,
        absoluteToSceneY: y => y,
    });
    const deepRes = resolveBakedTileReplacements({
        decoded,
        offsetX: 0,
        offsetZ: 0,
        anchorLon: decoded.originLon,
        anchorLat: decoded.originLat,
        proposalImpactIndex: impactDeep,
    });
    assert.equal(deepRes.ghostedBuildings.length, 0, 'deep bored tunnel must spare buildings overhead');
});

test('splitPortalCapWallsAgainstCutouts trims cap collision wall segments inside new project portal cutouts', () => {
    // 10 m wall from x = 0..10 at z = 5; cutout punches x = 3..7
    const rawWalls = new Float32Array([0, 5, 10, 5, 4, 14, 0, -1]);
    const kept = splitPortalCapWallsAgainstCutouts(rawWalls, 0, 0, (x) => x >= 3 && x <= 7);
    assert.equal(kept.length, 2, 'wall should split into left and right surviving shoulders');
    assert.ok(kept[0].bx <= 3.1 && kept[1].ax >= 6.9);
});

test('extractProjectRailClearanceSamples reads RailFormationModel.alignments (not section profiles)', () => {
    const formation = {
        alignments: [{
            samples: [
                { x: 10, z: 20, railY: 8.5 },
                { x: 30, z: 20, railY: 8.1 },
            ],
        }],
        profiles: [{ segments: [] }],
    };
    const runs = extractProjectRailClearanceSamples(formation);
    assert.equal(runs.length, 1);
    assert.deepEqual(runs[0].pts, [[10, 8.5, 20], [30, 8.1, 20]]);
});
