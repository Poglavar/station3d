import { statedBuildingSteps } from '../../website/station-3d/core/stated-building.js';
import { glassProfile } from '../../website/station-3d/core/window-occupancy.js';

// Input is one assembled model, with the same absolute heights as the
// provider's renderer response. Separate models may have different datums.
export function auditModel(model, ground = model.ground_z_m) {
    if (!Number.isFinite(ground)) throw Error('A surveyed ground elevation in metres is required');
    const anchor = model.features?.[0]?.geometry?.coordinates?.[0]?.[0]?.[0];
    if (!anchor || anchor.length !== 3 || !anchor.every(Number.isFinite)) {
        throw Error('Expected one model with 3D MultiPolygon features');
    }
    const [anchorLon, anchorLat] = anchor;
    let minY = Infinity, triangles = 0, duplicates = 0, panes = 0, glass = 0, authored = 0;
    const faces = new Set();
    for (const { properties, geometry } of model.features) {
        const { material } = properties;
        if (geometry.type !== 'MultiPolygon' || !material?.kind) throw Error('Missing model geometry or material');
        const profile = glassProfile(material);
        const steps = statedBuildingSteps(geometry, {
            anchorLat, anchorLon, zMin: properties.z_min ?? ground, liftY: 0,
            color: { r: 1, g: 1, b: 1 }, windowProfile: profile, depthLiftMm: material.depth_lift_mm,
        });
        let next = steps.next();
        while (!next.done) next = steps.next();
        if (!next.value) throw Error('Empty model part');
        const { uv, depthLift } = next.value;
        let partTriangles = 0;
        for (const [ring] of geometry.coordinates) {
            for (const vertex of ring) {
                if (vertex.length !== 3 || !vertex.every(Number.isFinite)) throw Error('Invalid model vertex');
                minY = Math.min(minY, vertex[2] - ground);
            }
            // Winding and vertex order are immaterial. A deliberate depth
            // separation between two finishes is not a coincident surface.
            for (let k = 1; k < ring.length - 2; k++) {
                const corners = [ring[0], ring[k], ring[k + 1]].map(v => v.join(',')).sort();
                const key = corners.join('|') + '@' + (depthLift?.[partTriangles * 3] ?? 0);
                if (faces.has(key)) duplicates++;
                faces.add(key);
                if (profile) {
                    glass++;
                    if (uv[partTriangles * 6 + 1] > 0) panes++;
                }
                if (material.emissive) authored++;
                partTriangles++;
            }
        }
        if (partTriangles * 9 !== next.value.position.length) throw Error('Expected closed, convex faces');
        triangles += partTriangles;
    }
    const findings = [];
    if (duplicates) findings.push('coincident triangles');
    if (minY > 0.3) findings.push('above ground');
    if (glass && !(panes || authored)) findings.push('unlit glass');
    return { triangles, duplicates, glass, panes, authored, clearanceM: minY, findings };
}

// Compare downsampled rendered pixels. A rapid change that immediately
// reverses is suspicious even if the missing scene leaves a non-blue sky.
export function checkFrames(frames) {
    if (frames.length < 3) throw Error('Too few captured frames');
    const incidents = [];
    function difference(a, b) {
        let changed = 0;
        for (let i = 0; i < a.length; i += 4) {
            if (Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) +
                Math.abs(a[i + 2] - b[i + 2]) > 75) changed++;
        }
        return changed * 4 / a.length;
    }
    for (let i = 0; i < frames.length; i++) {
        const p = frames[i];
        if (!p.length || p.length !== frames[0].length || p.length % 4) throw Error('Invalid pixel sample');
        let uniform = 0;
        for (let j = 0; j < p.length; j += 4) {
            if (Math.abs(p[j] - p[0]) + Math.abs(p[j + 1] - p[1]) + Math.abs(p[j + 2] - p[2]) < 9) uniform++;
        }
        if (uniform * 4 / p.length > 0.98) incidents.push({ frame: i, reason: 'blank' });
        else if (i && i + 1 < frames.length && difference(p, frames[i - 1]) > 0.45
            && difference(p, frames[i + 1]) > 0.45 && difference(frames[i - 1], frames[i + 1]) < 0.15) {
            incidents.push({ frame: i, reason: 'flash' });
        }
    }
    return incidents;
}
