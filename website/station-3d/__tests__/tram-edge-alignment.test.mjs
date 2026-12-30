import test from 'node:test';
import assert from 'node:assert/strict';

const { alignTramPaths } = await import('../core/tram-edge-alignment.js');
const { projectNetworkPaths } = await import('../world/baked-city-life.js');

const LAT = 45.77, LON = 16.005;
const lonLat = ([x, z]) => [LON + x / (111320 * Math.cos(LAT * Math.PI / 180)), LAT - z / 111320];
const network = tracks => projectNetworkPaths(tracks.map(({ at, ...rest }) => ({ coords: at.map(lonLat), ...rest })), LON, LAT, { minLenM: 2 });
const line = (at, properties = {}) => ({
    type: 'Feature',
    properties: { trackType: 'g1000', trackCount: 2, elevationMode: 'absolute', ...properties },
    geometry: { type: 'LineString', coordinates: at.map(lonLat) },
});
const align = (paths, features) => alignTramPaths(paths, features, { anchorLon: LON, anchorLat: LAT });
// How far a path is from x = 0 at this z; the lines in these tests run north and south.
const xAt = (path, z) => {
    for (let i = 1; i < path.cum.length; i += 1) {
        const [x0, z0, x1, z1] = path.pts.slice(i * 2 - 2, i * 2 + 2);
        if (Math.min(z0, z1) <= z && Math.max(z0, z1) >= z && z0 !== z1) return x0 + (x1 - x0) * (z - z0) / (z1 - z0);
    }
    return NaN;
};
const close = (actual, wanted, m = 0.03) => assert.ok(Math.abs(actual - wanted) < m, `${actual} is not ${wanted}`);

// As in Sarajevska: the map has the tracks 4.5 m apart, the project lays them 2.8 m apart.
const mapped = [
    { at: [[2.4, 400], [2.4, -400]] },     // northbound, on the right
    { at: [[-2.1, -400], [-2.1, 400]] },   // southbound
];

test('city trams ride the rails that a project lays along their street', () => {
    const [north, south] = align(network(mapped), [line([[0, -300], [0, 300]])]);
    for (const z of [-200, 0, 137, 250]) {
        close(xAt(north, z), 1.4);
        close(xAt(south, z), -1.4);
    }
    // Beyond the project's end they are on the city's rails again, without a jolt.
    close(xAt(north, 330), 2.4);
    close(xAt(south, -350), -2.1);
    for (let z = -330; z < 330; z += 4) {
        assert.ok(Math.abs(xAt(north, z + 4) - xAt(north, z)) < 0.25, `jolt at ${z}`);
    }
});

test('the project direction does not matter, and one track or another gauge is left alone', () => {
    const [north] = align(network(mapped), [line([[0, 300], [0, -300]])]);
    close(xAt(north, 0), 1.4);
    for (const properties of [{ trackCount: 1 }, { trackType: 'g1435' }]) {
        const [same] = align(network(mapped), [line([[0, -300], [0, 300]], properties)]);
        close(xAt(same, 0), 2.4);
    }
});

test('a project under or over the street does not pull the trams along', () => {
    const chainages = { railSourceChainagesM: [0, 300, 600] };
    const at = [[0, -300], [0, 0], [0, 300]];
    const [north] = align(network(mapped), [line(at, { ...chainages, railCivilRuns: [{ fromM: 0, toM: 300, regime: 'tunnel' }] })]);
    close(xAt(north, -150), 2.4);
    close(xAt(north, 150), 1.4);
    const high = line(at, { elevationMode: 'ground-relative' });
    high.geometry.coordinates = high.geometry.coordinates.map(([lon, lat]) => [lon, lat, 10]);
    close(xAt(align(network(mapped), [high])[0], 0), 2.4);
});

test('a street that crosses, and a parallel line further off, keep their tracks', () => {
    const [across, beside] = align(network([
        { at: [[-200, 5], [200, 5]] },
        { at: [[8, 400], [8, -400]] },
    ]), [line([[0, -300], [0, 300]])]);
    assert.ok(Array.from(across.cum, (_, i) => across.pts[i * 2 + 1]).every(z => Math.abs(z - 5) < 0.05));
    close(xAt(beside, 0), 8);
});

test('paths that meet still meet, and stops and flags keep their place', () => {
    const paths = align(network([
        { at: [[2.4, 200], [2.4, 0]], next: [1, 2], stops: [150], tunnelFlags: [0, 1] },
        { at: [[2.4, 0], [2.4, -200]] },
        { at: [[2.4, 0], [4, -15], [12, -30], [40, -40]] },
    ]), [line([[0, -300], [0, 300]])]);
    const end = paths[0].pts.slice(-2);
    for (const path of paths.slice(1)) assert.ok(Math.hypot(path.pts[0] - end[0], path.pts[1] - end[1]) < 0.02);
    assert.ok(Math.abs(paths[0].stops[0] - 150) < 0.3);
    assert.equal(paths[0].tunnelFlags.length, paths[0].cum.length);
    assert.deepEqual([paths[0].tunnelFlags[0], paths[0].tunnelFlags.at(-1)], [0, 1]);
});

test('two tracks drawn closer than two trams are wide are moved apart just enough', () => {
    const [north, south] = align(network([
        { at: [[1.12, 200], [1.12, -200]] },
        { at: [[-1.12, -200], [-1.12, 200]] },
    ]), []);
    close(xAt(north, 0) - xAt(south, 0), 2.52);
    close(xAt(north, 0), 1.26);
    const untouched = network([{ at: [[1.5, 200], [1.5, -200]] }, { at: [[-1.5, -200], [-1.5, 200]] }]);
    assert.equal(align(untouched, [])[0], untouched[0]);
});
