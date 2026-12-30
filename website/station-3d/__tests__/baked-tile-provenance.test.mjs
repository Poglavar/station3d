// Unit tests for S3P1 binary tile provenance, portal mouth caps, per-building
// collision walls (including shared row-house party-wall parity), and
// post-stitch ambient train route subtraction.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
    buildBakedTileSpatialIndex,
    createBakedTileCollision,
    decodeBakedCityTile,
    lonLatToTile,
    tileBoundsGeo,
} from '../core/baked-city-tile.js';
import { compileBakedCityTile } from '../core/baked-city-builder.js';
import {
    decodeBakedTileProvenance,
    encodeBakedTileProvenance,
} from '../core/baked-tile-provenance.js';
import {
    prepareSmoothedHeavyRailTracks,
    stitchRailRoutes,
    subtractReplacedRailRoutes,
} from '../core/baked-traffic-network.js';
import {
    exteriorSpawnPoint,
    resolveWalkAgainstBuildingWalls,
} from '../core/walk-building-collision.js';

function makeFlatTileInputs(lon = 15.977, lat = 45.813, zVal = 120) {
    const tile = lonLatToTile(lon, lat, 16);
    const bounds = tileBoundsGeo(tile.z, tile.x, tile.y);
    const width = 4;
    const height = 4;
    const heights = new Float32Array(width * height).fill(zVal);
    return { tile, bounds, elevationGrid: { width, height, bounds, heights } };
}

