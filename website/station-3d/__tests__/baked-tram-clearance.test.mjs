// Ensures baked tramBed and railSteel always win over square paving / sidewalk / terrain,
// both at compile time (compileBakedCityTile) and when repairing already-baked tiles at load time.
import assert from 'node:assert/strict';
import test from 'node:test';
import {
    buildSurfaceTriQuery,
    conformTramSurfacesToGround,
    decodeBakedCityTile,
    tileBoundsGeo,
    tileLocalFrame,
    TRAM_BED_CLEARANCE_M,
    TRAM_RAIL_BASE_CLEARANCE_M,
    TRAM_RAIL_TOP_CLEARANCE_M,
} from '../core/baked-city-tile.js';
import { compileBakedCityTile } from '../core/baked-city-builder.js';

function makeQuadSurface(kind, x0, z0, x1, z1, y00, y10, y11, y01) {
    return {
        kind,
        positions: Float32Array.from([
            x0, y00, z0,
            x1, y10, z0,
            x1, y11, z1,
            x0, y01, z1,
        ]),
        normals: Float32Array.from([0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0]),
        indices: Uint32Array.from([0, 2, 1, 0, 3, 2]),
    };
}

function makeRailBox(x0, z0, x1, z1, yBase, railH = 0.032) {
    const yTop = yBase + railH;
    const w = 0.036;
    const positions = Float32Array.from([
        // Top face (2 tris)
        x0, yTop, z0 - w, x0, yTop, z0 + w, x1, yTop, z1 + w,
        x0, yTop, z0 - w, x1, yTop, z1 + w, x1, yTop, z1 - w,
        // North side (2 tris)
        x0, yBase, z0 - w, x1, yBase, z1 - w, x1, yTop, z1 - w,
        x0, yBase, z0 - w, x1, yTop, z1 - w, x0, yTop, z0 - w,
        // South side (2 tris)
        x0, yBase, z0 + w, x0, yTop, z0 + w, x1, yTop, z1 + w,
        x0, yBase, z0 + w, x1, yTop, z1 + w, x1, yBase, z1 + w,
    ]);
    const indices = Uint32Array.from(Array.from({ length: 18 }, (_, i) => i));
    return { kind: 'railSteel', positions, normals: new Float32Array(positions.length), indices };
}

test('conformTramSurfacesToGround lifts submerged tramBed and railSteel cleanly above square paving', () => {
    // Reproduces a coarse 40 m sidewalk triangle sitting 7.5 cm above analytical tram height.
    const sidewalk = makeQuadSurface('sidewalk', 0, 0, 40, 40, 122.10, 122.10, 122.10, 122.10);
    const tramBed = makeQuadSurface('tramBed', 10, 18, 30, 20.1, 122.025, 122.025, 122.025, 122.025);
    const railSteel = makeRailBox(10, 19.0, 30, 19.0, 122.028, 0.032);

    const changed = conformTramSurfacesToGround({
        surfaces: [sidewalk, tramBed, railSteel],
        spanX: 40,
        spanZ: 40,
    });
    assert.equal(changed, true);

    for (let i = 1; i < tramBed.positions.length; i += 3) {
        assert.ok(
            tramBed.positions[i] >= 122.10 + TRAM_BED_CLEARANCE_M - 1e-4,
            `tramBed vertex y=${tramBed.positions[i]} should clear sidewalk + ${TRAM_BED_CLEARANCE_M}`,
        );
    }

    // Top face vertices (indices 0..5) must clear sidewalk + railTopClearanceM and stay proud of tramBed.
    for (let v = 0; v < 6; v += 1) {
        const yTop = railSteel.positions[v * 3 + 1];
        assert.ok(
            yTop >= 122.10 + TRAM_RAIL_TOP_CLEARANCE_M - 1e-4,
            `rail top y=${yTop} should clear sidewalk + ${TRAM_RAIL_TOP_CLEARANCE_M}`,
        );
    }
    // Side face bottom vertices (indices 6, 7, 9, 12, 15, 17) must clear sidewalk + railBaseClearanceM
    // while keeping full 3.2 cm rail profile height below top vertices.
    const yBase = railSteel.positions[6 * 3 + 1];
    const yTop = railSteel.positions[0 * 3 + 1];
    assert.ok(yBase >= 122.10 + TRAM_RAIL_BASE_CLEARANCE_M - 1e-4);
    assert.ok(yTop - yBase >= 0.031, `rail profile height preserved (${yTop - yBase})`);
});

