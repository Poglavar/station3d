import { vehicleObbOverlaps } from './vehicle-obb-collision.js';

// Where a rigid tram section stands on curved track. It rests on two bogies that
// both follow the rails, so in a curve its middle cuts the inside a little and its
// ends swing out a little, instead of one end leaving the track altogether.

const BOGIE_FROM_CENTRE = 0.34;

// centreM is the section's centre along the track. sampleTrack(distM, out) writes
// the track point { x, z, tx, tz } at a distance; it may stop short where the track
// behind is not known, so the section hangs from its front bogie.
export function placeOnBogies(lengthM, centreM, sampleTrack) {
    const halfBaseM = lengthM * BOGIE_FROM_CENTRE;
    const front = {};
    const rear = {};
    sampleTrack(centreM + halfBaseM, front);
    sampleTrack(centreM - halfBaseM, rear);
    let fwdX = front.x - rear.x;
    let fwdZ = front.z - rear.z;
    const baseM = Math.hypot(fwdX, fwdZ);
    if (baseM < 0.05) {
        fwdX = front.tx;
        fwdZ = front.tz;
    } else {
        fwdX /= baseM;
        fwdZ /= baseM;
    }
    return { x: front.x - fwdX * halfBaseM, z: front.z - fwdZ * halfBaseM, fwdX, fwdZ };
}

const SWEEP_STEP_M = 1.2;
const SWEEP_MARGIN_M = 0.15;

// The first vehicle that stands clear of the tram now but that one of its sections
// would touch within the next few metres, or null. In a curve every section swings
// over ground beside the track, long after the driver's cab has passed it.
// noseM is the nose's distance along the track, sampleTrack as for placeOnBogies.
export function vehicleSweptByTram({ noseM, aheadM, sections, couplingGapM = 0, widthM, y, sampleTrack }, vehicles) {
    let endM = noseM;
    const bodies = sections.map(({ lengthM }) => {
        const centreM = endM - lengthM * 0.5;
        endM -= lengthM + couplingGapM;
        return movedM => ({
            ...placeOnBogies(lengthM, centreM + movedM, sampleTrack), y, lengthM, widthM, heightM: 3.3,
        });
    });
    const now = bodies.map(poseAt => poseAt(0));
    const clear = vehicles.filter(vehicle => !now.some(pose => vehicleObbOverlaps(pose, vehicle, 0)));
    if (!clear.length) return null;
    for (let movedM = SWEEP_STEP_M; movedM <= aheadM; movedM += SWEEP_STEP_M) {
        for (const poseAt of bodies) {
            const pose = poseAt(movedM);
            const hit = clear.find(vehicle => vehicleObbOverlaps(pose, vehicle, SWEEP_MARGIN_M));
            if (hit) return hit;
        }
    }
    return null;
}
