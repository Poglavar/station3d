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
