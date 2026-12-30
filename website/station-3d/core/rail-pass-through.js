// The ridden tram or train drives through city rail traffic on purpose: queuing behind it
// would be no fun. The vehicle it is passing through is drawn as a transparent orange
// silhouette, so that nobody takes the overlap for a mistake.

import { vehicleObbOverlaps } from './vehicle-obb-collision.js';

// The silhouette starts just before the noses touch, and ends a little later than it
// started, so that it does not flicker while both vehicles stand almost touching.
const START_LEAD_M = 2;
const END_LEAD_M = 4;

// `riddenBodies` and `otherBodies` are oriented boxes as vehicleObbOverlaps takes them.
// Only the length gets the lead: a vehicle on the neighbouring track stays solid.
export function isPassingThrough(riddenBodies, otherBodies, wasPassing = false) {
    if (!riddenBodies?.length || !otherBodies?.length) return false;
    const leadM = wasPassing ? END_LEAD_M : START_LEAD_M;
    return riddenBodies.some((ridden) => {
        const reach = { ...ridden, lengthM: ridden.lengthM + 2 * leadM };
        return otherBodies.some(other => vehicleObbOverlaps(reach, other, 0));
    });
}