test('S3P1 provenance round-trips building features, railWays, tunnelBores, and portalCaps', () => {
    const tile = lonLatToTile(14.46, 45.322, 16);
    const bounds = tileBoundsGeo(tile.z, tile.x, tile.y);
    const midLon = (bounds.west + bounds.east) * 0.5;
    const midLat = (bounds.south + bounds.north) * 0.5;
    const dLon = (bounds.east - bounds.west) * 0.10;
    const dLat = (bounds.north - bounds.south) * 0.10;

    // Rising hillside from south (10 m) to north (35 m) so a north-running rail enters a real tunnel portal
    const width = 9;
    const height = 9;
    const heights = new Float32Array(width * height);
    for (let r = 0; r < height; r += 1) {
        const t = r / (height - 1); // r=0 is north (high), r=8 is south (low)
        const h = t < 0.55 ? 34 : 34 - ((t - 0.55) / 0.45) * 24;
        for (let c = 0; c < width; c += 1) heights[r * width + c] = h;
    }

    const roads = [
        // Open-air approach rail from south meeting the tunnel mouth at midLat
        {
            type: 'Feature',
            properties: {
                osm_id: 171774034,
                ref: 'M603',
                railway_type: 'rail',
                centerline_geometry: {
                    type: 'LineString',
                    coordinates: [
                        [midLon, midLat - dLat * 3.5],
                        [midLon, midLat - dLat * 0.5],
                    ],
                },
            },
            geometry: {
                type: 'Polygon',
                coordinates: [[
                    [midLon - dLon * 0.08, midLat - dLat * 3.5],
                    [midLon + dLon * 0.08, midLat - dLat * 3.5],
                    [midLon + dLon * 0.08, midLat - dLat * 0.5],
                    [midLon - dLon * 0.08, midLat - dLat * 0.5],
                    [midLon - dLon * 0.08, midLat - dLat * 3.5],
                ]],
            },
        },
        // Mainline tunnel way entering hillside
        {
            type: 'Feature',
            properties: {
                osm_id: 171835956,
                ref: 'M603',
                railway_type: 'rail',
                tunnel: 'yes',
                layer: -1,
                centerline_geometry: {
                    type: 'LineString',
                    coordinates: [
                        [midLon, midLat - dLat * 0.5],
                        [midLon, midLat + dLat * 3.5],
                    ],
                },
            },
            geometry: {
                type: 'Polygon',
                coordinates: [[
                    [midLon - dLon * 0.08, midLat - dLat * 0.5],
                    [midLon + dLon * 0.08, midLat - dLat * 0.5],
                    [midLon + dLon * 0.08, midLat + dLat * 3.5],
                    [midLon - dLon * 0.08, midLat + dLat * 3.5],
                    [midLon - dLon * 0.08, midLat - dLat * 0.5],
                ]],
            },
        },
        // Co-bored parallel siding sharing the same tunnel vault
        {
            type: 'Feature',
            properties: {
                osm_id: 990061662,
                railway_type: 'rail',
                tunnel: 'yes',
                layer: -1,
                centerline_geometry: {
                    type: 'LineString',
                    coordinates: [
                        [midLon + dLon * 0.14, midLat - dLat * 0.5],
                        [midLon + dLon * 0.14, midLat + dLat * 3.5],
                    ],
                },
            },
            geometry: {
                type: 'Polygon',
                coordinates: [[
                    [midLon + dLon * 0.08, midLat - dLat * 0.5],
                    [midLon + dLon * 0.20, midLat - dLat * 0.5],
                    [midLon + dLon * 0.20, midLat + dLat * 3.5],
                    [midLon + dLon * 0.08, midLat + dLat * 3.5],
                    [midLon + dLon * 0.08, midLat - dLat * 0.5],
                ]],
            },
        },
    ];

    const compiled = compileBakedCityTile({
        tile,
        elevationGrid: { width, height, bounds, heights },
        roads,
        gridSize: 33,
    });

    const decoded = decodeBakedCityTile(compiled.bytes);
    assert.ok(decoded.provenance, 'expected decoded S3P1 provenance');
    assert.equal(decodeBakedCityTile(compiled.bytes, { decodeProvenance: false }).provenance, null);

    // 1. Both open-air M603 and tunnel M603 + co-bored siding 990061662 are recorded in railWays
    const railWays = decoded.provenance.railWays;
    assert.ok(railWays.some(rw => rw.osmId === '171774034' && rw.ref === 'M603' && !rw.inTunnel),
        'expected open-air M603 way in provenance.railWays');
    assert.ok(railWays.some(rw => rw.osmId === '171835956' && rw.ref === 'M603' && rw.inTunnel),
        'expected tunnel M603 way in provenance.railWays');
    assert.ok(railWays.some(rw => rw.osmId === '990061662' && rw.inTunnel),
        'expected co-bored siding 990061662 in provenance.railWays');

    // 2. Shared tunnel bore records both member tracks and per-ring civil spans + portal cap
    assert.ok(decoded.provenance.tunnelBores.length >= 1, 'expected at least 1 engineered tunnel bore');
    const bore = decoded.provenance.tunnelBores[0];
    assert.equal(bore.category, 'rail');
    assert.ok(bore.members.some(m => m.osmId === '171835956' && m.ref === 'M603'));
    assert.ok(bore.members.some(m => m.osmId === '990061662'));
    assert.ok(bore.rings.length >= 4, `expected per-ring bore metadata, got ${bore.rings.length}`);
    assert.ok(bore.rings.some(r => r.spans.some(s => s.kind === 'passage')), 'expected vault lining spans');
    assert.ok(bore.rings.some(r => r.spans.some(s => s.kind === 'bridgeDeck')), 'expected tunnel floor spans');
    assert.ok(bore.rings.some(r => r.wallCount > 0), 'expected interior tunnel collision walls');

    // 3. Portal cap captures excluded ground tris & headwall span, and activates dynamically in collision
    const capIdx = bore.startPortalCapIndex >= 0 ? bore.startPortalCapIndex : bore.endPortalCapIndex;
    assert.ok(capIdx >= 0, 'expected bore linked to a portalCap');
    const cap = decoded.provenance.portalCaps[capIdx];
    assert.ok(cap, 'expected portalCap record');
    assert.ok(cap.headwallIndexCount > 0, 'expected concrete portal headwall span recorded');
    assert.ok(cap.groundIndexCount > 0, 'expected excluded portal-mouth ground tris captured in cap');

    // Verify collision mask enables the portal cap ground support in O(1) without rebuilding spatialIndex
    decoded.spatialIndex = buildBakedTileSpatialIndex(decoded);
    const collision = createBakedTileCollision(decoded, 0, 0);
    // Probe 2 m inside the carved portal mouth along its centerline
    const px = cap.x + cap.ux * 2.0;
    const pz = cap.z + cap.uz * 2.0;

    const beforeCapY = collision.groundYAt(px, pz);
    assert.equal(beforeCapY, null, 'open portal mouth should have no ground surface before cap activation');

    const enabledPortalCaps = new Uint8Array(decoded.provenance.portalCaps.length);
    enabledPortalCaps[capIdx] = 1;
    collision.setCollisionMask({ enabledPortalCaps });
    const afterCapY = collision.groundYAt(px, pz);
    assert.ok(Number.isFinite(afterCapY), `expected portal cap ground height after activation, got ${afterCapY}`);
});

