// Where ambient cars stand parked: beside a lane, clear of every lane around it.

const KERB_GAP_M = 0.1;

// lane: { x, z, tx, tz } on the lane's centre line, heading along (tx, tz).
// centreDistanceM(x, z, withinM) returns the distance to the nearest lane centre, or
// Infinity beyond withinM. Returns { x, z }, or null where the car would stand in traffic.
export function kerbParkingSpot({ lane, laneWidthM, carWidthM, carLengthM, centreDistanceM }) {
    const clearM = (laneWidthM + carWidthM) * 0.5 + KERB_GAP_M;
    const x = lane.x - lane.tz * clearM;
    const z = lane.z + lane.tx * clearM;
    for (const alongM of [-0.5, 0, 0.5].map(part => part * carLengthM)) {
        if (centreDistanceM(x + lane.tx * alongM, z + lane.tz * alongM, clearM) < clearM - 0.05) return null;
    }
    return { x, z };
}
