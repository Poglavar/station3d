// Decides which other tram a tram must stop for on its own track. Trams on the
// opposite track pass each other and a tram behind is no obstacle. Crossing trams
// take turns through tram-crossings.js; only a tram that ignores those turns,
// the one the player drives, must be watched for on a crossing.

export function pointToSegmentDistSqXZ(px, pz, ax, az, bx, bz) {
    const dx = bx - ax;
    const dz = bz - az;
    const lengthSq = dx * dx + dz * dz;
    if (lengthSq < 1e-6) return (px - ax) ** 2 + (pz - az) ** 2;
    const u = Math.max(0, Math.min(1, ((px - ax) * dx + (pz - az) * dz) / lengthSq));
    return (px - (ax + dx * u)) ** 2 + (pz - (az + dz * u)) ** 2;
}

const BODY_CLEARANCE_M = 3.2;

// Trams are { id, headX, headZ, tailX, tailZ, fwdX, fwdZ, takesNoTurns }.
// probe is a point { x, z, tx, tz } on this tram's own route ahead.
export function tramMustStopFor(tram, other, probe) {
    const distSq = pointToSegmentDistSqXZ(
        probe.x, probe.z, other.tailX, other.tailZ, other.headX, other.headZ,
    );
    if (distSq >= BODY_CLEARANCE_M * BODY_CLEARANCE_M) return false;
    const dot = probe.tx * other.fwdX + probe.tz * other.fwdZ;
    if (dot < -0.7) return false;
    if (dot > 0.7) {
        const aheadM = (other.headX - tram.headX) * tram.fwdX + (other.headZ - tram.headZ) * tram.fwdZ;
        if (Math.abs(aheadM) > 0.5) return aheadM > 0;
        return tram.id > other.id;
    }
    return Boolean(other.takesNoTurns);
}

// True when a tram body of the given length, standing with its head at (x, z),
// would touch one of the trams already on the network.
export function tramSpotTaken({ x, z, fwdX, fwdZ, lengthM }, trams, gapM = 12) {
    const reachSq = BODY_CLEARANCE_M * BODY_CLEARANCE_M;
    for (const other of trams) {
        const parallelOpposite = fwdX * other.fwdX + fwdZ * other.fwdZ < -0.7;
        if (parallelOpposite) continue;
        for (let along = gapM; along >= -(lengthM + gapM); along -= 4) {
            if (pointToSegmentDistSqXZ(
                x + fwdX * along, z + fwdZ * along,
                other.tailX, other.tailZ, other.headX, other.headZ,
            ) < reachSq) return true;
        }
    }
    return false;
}

// The tram as one straight vehicle from tail to head, for checks against car routes.
export function tramAsVehicle(tram) {
    const dx = tram.headX - tram.tailX;
    const dz = tram.headZ - tram.tailZ;
    const lengthM = Math.hypot(dx, dz);
    return {
        x: (tram.headX + tram.tailX) * 0.5,
        z: (tram.headZ + tram.tailZ) * 0.5,
        fwdX: lengthM > 0 ? dx / lengthM : tram.fwdX,
        fwdZ: lengthM > 0 ? dz / lengthM : tram.fwdZ,
        lengthM,
        speedMps: tram.curSpeed,
    };
}
