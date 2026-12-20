// Visual look-ahead only. Physics and the support ring always use the real pose.
import { tileIndex, TILE_M } from './tile-stream.js';

const clamp = (x, min, max) => Math.min(max, Math.max(min, x));
const MiB = 1024 * 1024;

export function travelBudget({ speed, deliveryMs, bytes, deviceGB, heapRatio }) {
    const low = deviceGB > 0 && deviceGB <= 4;
    const pressure = heapRatio > 0.8 || bytes > (low ? 160 : 384) * MiB;
    const seconds = clamp((deliveryMs ?? 4000) / 1000 + 1, 3, low || pressure ? 4 : 8);
    return {
        seconds,
        distance: Math.min(speed * seconds, pressure ? 100 : low ? 200 : 450),
        maxPoints: pressure ? 0 : low ? 2 : 4,
        trailMs: pressure ? 0 : low ? 20000 : 45000,
    };
}

// Intersect the actual travel ray with a transverse street in the loaded
// road grid. The grid doesn't distinguish grade, so these are strictly
// speculative building hints. Never change a vehicle route or road demand.
function* routeStreets(local, dx, dz, distance, roads) {
    const steps = Math.ceil(distance / (TILE_M / 2));
    let previous;
    for (let i = 0; i <= steps; i++) {
        const d = distance * i / steps;
        const key = tileIndex(local.x + dx * d) + '_' + tileIndex(local.z + dz * d);
        if (key === previous) continue;
        previous = key;
        let count = 0;
        for (const segment of roads(key)) {
            if (++count > 256) break;
            yield segment;
        }
    }
}

function crossingPoints(local, dx, dz, distance, roads) {
    let nearest = Infinity, branch;
    for (const { x0, z0, x1, z1 } of routeStreets(local, dx, dz, distance, roads)) {
        const sx = x1 - x0, sz = z1 - z0;
        const length = Math.hypot(sx, sz);
        const cross = dx * sz - dz * sx;
        if (!(length >= 3 && Math.abs(cross) > length * 0.6)) continue;
        const x = x0 - local.x, z = z0 - local.z;
        const along = (x * sz - z * sx) / cross;
        const t = (x * dz - z * dx) / cross;
        if (along < 4 || along > distance + 12 || along >= nearest
            || t * length < -7 || (t - 1) * length > 7) continue;
        nearest = along;
        branch = { x: sx / length, z: sz / length };
    }
    if (!branch) return [];
    const lead = clamp(distance - nearest + 70, 65, 145);
    return [-lead, lead].map(offset => ({
        x: local.x + nearest * dx + branch.x * offset,
        z: local.z + nearest * dz + branch.z * offset,
    }));
}

// Refresh at walking/vehicle scale rather than rebuilding the corridor on
// every animation frame. A camera pan by itself never predicts translation.
export function createBuildingTravel({ roads, memory, tileM }) {
    let last = null, result = { points: [], trailMs: 0 };
    return function sample(local, now, deliveryMs, focus, route) {
        const dt = last ? (now - last.at) / 1000 : 0;
        if (last && dt >= 0 && dt < 0.4) return result;
        const x = local.x - last?.x, z = local.z - last?.z;
        const moved = Math.hypot(x, z);
        last = { x: local.x, z: local.z, at: now };
        const speed = moved / dt;
        const budget = travelBudget({ speed, deliveryMs, ...memory() });
        const points = [];
        result = { points, trailMs: budget.trailMs };
        // Ignore pauses, discontinuities, teleports and footstep jitter.
        if (!budget.maxPoints || !(dt > 0 && dt <= 1.5 && speed >= 0.7 && speed < 170)
            || (focus?.speedMps > 0 && speed > focus.speedMps * 2 + 5)) return result;
        const dx = x / moved, dz = z / moved;
        const distance = budget.distance;
        const add = p => {
            if (points.length < budget.maxPoints && Number.isFinite(p?.x) && Number.isFinite(p?.z)
                && Math.hypot(p.x - local.x, p.z - local.z) < 600) points.push(p);
        };
        if (route?.length) {
            // The samples follow switches, including the selected branch on
            // reverse travel. Include the intermediate curve on long leads.
            const end = route.findLast(p => p.metres <= distance) ?? route[0];
            add(end);
            if (end.metres > tileM) add(route.find(p => p.metres >= end.metres / 2 && p !== end));
        } else {
            const target = { x: local.x + distance * dx, z: local.z + distance * dz };
            add(target);
            if (distance > tileM * 1.5) add({ x: (local.x + target.x) / 2, z: (local.z + target.z) / 2 });
            if (!focus?.airborne && roads && points.length < budget.maxPoints) {
                for (const point of crossingPoints(local, dx, dz, distance, roads)) add(point);
            }
        }
        return result;
    };
}
