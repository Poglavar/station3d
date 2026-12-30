// Finds where a player can stand when no door-side spot beside the vehicle is
// usable: a plane on a ledge, a car wedged between walls, a boat out at sea.
// Rings grow outward from the vehicle's own outline and the closest standable
// point in 3D wins, so a street eight metres below loses to the roof beside it.
// The caller supplies the world: `evaluate` answers for one point.

import { finiteOrNull } from './math.js';

export const EXIT_SEARCH_OFFSETS_M = Object.freeze([
    1, 2.2, 3.5, 5, 7, 9, 12, 15, 19, 24, 30, 38, 48, 60,
    80, 110, 150, 200, 270, 360, 500, 700, 1000,
]);
const POINT_SPACING_M = 2.5;
const MIN_RING_POINTS = 12;
const MAX_RING_POINTS = 48;

// Points on the vehicle's rectangle grown by `offsetM`, corners rounded, so
// every point really is that far from the bodywork whatever its proportions.
export function* vehicleExitRing({ x, z, heading = 0, halfWidthM = 0, halfLengthM = 0 }, offsetM) {
    const halfWidth = Math.max(0, Number(halfWidthM) || 0);
    const halfLength = Math.max(0, Number(halfLengthM) || 0);
    const forwardX = Math.sin(heading);
    const forwardZ = Math.cos(heading);
    const outlineM = 4 * (halfWidth + halfLength) + 2 * Math.PI * offsetM;
    const count = Math.max(MIN_RING_POINTS, Math.min(MAX_RING_POINTS, Math.ceil(outlineM / POINT_SPACING_M)));
    const arcM = Math.PI * 0.5 * offsetM;
    // One quarter turn at a time: a straight side, then its corner.
    const sides = [
        { startR: halfWidth, startF: -halfLength, alongR: 0, alongF: 1, lengthM: 2 * halfLength, outAngle: 0 },
        { startR: halfWidth, startF: halfLength, alongR: -1, alongF: 0, lengthM: 2 * halfWidth, outAngle: Math.PI * 0.5 },
        { startR: -halfWidth, startF: halfLength, alongR: 0, alongF: -1, lengthM: 2 * halfLength, outAngle: Math.PI },
        { startR: -halfWidth, startF: -halfLength, alongR: 1, alongF: 0, lengthM: 2 * halfWidth, outAngle: Math.PI * 1.5 },
    ];
    for (let index = 0; index < count; index += 1) {
        // Start level with the middle of the side, where the doors are.
        let remaining = (halfLength + (index / count) * outlineM) % outlineM;
        for (const side of sides) {
            const onSide = Math.min(remaining, side.lengthM);
            const isLast = side === sides[sides.length - 1];
            if (remaining > side.lengthM + arcM && !isLast) {
                remaining -= side.lengthM + arcM;
                continue;
            }
            const turn = arcM > 0 ? Math.min(1, Math.max(0, remaining - side.lengthM) / arcM) : 0;
            const angle = side.outAngle + turn * Math.PI * 0.5;
            const right = side.startR + side.alongR * onSide + Math.cos(angle) * offsetM;
            const forward = side.startF + side.alongF * onSide + Math.sin(angle) * offsetM;
            yield {
                x: x + forwardZ * right + forwardX * forward,
                z: z - forwardX * right + forwardZ * forward,
            };
            break;
        }
    }
}

// `evaluate(point)` returns the standing height there, or null when the player
// cannot stand at that point. Returns null only when nothing in reach will do.
export function findNearestVehicleExit(vehicle, evaluate, { offsetsM = EXIT_SEARCH_OFFSETS_M } = {}) {
    if (![vehicle?.x, vehicle?.z].every(Number.isFinite)) return null;
    const vehicleY = finiteOrNull(vehicle.y);
    let best = null;
    for (const offsetM of offsetsM) {
        // Nothing on this ring or beyond can be closer than what is in hand.
        if (best && offsetM >= best.distanceM) break;
        for (const point of vehicleExitRing(vehicle, offsetM)) {
            const y = finiteOrNull(evaluate(point));
            if (y === null) continue;
            const distanceM = Math.hypot(offsetM, vehicleY === null ? 0 : y - vehicleY);
            if (!best || distanceM < best.distanceM) best = { x: point.x, y, z: point.z, distanceM };
        }
    }
    return best;
}