test('conformTramSurfacesToGround lifts tramBed over convex sidewalk ridges crossing quad midpoints', () => {
    // Two sidewalk triangles forming a convex ridge at x = 20 (+0.08 m higher than x = 10 and x = 30).
    const sidewalk = {
        kind: 'sidewalk',
        positions: Float32Array.from([
            0, 100.00, 0,
            20, 100.08, 0,
            40, 100.00, 0,
            0, 100.00, 40,
            20, 100.08, 40,
            40, 100.00, 40,
        ]),
        normals: new Float32Array(18),
        indices: Uint32Array.from([
            0, 3, 1, 1, 3, 4,
            1, 4, 2, 2, 4, 5,
        ]),
    };
    // Single tramBed quad spanning across the ridge from x = 18 to x = 22.
    const tramBed = makeQuadSurface('tramBed', 18, 19, 22, 21, 100.097, 100.097, 100.097, 100.097);
    const railSteel = makeRailBox(18, 20, 22, 20, 100.100, 0.032);

    conformTramSurfacesToGround({
        surfaces: [sidewalk, tramBed, railSteel],
        spanX: 40,
        spanZ: 40,
    });

    // At the ridge midpoint x = 20, sidewalk is 100.08 -> tramBed must be >= 100.105 everywhere on the quad.
    const bedY = (tramBed.positions[1] + tramBed.positions[4]) * 0.5;
    assert.ok(bedY >= 100.08 + TRAM_BED_CLEARANCE_M - 1e-4, `ridge midpoint tramBed y=${bedY} should clear 100.105`);
    const railTopY = railSteel.positions[1];
    assert.ok(railTopY >= bedY + 0.034, `rail top y=${railTopY} should stay >= 3.5 cm above lifted tramBed ${bedY}`);
});

test('conformTramSurfacesToGround leaves bridge rails, tunnel rails, heavy rail, and raised platforms untouched', () => {
    const sidewalk = makeQuadSurface('sidewalk', 0, 0, 40, 40, 100.0, 100.0, 100.0, 100.0);
    // Raised boarding platform (+0.23 m) overlapping the edge must NOT lift tramBed onto the platform.
    const platform = makeQuadSurface('platform', 10, 18, 30, 22, 100.23, 100.23, 100.23, 100.23);
    const tramBed = makeQuadSurface('tramBed', 10, 19, 30, 21, 100.025, 100.025, 100.025, 100.025);
    // Bridge rail (+6 m), tunnel rail (-6 m), and healthy heavy rail (+0.085 m top)
    const bridgeRail = makeRailBox(10, 10, 30, 10, 106.0, 0.032);
    const tunnelRail = makeRailBox(10, 30, 30, 30, 94.0, 0.032);
    const heavyRail = makeRailBox(10, 5, 30, 5, 100.040, 0.045);

    const railPositions = Float32Array.from([
        ...bridgeRail.positions,
        ...tunnelRail.positions,
        ...heavyRail.positions,
    ]);
    const railIndices = Uint32Array.from(Array.from({ length: railPositions.length / 3 }, (_, i) => i));
    const railSteel = { kind: 'railSteel', positions: railPositions, normals: new Float32Array(railPositions.length), indices: railIndices };

    const changed = conformTramSurfacesToGround({
        surfaces: [sidewalk, platform, tramBed, railSteel],
        spanX: 40,
        spanZ: 40,
    });
    assert.equal(changed, false);
    assert.equal(tramBed.positions[1], Math.fround(100.025));
    assert.equal(railSteel.positions[1], Math.fround(106.032));
    assert.equal(railSteel.positions[18 * 3 + 1], Math.fround(94.032));
    assert.equal(railSteel.positions[36 * 3 + 1], Math.fround(100.085));
});

