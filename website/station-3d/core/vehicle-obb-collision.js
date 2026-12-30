// Physical 3D-aware vehicle footprints, length-aware bumper headway, and an
// 8 m spatial hash index ported from the companion lane-traffic simulator
// into Station3D's local XZ conventions (forward = (sin(heading), cos(heading)),
// right = (cos(heading), -sin(heading)), y = wheel-contact surface elevation).

import { finiteOrNull } from './math.js';

export const DEFAULT_VEHICLE_LENGTH_M = 4.4;
export const DEFAULT_VEHICLE_WIDTH_M = 1.8;
export const DEFAULT_VEHICLE_HEIGHT_M = 1.55;
export const VEHICLE_OBB_MARGIN_M = 0.12;
export const VEHICLE_OBB_CONTACT_M = 0.03;

const CELL_SIZE_M = 8;

function positiveDimension(value, fallback) {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? n : fallback;
}

export function vehicleDimensions(pose) {
    const type = pose?.type;
    const lengthM = positiveDimension(
        pose?.lengthM ?? pose?.length ?? type?.lengthM ?? type?.length,
        DEFAULT_VEHICLE_LENGTH_M,
    );
    const widthM = positiveDimension(
        pose?.widthM ?? pose?.width ?? type?.widthM ?? type?.width,
        DEFAULT_VEHICLE_WIDTH_M,
    );
    const heightM = positiveDimension(
        pose?.heightM ?? pose?.height ?? pose?.roofH ?? type?.heightM ?? type?.height
            ?? ((Number(type?.chassisH) || 0) + (Number(type?.cabinH) || 0)),
        DEFAULT_VEHICLE_HEIGHT_M,
    );
    return { lengthM, widthM, heightM };
}

export function vehicleSurfaceY(pose) {
    if (Number.isFinite(pose?.y)) return Number(pose.y);
    if (Number.isFinite(pose?.mesh?.position?.y)) return Number(pose.mesh.position.y);
    if (Number.isFinite(pose?.lastGroundY)) return Number(pose.lastGroundY);
    return null;
}

// Rejects false 2D collisions between overpass and underpass traffic while
// allowing steep city grades (e.g. 12% slope over lookahead distance).
export function vehiclesShareVerticalBand(a, b, { gradeAllowanceM = 0.35 } = {}) {
    const yA = vehicleSurfaceY(a);
    const yB = vehicleSurfaceY(b);
    if (yA === null || yB === null) return true;
    const { heightM: hA } = vehicleDimensions(a);
    const { heightM: hB } = vehicleDimensions(b);
    const pad = Math.max(0, Number(gradeAllowanceM) || 0);
    // Overpasses and underpasses are separated by >= 3.8 m; vehicles on the same
    // sloped road remain within [y - pad, y + height + pad].
    return yA < yB + hB + pad - 0.15 && yB < yA + hA + pad - 0.15;
}

function headingAxes(pose) {
    if (Number.isFinite(pose?.fwdX) && Number.isFinite(pose?.fwdZ)) {
        const len = Math.hypot(pose.fwdX, pose.fwdZ);
        if (len > 1e-6) {
            const fx = pose.fwdX / len;
            const fz = pose.fwdZ / len;
            return { fx, fz, rx: fz, rz: -fx };
        }
    }
    const h = Number(pose?.heading) || 0;
    const fx = Math.sin(h);
    const fz = Math.cos(h);
    return { fx, fz, rx: fz, rz: -fx };
}

function boundingRadius(dims, marginM = 0) {
    return Math.hypot(dims.lengthM * 0.5 + marginM, dims.widthM * 0.5 + marginM);
}