test('per-building wall extraction preserves row-house party-wall parity and surgical building disablement', () => {
    const { tile, bounds, elevationGrid } = makeFlatTileInputs();
    const midLon = (bounds.west + bounds.east) * 0.5;
    const midLat = (bounds.south + bounds.north) * 0.5;
    const dLon = (bounds.east - bounds.west) * 0.04;
    const dLat = (bounds.north - bounds.south) * 0.04;

    // Two adjacent row houses sharing an exact party wall at x = midLon
    const geojsonBuildings = [
        {
            type: 'Feature',
            properties: { source: 'osm', object_id: 'row-A', height: 12 },
            geometry: {
                type: 'Polygon',
                coordinates: [[
                    [midLon - dLon, midLat - dLat],
                    [midLon, midLat - dLat],
                    [midLon, midLat + dLat],
                    [midLon - dLon, midLat + dLat],
                    [midLon - dLon, midLat - dLat],
                ]],
            },
        },
        {
            type: 'Feature',
            properties: { source: 'osm', object_id: 'row-B', height: 16 },
            geometry: {
                type: 'Polygon',
                coordinates: [[
                    [midLon, midLat - dLat],
                    [midLon + dLon, midLat - dLat],
                    [midLon + dLon, midLat + dLat],
                    [midLon, midLat + dLat],
                    [midLon, midLat - dLat],
                ]],
            },
        },
    ];

    const compiled = compileBakedCityTile({
        tile,
        elevationGrid,
        geojsonBuildings,
        gridSize: 17,
    });
    const decoded = decodeBakedCityTile(compiled.bytes);
    const bFeats = decoded.provenance?.buildingFeatures || [];
    assert.equal(bFeats.length, 2);

    const featA = bFeats.find(f => f.id === 'osm:row-A');
    const featB = bFeats.find(f => f.id === 'osm:row-B');
    assert.ok(featA && featB);
    assert.equal(featA.wallCount, 4, 'Building A should keep all 4 walls including its own party wall');
    assert.equal(featB.wallCount, 4, 'Building B should keep all 4 walls including its own party wall');

    const collision = createBakedTileCollision(decoded, 0, 0);
    const centerAx = (featA.minX + featA.maxX) * 0.5;
    const centerAz = (featA.minZ + featA.maxZ) * 0.5;
    const centerBx = (featB.minX + featB.maxX) * 0.5;
    const centerBz = (featB.minZ + featB.maxZ) * 0.5;

    // 1. Even/odd ray parity with doubled party walls:
    //    Inside Building A must be detected as indoors and relocated cleanly outside BOTH A and B.
    const allWalls = collision.wallsNear(centerAx, centerAz, 60, { minY: 118, maxY: 140 }, 'row');
    const escaped = exteriorSpawnPoint(centerAx, centerAz, allWalls, { feetY: 120 });
    assert.ok(escaped, 'expected accidental spawn inside row-A to relocate outdoors');
    const insideA = escaped.x > featA.minX && escaped.x < featA.maxX && escaped.z > featA.minZ && escaped.z < featA.maxZ;
    const insideB = escaped.x > featB.minX && escaped.x < featB.maxX && escaped.z > featB.minZ && escaped.z < featB.maxZ;
    assert.equal(insideA || insideB, false, 'escaped spawn must land strictly outside both row houses');

    //    Outside west of Building A must stay outdoors (null relocation)
    const outsideX = featA.minX - 6;
    const outsideResp = exteriorSpawnPoint(outsideX, centerAz, allWalls, { feetY: 120 });
    assert.equal(outsideResp, null, 'walker already outside row houses must not be relocated');

    // 2. Disable ONLY Building B via collision mask:
    //    - Building B roof disappears while Building A roof remains solid.
    //    - Walking from demolished Building B westward into surviving Building A is still blocked by A's party wall!
    const disabledBuildingTris = new Uint8Array(decoded.buildings.indices.length / 3);
    for (let i = featB.firstIndex; i < featB.firstIndex + featB.indexCount; i += 3) {
        disabledBuildingTris[i / 3] = 1;
    }
    const disabledWalls = new Uint8Array(collision.wallCount);
    for (let w = featB.wallStart; w < featB.wallStart + featB.wallCount; w += 1) {
        disabledWalls[w] = 1;
    }
    collision.setCollisionMask({ disabledBuildingTris, disabledWalls });

    assert.equal(collision.roofYAt(centerBx, centerBz, 200), null, 'demolished Building B roof must be disabled');
    assert.ok(Number.isFinite(collision.roofYAt(centerAx, centerAz, 200)), 'surviving Building A roof must stay solid');

    const activeWalls = collision.wallsNear(centerBx, centerBz, 60, { minY: 118, maxY: 140 }, 'row');
    const walkIntoA = resolveWalkAgainstBuildingWalls(centerBx, centerBz, centerAx, centerAz, 120, activeWalls);
    assert.equal(walkIntoA.blocked, true, 'surviving Building A party wall must block walking from demolished B into A');
    assert.ok(walkIntoA.x >= featA.maxX + 0.30, `walker must stay outside Building A party wall (${walkIntoA.x} vs ${featA.maxX})`);
});

