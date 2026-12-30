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

// The tram as the straight bodies it consists of, head first, for checks against car
// routes. Only the head has a speed: the rest follows where the head has been.
export function tramAsVehicles(tram) {
    const sections = (tram.roofSections || []).map((sec, index) => ({
        x: sec.cx,
        z: sec.cz,
        fwdX: sec.fx,
        fwdZ: sec.fz,
        lengthM: sec.halfLen * 2,
        speedMps: index ? 0 : tram.curSpeed,
    }));
    if (sections.length) return sections;
    const dx = tram.headX - tram.tailX;
    const dz = tram.headZ - tram.tailZ;
    const lengthM = Math.hypot(dx, dz);
    return [{
        x: (tram.headX + tram.tailX) * 0.5,
        z: (tram.headZ + tram.tailZ) * 0.5,
        fwdX: lengthM > 0 ? dx / lengthM : tram.fwdX,
        fwdZ: lengthM > 0 ? dz / lengthM : tram.fwdZ,
        lengthM,
        speedMps: tram.curSpeed,
    }];
}

// The ground a tram takes up now and the ground it comes to next. wayAhead is the course
// of its nose along the rails, [[x, z], …]: round a bend it does not go where it points.
export function tramGround(tram) {
    const ground = tramAsVehicles(tram);
    const way = tram.wayAhead || [];
    if (way.length < 2) return ground;
    ground[0].speedMps = 0;
    for (let i = 1; i < way.length; i += 1) {
        const [ax, az] = way[i - 1];
        const [bx, bz] = way[i];
        const lengthM = Math.hypot(bx - ax, bz - az);
        if (lengthM < 0.05) continue;
        ground.push({
            x: (ax + bx) * 0.5,
            z: (az + bz) * 0.5,
            fwdX: (bx - ax) / lengthM,
            fwdZ: (bz - az) / lengthM,
            lengthM,
            speedMps: 0,
        });
    }
    return ground;
}

const LOOK_AHEAD_M = 4.5;
const TRAM_HALF_WIDTH_M = 1.25;

// True when a tram stands or passes within a few metres of the car's nose. A tram on
// the track beside the lane does not count.
export function tramInFrontOfCar(car, tram) {
    const reachM = TRAM_HALF_WIDTH_M + car.widthM * 0.5 + 0.4;
    const noseM = car.lengthM * 0.5;
    return tramAsVehicles(tram).some(body => {
        const halfM = body.lengthM * 0.5;
        for (let aheadM = 0; aheadM <= LOOK_AHEAD_M; aheadM += 1.5) {
            const distSq = pointToSegmentDistSqXZ(
                car.x + car.fwdX * (noseM + aheadM), car.z + car.fwdZ * (noseM + aheadM),
                body.x - body.fwdX * halfM, body.z - body.fwdZ * halfM,
                body.x + body.fwdX * halfM, body.z + body.fwdZ * halfM,
            );
            if (distSq < reachM * reachM) return true;
        }
        return false;
    });
}