export function vehicleObbOverlaps(a, b, marginM = VEHICLE_OBB_MARGIN_M) {
    if (!a || !b) return false;
    const ax = Number(a.x);
    const az = Number(a.z);
    const bx = Number(b.x);
    const bz = Number(b.z);
    if (!Number.isFinite(ax) || !Number.isFinite(az) || !Number.isFinite(bx) || !Number.isFinite(bz)) {
        return false;
    }
    const dimsA = vehicleDimensions(a);
    const dimsB = vehicleDimensions(b);
    const dx = bx - ax;
    const dz = bz - az;
    const broadRadius = boundingRadius(dimsA, marginM) + boundingRadius(dimsB, marginM);
    if (dx * dx + dz * dz > broadRadius * broadRadius) return false;
    const dist = Math.hypot(dx, dz);
    if (!vehiclesShareVerticalBand(a, b, { gradeAllowanceM: Math.min(1.6, dist * 0.14 + 0.25) })) {
        return false;
    }

    const aHalfL = dimsA.lengthM * 0.5 + marginM;
    const aHalfW = dimsA.widthM * 0.5 + marginM;
    const bHalfL = dimsB.lengthM * 0.5 + marginM;
    const bHalfW = dimsB.widthM * 0.5 + marginM;

    const aa = headingAxes(a);
    const bb = headingAxes(b);
    const aligned = Math.abs(aa.fx * bb.fx + aa.fz * bb.fz);
    const crossed = Math.abs(aa.fx * bb.fz - aa.fz * bb.fx);
    const eps = 1e-7;

    return Math.abs(dx * aa.fx + dz * aa.fz)
            < aHalfL + bHalfL * aligned + bHalfW * crossed - eps
        && Math.abs(dx * aa.rx + dz * aa.rz)
            < aHalfW + bHalfL * crossed + bHalfW * aligned - eps
        && Math.abs(dx * bb.fx + dz * bb.fz)
            < bHalfL + aHalfL * aligned + aHalfW * crossed - eps
        && Math.abs(dx * bb.rx + dz * bb.rz)
            < bHalfW + aHalfL * crossed + aHalfW * aligned - eps;
}

export function vehicleOverlapsBox(vehiclePose, boxPose, lengthM, widthM, marginM = VEHICLE_OBB_MARGIN_M) {
    if (!vehiclePose || !boxPose) return false;
    return vehicleObbOverlaps(
        vehiclePose,
        {
            ...boxPose,
            lengthM: positiveDimension(lengthM, DEFAULT_VEHICLE_LENGTH_M),
            widthM: positiveDimension(widthM, DEFAULT_VEHICLE_WIDTH_M),
        },
        marginM,
    );
}

// True bumper-to-bumper center spacing: accounts for both vehicles' actual lengths
// so 10.8 m city buses and 7.4 m trucks never interpenetrate in queues.
export function vehicleBumperHeadwayM(
    follower,
    leader,
    baseGapM = 2.0,
    headwaySeconds = 0,
) {
    const fDims = vehicleDimensions(follower);
    const lDims = vehicleDimensions(leader);
    const speedMps = Math.max(
        0,
        Number(follower?.speedMps ?? follower?.speed ?? follower?.curSpeed) || 0,
    );
    return (fDims.lengthM + lDims.lengthM) * 0.5
        + Math.max(0.2, Number(baseGapM) || 0)
        + speedMps * Math.max(0, Number(headwaySeconds) || 0);
}

function wrapAngleDelta(rad) {
    return Math.atan2(Math.sin(rad), Math.cos(rad));
}

export class VehicleSpatialIndex {
    constructor() {
        this.cells = new Map();
        this.positions = new Map();
        this.maxRadius = boundingRadius(vehicleDimensions(null), VEHICLE_OBB_MARGIN_M);
    }

    clear() {
        this.cells.clear();
        this.positions.clear();
        this.maxRadius = boundingRadius(vehicleDimensions(null), VEHICLE_OBB_MARGIN_M);
    }

    cellKey(x, z) {
        return `${Math.floor(x / CELL_SIZE_M)}:${Math.floor(z / CELL_SIZE_M)}`;
    }