test('compileBakedCityTile keeps tramBed, sloped junction patches, and railSteel cleanly above square paving after S3T1 quantization', () => {
    const tile = { z: 16, x: 35677, y: 23493 };
    const bounds = tileBoundsGeo(tile.z, tile.x, tile.y);
    const frame = tileLocalFrame(tile.z, tile.x, tile.y);
    const lonAt = u => bounds.west + u * (bounds.east - bounds.west);
    const latAt = v => bounds.north - v * (bounds.north - bounds.south);

    // Gentle north-to-south slope (~2.5%) plus a subtle 10 cm trough along the south plaza edge
    // (small enough to remain within the adaptive terrain quadtree flatErrorM = 0.20 m).
    const gridW = 33;
    const gridH = 33;
    const heights = new Float32Array(gridW * gridH);
    for (let r = 0; r < gridH; r += 1) {
        const v = r / (gridH - 1);
        for (let c = 0; c < gridW; c += 1) {
            const slope = 123.5 - v * 2.5;
            const trough = -0.10 * Math.exp(-(((v - 0.55) / 0.06) ** 2));
            heights[r * gridW + c] = slope + trough;
        }
    }
    const elevationGrid = { width: gridW, height: gridH, bounds, heights };

    // Large paved square polygon covering the middle of the tile.
    const squareDecor = [{
        type: 'Feature',
        properties: { t: 'paving' },
        geometry: {
            type: 'Polygon',
            coordinates: [[
                [lonAt(0.12), latAt(0.20)],
                [lonAt(0.88), latAt(0.20)],
                [lonAt(0.88), latAt(0.82)],
                [lonAt(0.12), latAt(0.82)],
                [lonAt(0.12), latAt(0.20)],
            ]],
        },
    }];

    // East-west tram track plus a branching switch track on the sloped square.
    const tramRoads = [
        {
            type: 'Feature',
            properties: { osm_id: 9001, railway_type: 'tram', gauge: '1000' },
            geometry: {
                type: 'LineString',
                coordinates: [
                    [lonAt(0.18), latAt(0.55)],
                    [lonAt(0.50), latAt(0.55)],
                    [lonAt(0.82), latAt(0.55)],
                ],
            },
        },
        {
            type: 'Feature',
            properties: { osm_id: 9002, railway_type: 'tram', gauge: '1000' },
            geometry: {
                type: 'LineString',
                coordinates: [
                    [lonAt(0.50), latAt(0.55)],
                    [lonAt(0.68), latAt(0.75)],
                ],
            },
        },
    ];

    const compiled = compileBakedCityTile({
        tile,
        elevationGrid,
        roads: tramRoads,
        decor: squareDecor,
    });
    const decoded = decodeBakedCityTile(compiled.bytes);

    const sidewalk = decoded.surfaces.find(s => s.kind === 'sidewalk');
    const tramBed = decoded.surfaces.find(s => s.kind === 'tramBed');
    const railSteel = decoded.surfaces.find(s => s.kind === 'railSteel');
    assert.ok(sidewalk && tramBed && railSteel, 'tile should contain sidewalk, tramBed, and railSteel');

    const groundQuery = buildSurfaceTriQuery(
        [{ pos: sidewalk.positions, idx: sidewalk.indices }],
        frame.spanX,
        frame.spanZ,
    );

    let checkedBedSamples = 0;
    for (let t = 0; t + 2 < tramBed.indices.length; t += 3) {
        const i0 = tramBed.indices[t] * 3;
        const i1 = tramBed.indices[t + 1] * 3;
        const i2 = tramBed.indices[t + 2] * 3;
        const samples = [
            [tramBed.positions[i0], tramBed.positions[i0 + 1], tramBed.positions[i0 + 2]],
            [tramBed.positions[i1], tramBed.positions[i1 + 1], tramBed.positions[i1 + 2]],
            [tramBed.positions[i2], tramBed.positions[i2 + 1], tramBed.positions[i2 + 2]],
            [
                (tramBed.positions[i0] + tramBed.positions[i1] + tramBed.positions[i2]) / 3,
                (tramBed.positions[i0 + 1] + tramBed.positions[i1 + 1] + tramBed.positions[i2 + 1]) / 3,
                (tramBed.positions[i0 + 2] + tramBed.positions[i1 + 2] + tramBed.positions[i2 + 2]) / 3,
            ],
        ];
        for (const [x, y, z] of samples) {
            const gY = groundQuery.maxYAt(x, z);
            if (gY === null) continue;
            checkedBedSamples += 1;
            // Allow 1 cm worst-case S3T1 quantization rounding, still strictly >= +1.4 cm above sidewalk.
            assert.ok(
                y >= gY + 0.014,
                `tramBed sample at (${x.toFixed(2)}, ${z.toFixed(2)}) y=${y.toFixed(4)} fell too close to sidewalk y=${gY.toFixed(4)}`,
            );
        }
    }
    assert.ok(checkedBedSamples > 40, `expected many tramBed samples over square, got ${checkedBedSamples}`);

    let checkedRailTops = 0;
    for (let t = 0; t + 2 < railSteel.indices.length; t += 3) {
        const i0 = railSteel.indices[t] * 3;
        const i1 = railSteel.indices[t + 1] * 3;
        const i2 = railSteel.indices[t + 2] * 3;
        const ax = railSteel.positions[i0]; const ay = railSteel.positions[i0 + 1]; const az = railSteel.positions[i0 + 2];
        const bx = railSteel.positions[i1]; const by = railSteel.positions[i1 + 1]; const bz = railSteel.positions[i1 + 2];
        const cx = railSteel.positions[i2]; const cy = railSteel.positions[i2 + 1]; const cz = railSteel.positions[i2 + 2];
        const nx = (by - ay) * (cz - az) - (bz - az) * (cy - ay);
        const ny = (bz - az) * (cx - ax) - (bx - ax) * (cz - az);
        const nz = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
        const len = Math.hypot(nx, ny, nz);
        if (!(len > 1e-7) || Math.abs(ny) / len <= 0.5) continue;
        const mx = (ax + bx + cx) / 3;
        const my = (ay + by + cy) / 3;
        const mz = (az + bz + cz) / 3;
        const gY = groundQuery.maxYAt(mx, mz);
        if (gY === null) continue;
        checkedRailTops += 1;
        assert.ok(
            my >= gY + 0.048,
            `railSteel top at (${mx.toFixed(2)}, ${mz.toFixed(2)}) y=${my.toFixed(4)} fell too close to sidewalk y=${gY.toFixed(4)}`,
        );
    }
    assert.ok(checkedRailTops > 20, `expected many railSteel top triangles over square, got ${checkedRailTops}`);
});
