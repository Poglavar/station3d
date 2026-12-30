// Decides which other tram a tram must stop for on its own route. Trams on the opposite
// track pass each other and a tram behind is no obstacle. Trams differ in length and bend
// in curves, so it goes by where every section stands. Who goes first where tracks cross
// or join is settled in tram-crossings.js.

import { vehicleObbOverlaps } from './vehicle-obb-collision.js';

export function pointToSegmentDistSqXZ(px, pz, ax, az, bx, bz) {
    const dx = bx - ax;
    const dz = bz - az;
    const lengthSq = dx * dx + dz * dz;
    if (lengthSq < 1e-6) return (px - ax) ** 2 + (pz - az) ** 2;
    const u = Math.max(0, Math.min(1, ((px - ax) * dx + (pz - az) * dz) / lengthSq));
    return (px - (ax + dx * u)) ** 2 + (pz - (az + dz * u)) ** 2;
}

// Trams on neighbouring tracks run closer to each other than any other traffic.
const CLEARANCE_M = 0.12;
const OPPOSITE_DOT = -0.9;
const TRAM_WIDTH_M = 2.42;
const STAND_BEHIND_M = 2.2;
const BRAKE_MPS2 = 1.3;
const HEADWAY_S = 1.2;

const dotOf = (a, b) => a.fwdX * b.fwdX + a.fwdZ * b.fwdZ;

// The tram on this one's route that it must go slowest for, whichever of its sections is in
// the way, or null: { id, gapM, limitMps }. That need not be the nearest one: a tram ahead
// may turn off and leave one that stands behind it. Trams are { id, headX, headZ, fwdX, fwdZ,
// roofSections }, trams those near by without this one. samples are the places of this tram's longest section with its
// nose arcM further along the route, starting at 0: [{ arcM, x, z, fwdX, fwdZ }].
export function tramOnRoute(tram, samples, sectionLengthM, trams) {
    if (!samples.length) return null;
    const poses = samples.map(at => ({ ...at, lengthM: sectionLengthM, widthM: TRAM_WIDTH_M }));
    let strictest = null;
    for (const other of trams) {
        const bodies = tramAsVehicles(other);
        const meets = pose => bodies.find(body => (
            (pose.x - body.x) ** 2 + (pose.z - body.z) ** 2 < ((sectionLengthM + body.lengthM) * 0.5 + TRAM_WIDTH_M) ** 2
            && dotOf(pose, body) > OPPOSITE_DOT && vehicleObbOverlaps(pose, body, CLEARANCE_M)));
        if (poses[0].arcM === 0 && meets(poses[0])) {
            // They touch already: the one in front goes on, the other waits for it.
            const aheadM = (other.headX - tram.headX) * tram.fwdX + (other.headZ - tram.headZ) * tram.fwdZ;
            if (Math.abs(aheadM) > 0.5 ? aheadM < 0 : tram.id < other.id) continue;
            return { id: other.id, gapM: 0, limitMps: 0 };
        }
        for (const pose of poses) {
            const body = meets(pose);
            if (!body) continue;
            const speedMps = Math.max(0, other.curSpeed || 0) * Math.max(0, dotOf(pose, body));
            const limitMps = tramFollowSpeedMps(pose.arcM, speedMps);
            if (!strictest || limitMps < strictest.limitMps) strictest = { id: other.id, gapM: pose.arcM, limitMps };
            break;
        }
    }
    return strictest;
}

// Highest speed at which a tram still stops behind the one ahead if that one brakes too.
export function tramFollowSpeedMps(gapM, aheadSpeedMps) {
    const roomM = gapM - STAND_BEHIND_M;
    if (roomM <= 0) return aheadSpeedMps * 0.7;
    const lagMps = BRAKE_MPS2 * HEADWAY_S;
    return Math.sqrt(lagMps * lagMps + 2 * BRAKE_MPS2 * roomM + aheadSpeedMps * aheadSpeedMps) - lagMps;
}

// How far ahead a tram at this speed must look to stop in time.
export function tramLookAheadM(speedMps) {
    return speedMps * speedMps / (2 * BRAKE_MPS2) + speedMps * HEADWAY_S + STAND_BEHIND_M + 6;
}

// True when a tram with these section bodies would stand within gapM of one of the trams
// already on the network.
export function tramSpotTaken(bodies, trams, gapM = 12) {
    const room = bodies.map(body => ({ ...body, lengthM: body.lengthM + 2 * gapM, widthM: TRAM_WIDTH_M }));
    return trams.some(other => tramAsVehicles(other).some(body => room.some(pose => (
        dotOf(pose, body) > -0.7 && vehicleObbOverlaps(pose, body, CLEARANCE_M)))));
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
        widthM: TRAM_WIDTH_M,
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
        widthM: TRAM_WIDTH_M,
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