    set(id, pose) {
        if (!pose || finiteOrNull(pose.x) == null || finiteOrNull(pose.z) == null) return;
        const keyId = String(id);
        const old = this.positions.get(keyId);
        if (old) {
            this.cells.get(this.cellKey(old.x, old.z))?.delete(keyId);
        }
        const dims = vehicleDimensions(pose);
        const entry = {
            id: keyId,
            x: Number(pose.x),
            y: vehicleSurfaceY(pose),
            z: Number(pose.z),
            heading: Number(pose.heading) || 0,
            fwdX: Number.isFinite(pose.fwdX) ? Number(pose.fwdX) : undefined,
            fwdZ: Number.isFinite(pose.fwdZ) ? Number(pose.fwdZ) : undefined,
            lengthM: dims.lengthM,
            widthM: dims.widthM,
            heightM: dims.heightM,
            speedMps: Math.max(0, Number(pose.speedMps ?? pose.speed ?? pose.curSpeed) || 0),
            isStatic: Boolean(pose.isStatic || pose.parked || pose.isWreck),
            stuckForS: Math.max(0, Number(pose.stuckForS) || 0),
            priority: finiteOrNull(pose.priority) ?? 0.5,
            isRoundabout: Boolean(pose.isRoundabout),
            waitingAtRed: Boolean(pose.waitingAtRed),
            queueHops: Number(pose.queueHops) || 0,
        };
        const key = this.cellKey(entry.x, entry.z);
        let bucket = this.cells.get(key);
        if (!bucket) {
            bucket = new Set();
            this.cells.set(key, bucket);
        }
        bucket.add(keyId);
        this.positions.set(keyId, entry);
        this.maxRadius = Math.max(this.maxRadius, boundingRadius(dims, VEHICLE_OBB_MARGIN_M));
    }

    delete(id) {
        const keyId = String(id);
        const old = this.positions.get(keyId);
        if (!old) return false;
        this.cells.get(this.cellKey(old.x, old.z))?.delete(keyId);
        this.positions.delete(keyId);
        return true;
    }

    nearby(pose, extraRadiusM = 0) {
        const result = [];
        const px = Number(pose?.x);
        const pz = Number(pose?.z);
        if (!Number.isFinite(px) || !Number.isFinite(pz)) return result;
        const dims = vehicleDimensions(pose);
        const reach = Math.ceil(
            (boundingRadius(dims, VEHICLE_OBB_MARGIN_M) + this.maxRadius + Math.max(0, extraRadiusM))
            / CELL_SIZE_M,
        );
        const cx = Math.floor(px / CELL_SIZE_M);
        const cz = Math.floor(pz / CELL_SIZE_M);
        for (let dx = -reach; dx <= reach; dx += 1) {
            for (let dz = -reach; dz <= reach; dz += 1) {
                const bucket = this.cells.get(`${cx + dx}:${cz + dz}`);
                if (!bucket) continue;
                for (const id of bucket) {
                    const item = this.positions.get(id);
                    if (item) result.push(item);
                }
            }
        }
        return result;
    }

    // Swept-pose OBB collision check ported from simulacija TrafficCollision.Index.blocker.
    blocker(id, pose, before = pose, ignore = null, marginM = VEHICLE_OBB_MARGIN_M) {
        const selfId = String(id);
        const bx = Number(before?.x ?? pose?.x);
        const bz = Number(before?.z ?? pose?.z);
        const px = Number(pose?.x);
        const pz = Number(pose?.z);
        if (!Number.isFinite(px) || !Number.isFinite(pz)) return null;
        const bHeading = Number(before?.heading ?? pose?.heading) || 0;
        const pHeading = Number(pose?.heading) || 0;
        const distance = Math.hypot(px - bx, pz - bz);
        const dHeading = wrapAngleDelta(pHeading - bHeading);
        const steps = Math.max(1, Math.ceil(distance / 0.5), Math.ceil(Math.abs(dHeading) / 0.15));
        const dims = vehicleDimensions(pose);
        const y = vehicleSurfaceY(pose);

        for (let i = 1; i <= steps; i += 1) {
            const f = i / steps;
            const sample = {
                x: bx + (px - bx) * f,
                y,
                z: bz + (pz - bz) * f,
                heading: bHeading + dHeading * f,
                lengthM: dims.lengthM,
                widthM: dims.widthM,
                heightM: dims.heightM,
            };
            const candidates = this.nearby(sample, marginM);
            for (let k = 0; k < candidates.length; k += 1) {
                const other = candidates[k];
                if (other.id === selfId) continue;
                if (typeof ignore === 'function' && ignore(other.id, other)) continue;
                if (vehicleObbOverlaps(sample, other, marginM)) {
                    return other.id;
                }
            }
        }
        return null;
    }