test('prepareSmoothedHeavyRailTracks preserves per-way pieces across degree-2 stitching', () => {
    const tracks = prepareSmoothedHeavyRailTracks([
        { osmId: '1271239340', ref: 'M603', gaugeM: 1.435, line: [[0, 0], [50, 0], [100, 0]] },
        { osmId: '171774034', ref: 'M603', gaugeM: 1.435, line: [[100, 0], [140, 20], [180, 50]] },
    ]);
    assert.equal(tracks.length, 1);
    assert.equal(tracks[0].pieces.length, 2);
    assert.equal(tracks[0].pieces[0].osmId, '1271239340');
    assert.equal(tracks[0].pieces[1].osmId, '171774034');
    // Join vertex is shared exactly so there is zero gap between smoothed pieces
    const endA = tracks[0].pieces[0].line[tracks[0].pieces[0].line.length - 1];
    const startB = tracks[0].pieces[1].line[0];
    assert.deepEqual(endA, startB);
});

test('subtractReplacedRailRoutes splits stitched routes around replaced intervals while preserving surviving runs', () => {
    const stitched = stitchRailRoutes([
        { osmId: '10', ref: 'M603', tunnel: false, bridge: false, pts: [[14.450, 45.320], [14.452, 45.320]] },
        { osmId: '20', ref: 'M603', tunnel: true, bridge: false, pts: [[14.452, 45.320], [14.455, 45.320]] },
        { osmId: '30', ref: 'M603', tunnel: false, bridge: false, pts: [[14.455, 45.320], [14.458, 45.320]] },
    ]);
    assert.equal(stitched.length, 1);
    assert.equal(stitched[0].segOsmIds.length, 3);

    const remaining = subtractReplacedRailRoutes(stitched, {
        isSegmentReplaced: (_a, _b, meta) => meta.osmId === '20',
        minRemainingLengthM: 40,
    });
    assert.equal(remaining.length, 2, 'expected upstream and downstream surviving stretches');
    assert.ok(remaining.every(r => !r.segOsmIds.includes('20')));
    assert.ok(remaining.every(r => r.tunnelFlags.every(f => f === 0)));
});

test('encodeBakedTileProvenance / decodeBakedTileProvenance handles empty provenance cleanly', () => {
    assert.equal(encodeBakedTileProvenance({ buildingFeatures: [], railWays: [], tunnelBores: [], portalCaps: [] }), null);
    assert.equal(decodeBakedTileProvenance(new Uint8Array(0)), null);
});

test('a tile fitted to the session anchor carries its replacement record with it', () => {
    const { tile, bounds, elevationGrid } = makeFlatTileInputs();
    const lat = (bounds.north + bounds.south) / 2;
    const rail = {
        type: 'Feature',
        properties: { osm_id: 77, railway_type: 'rail', railway: 'rail' },
        geometry: { type: 'LineString', coordinates: [[bounds.west + 0.0005, lat], [bounds.east - 0.0005, lat]] },
    };
    const { bytes } = compileBakedCityTile({ tile, elevationGrid, roads: [rail], gridSize: 9 });
    const own = decodeBakedCityTile(bytes);
    const fitted = decodeBakedCityTile(bytes, { anchorLat: lat - 0.05, anchorLon: bounds.west });
    const scaleX = fitted.spanX / own.spanX;
    assert.ok(Math.abs(scaleX - 1) > 1e-4, 'the anchor is far enough to matter');
    const [before, after] = [own, fitted].map(decoded => decoded.provenance.railWays[0].polyline);
    assert.ok(before.length >= 4);
    for (let i = 0; i < before.length; i += 2) assert.ok(Math.abs(after[i] - before[i] * scaleX) < 1e-3);
});