    blocked(id, pose, before = pose, ignore = null, marginM = VEHICLE_OBB_MARGIN_M) {
        return this.blocker(id, pose, before, ignore, marginM) !== null;
    }

    // Exact oriented-OBB forward corridor conflict query: projects nearby vehicles'
    // true oriented footprints onto ego's forward and lateral axes so buses, trucks,
    // trams, and angled intersection traffic yield at true bumper-to-body distance.
    nearestForwardConflict(ego, {
        selfId = null,
        lookaheadM = 7.5,
        lateralMarginM = 0.28,
        ignore = null,
    } = {}) {
        const egoId = selfId != null ? String(selfId) : (ego?.id != null ? String(ego.id) : '');
        const ex = Number(ego?.x);
        const ez = Number(ego?.z);
        if (!Number.isFinite(ex) || !Number.isFinite(ez)) return null;
        const egoDims = vehicleDimensions(ego);
        const egoHalfL = egoDims.lengthM * 0.5;
        const egoHalfW = egoDims.widthM * 0.5 + Math.max(0, Number(lateralMarginM) || 0);
        const aa = headingAxes(ego);
        const candidates = this.nearby(ego, lookaheadM);
        let best = null;

        for (let i = 0; i < candidates.length; i += 1) {
            const other = candidates[i];
            if (other.id === egoId) continue;
            if (typeof ignore === 'function' && ignore(other.id, other)) continue;
            const dx = other.x - ex;
            const dz = other.z - ez;
            const dist = Math.hypot(dx, dz);
            if (!vehiclesShareVerticalBand(ego, other, {
                gradeAllowanceM: Math.min(2.2, dist * 0.15 + 0.35),
            })) {
                continue;
            }
            const bb = headingAxes(other);
            const oHalfL = other.lengthM * 0.5;
            const oHalfW = other.widthM * 0.5;

            const alongCenter = dx * aa.fx + dz * aa.fz;
            const alongExtent = oHalfL * Math.abs(aa.fx * bb.fx + aa.fz * bb.fz)
                + oHalfW * Math.abs(aa.fx * bb.rx + aa.fz * bb.rz);
            if (alongCenter + alongExtent <= 0.15) continue;
            if (alongCenter < -egoHalfL * 0.25) continue;

            const latCenter = dx * aa.rx + dz * aa.rz;
            const latExtent = oHalfL * Math.abs(aa.rx * bb.fx + aa.rz * bb.fz)
                + oHalfW * Math.abs(aa.rx * bb.rx + aa.rz * bb.rz);
            if (Math.abs(latCenter) >= egoHalfW + latExtent) continue;

            const gapM = (alongCenter - alongExtent) - egoHalfL;
            if (gapM > lookaheadM) continue;

            // Roundabout right-of-way & deterministic angled-crossing tie-break
            // (active even at 0 m/s so crossing/merging vehicles never deadlock symmetrically).
            const headDot = aa.fx * bb.fx + aa.fz * bb.fz;
            if (!other.isStatic && headDot < 0.70 && gapM > 0.35) {
                if (ego?.isRoundabout && !other.isRoundabout && gapM > 0.65) {
                    continue;
                }
                const egoAlongOther = (-dx) * bb.fx + (-dz) * bb.fz;
                if (other.speedMps > 0.4) {
                    if (egoAlongOther > alongCenter + 0.45) continue;
                    if (Math.abs(egoAlongOther - alongCenter) <= 0.45 && egoId && egoId < other.id) continue;
                } else {
                    const egoStuck = Number(ego?.stuckForS) || 0;
                    const otherStuck = Number(other.stuckForS) || 0;
                    const egoPrio = finiteOrNull(ego?.priority) ?? 0.5;
                    const otherPrio = finiteOrNull(other.priority) ?? 0.5;
                    // When both vehicles are stalled/crawling at an angle, higher priority or longer wait proceeds
                    if (egoStuck >= 2.2 && otherStuck >= 1.5 && gapM > 0.45) {
                        const egoWins = (ego?.isRoundabout && !other.isRoundabout)
                            || (egoStuck > otherStuck + 1.5)
                            || (Math.abs(egoStuck - otherStuck) <= 1.5
                                && (egoPrio > otherPrio || (egoPrio === otherPrio && egoId && egoId < other.id)));
                        if (egoWins) continue;
                    }
                }
            }

            if (!best || gapM < best.gapM) {
                const isStalledBypassable = !other.waitingAtRed
                    && (other.isStatic || (other.speedMps <= 0.25 && (other.stuckForS || 0) >= 4.5));
                best = {
                    id: other.id,
                    gapM,
                    alongCenterM: alongCenter,
                    otherSpeedMps: other.speedMps,
                    headDot,
                    priority: other.priority,
                    stuckForS: other.stuckForS || 0,
                    waitingAtRed: Boolean(other.waitingAtRed),
                    queueHops: other.queueHops,
                    isStatic: other.isStatic || other.speedMps <= 0.25,
                    isStalledBypassable,
                };
            }
        }
        return best;
    }

    // Curved path-swept OBB conflict query: probes ego's true oriented bounding box
    // at ordered arc-distance samples along curves, roundabouts, and turning arcs so
    // vehicles never clip corners or merge halfway into leaders on curved lanes.
    nearestPathConflict(ego, pathSamples, {
        selfId = null,
        lateralMarginM = 0.16,
        ignore = null,
    } = {}) {
        if (!ego || !Array.isArray(pathSamples) || pathSamples.length === 0) return null;
        const egoId = selfId != null ? String(selfId) : (ego?.id != null ? String(ego.id) : '');
        const dims = vehicleDimensions(ego);
        const egoHalfL = dims.lengthM * 0.5;
        const egoAxes = headingAxes(ego);
        const margin = Math.max(0.05, Number(lateralMarginM) || 0.16);
        const last = pathSamples[pathSamples.length - 1];
        const maxArc = Number(last?.arcM) || 12;
        const candidates = this.nearby(ego, maxArc + dims.lengthM);
        if (candidates.length === 0) return null;

        let best = null;
        for (let s = 0; s < pathSamples.length; s += 1) {
            const pt = pathSamples[s];
            const arcM = Number(pt?.arcM);
            if (!Number.isFinite(arcM) || arcM <= 0) continue;
            const samplePose = {
                x: pt.x,
                y: Number.isFinite(pt.y) ? pt.y : vehicleSurfaceY(ego),
                z: pt.z,
                fwdX: pt.fwdX,
                fwdZ: pt.fwdZ,
                heading: pt.heading,
                lengthM: dims.lengthM,
                widthM: dims.widthM,
                heightM: dims.heightM,
            };
            const aa = headingAxes(samplePose);
            for (let i = 0; i < candidates.length; i += 1) {
                const other = candidates[i];
                if (other.id === egoId) continue;
                if (typeof ignore === 'function' && ignore(other.id, other)) continue;
                if (!vehicleObbOverlaps(samplePose, other, margin)) continue;
                const bb = headingAxes(other);
                const headDot = aa.fx * bb.fx + aa.fz * bb.fz;
                const dx = other.x - ego.x;
                const dz = other.z - ego.z;
                // A car behind this one is not in its way, even bumper to bumper.
                if (dx * egoAxes.fx + dz * egoAxes.fz < -egoHalfL * 0.25) continue;
                const centerDist = Math.hypot(dx, dz);
                const oHalfL = other.lengthM * 0.5;
                const gapM = Math.max(0, Math.min(arcM - egoHalfL * 0.35, centerDist - egoHalfL - oHalfL));
                if (ego?.isRoundabout && !other.isRoundabout && headDot < 0.65 && gapM > 0.75) {
                    continue;
                }
                if (!best || gapM < best.gapM) {
                    const isStalledBypassable = !other.waitingAtRed
                        && (other.isStatic || (other.speedMps <= 0.25 && (other.stuckForS || 0) >= 4.5));
                    best = {
                        id: other.id,
                        gapM,
                        alongCenterM: arcM,
                        otherSpeedMps: other.speedMps,
                        headDot,
                        priority: other.priority,
                        stuckForS: other.stuckForS || 0,
                        waitingAtRed: Boolean(other.waitingAtRed),
                        queueHops: other.queueHops,
                        isStatic: other.isStatic || other.speedMps <= 0.25,
                        isStalledBypassable,
                    };
                }
            }
            if (best && best.gapM <= 0.5) break;
        }
        return best;
    }
}
