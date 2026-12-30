// Rear-axle bicycle kinematics, seeded driver personalities, roadbed containment,
// swept-OBB lateral obstacle bypass, and budgeted weighted-A* forward/reverse
// escape search ported from the companion lane-traffic simulator engine
// (kinematics.js, drivers.js, maneuvers.js) into Station3D's 3D XZ coordinates.

import {
    VEHICLE_OBB_CONTACT_M,
    VEHICLE_OBB_MARGIN_M,
    vehicleDimensions,
} from './vehicle-obb-collision.js';

export const ESCAPE_MAX_DISTANCE_M = 24;
export const ESCAPE_VERGE_ALLOWANCE_M = 1.5;

function wrapAngle(rad) {
    return Math.atan2(Math.sin(rad), Math.cos(rad));
}

export function createSeededRng(seed = 42) {
    let state = (Number(seed) >>> 0) || 1;
    return () => {
        state = (state + 0x6D2B79F5) >>> 0;
        let t = state;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

// ─── 1. Rear-Axle Bicycle Kinematics (Station3D +Z forward: fx=sin(h), fz=cos(h)) ───

export function rearAxleFromBodyPose(pose, rearAxleOffsetM = 1.35) {
    const h = Number(pose?.heading) || 0;
    return {
        x: Number(pose.x) - Math.sin(h) * rearAxleOffsetM,
        z: Number(pose.z) - Math.cos(h) * rearAxleOffsetM,
        heading: h,
    };
}

export function bodyPoseFromRearAxle(axle, rearAxleOffsetM = 1.35, steerRad = 0) {
    const h = Number(axle?.heading) || 0;
    return {
        x: Number(axle.x) + Math.sin(h) * rearAxleOffsetM,
        z: Number(axle.z) + Math.cos(h) * rearAxleOffsetM,
        heading: h,
        steerRad,
    };
}

export function integrateRearAxleBicycle(startPose, distanceM, steerRad, {
    wheelbaseM = 2.7,
    minTurnRadiusM = 5.2,
    rearAxleOffsetM = wheelbaseM * 0.5,
} = {}) {
    const wb = Math.max(1.2, Number(wheelbaseM) || 2.7);
    const turnR = Math.max(2.5, Number(minTurnRadiusM) || 5.2);
    const maxSteer = Math.atan(wb / turnR);
    const clampedSteer = Math.max(-maxSteer, Math.min(maxSteer, Number(steerRad) || 0));
    // Positive steering turns left (decreasing compass yaw or rotating +Z toward +X):
    // In Station3D (fx = sin(heading), fz = cos(heading)), increasing heading rotates +Z toward +X (left!).
    const curvature = Math.tan(clampedSteer) / wb;
    const axle = rearAxleFromBodyPose(startPose, rearAxleOffsetM);
    const nextHeading = axle.heading + distanceM * curvature;
    let nextAxle;
    if (Math.abs(curvature) < 1e-8) {
        nextAxle = {
            x: axle.x + distanceM * Math.sin(axle.heading),
            z: axle.z + distanceM * Math.cos(axle.heading),
            heading: nextHeading,
        };
    } else {
        // Integral of sin(h0 + k*s) ds = (-cos(h1) + cos(h0)) / k
        // Integral of cos(h0 + k*s) ds = (sin(h1) - sin(h0)) / k
        nextAxle = {
            x: axle.x + (Math.cos(axle.heading) - Math.cos(nextHeading)) / curvature,
            z: axle.z + (Math.sin(nextHeading) - Math.sin(axle.heading)) / curvature,
            heading: nextHeading,
        };
    }
    return bodyPoseFromRearAxle(nextAxle, rearAxleOffsetM, clampedSteer);
}

export function buildBicyclePrimitive(startPose, gear, steerUnit, vehicleSpec = {}, distanceM = 1.1) {
    const wb = Math.max(1.2, Number(vehicleSpec.wheelbaseM) || 2.7);
    const turnR = Math.max(2.5, Number(vehicleSpec.minTurnRadiusM) || 5.2);
    const rearAxleOffsetM = Number.isFinite(vehicleSpec.rearAxleOffsetM)
        ? vehicleSpec.rearAxleOffsetM
        : wb * 0.5;
    const steerRad = Math.max(-1, Math.min(1, Number(steerUnit) || 0)) * Math.atan(wb / turnR);
    const steps = Math.max(1, Math.ceil(Math.abs(distanceM) / 0.2));
    const poses = [{ ...startPose, steerRad }];
    for (let i = 1; i <= steps; i += 1) {
        poses.push(integrateRearAxleBicycle(
            startPose,
            (gear < 0 ? -1 : 1) * distanceM * (i / steps),
            steerRad,
            { wheelbaseM: wb, minTurnRadiusM: turnR, rearAxleOffsetM },
        ));
    }
    return poses;
}

// ─── 2. Seeded Simulacija Driver Personality & Following Physics ───────────

export function createSimulacijaDriverProfile(rng = Math.random, nowS = 0) {
    const r1 = rng();
    const r2 = rng();
    const r3 = rng();
    return {
        gapM: 1.2 + 4.8 * (r1 * r1),
        headwayS: 0.65 + r2 * 1.1,
        patienceS: 6.5 + r3 * 12.0,
        reactionS: 0.55 + rng() * 0.95,
        priority: rng(),
        stuckForS: 0,
        totalDelayS: 0,
        frustration: 0,
        honkCount: 0,
        nextTryAtS: nowS,
        nextHonkAtS: nowS + 14 + rng() * 22,
        bypassOffsetM: 0,
        bypassTargetM: 0,
        bypassHoldUntilS: 0,
        reverseDistanceLeftM: 0,
        reverseSteerUnit: 0,
        maneuverPlan: null,
        destinationNodeKey: null,
    };
}

export function followingSpeedLimitMps(driver, currentSpeedMps, clearanceM, dt) {
    if (!driver || !Number.isFinite(clearanceM) || !(dt > 0)) return Infinity;
    if (clearanceM <= 0) return 0;
    const h = Math.max(0.35, Number(driver.headwayS) || 0.9);
    const cap = 10;
    const current = Math.min(cap, Math.max(0, Number(currentSpeedMps) || 0) * h);
    const capped = (clearanceM + current - cap) / dt;
    return Math.max(0, capped >= cap / h ? capped : (clearanceM + current) / (dt + h));
}

// Fastest speed from which a car can still slow to its leader's speed within the
// gap. followingSpeedLimitMps alone keeps the headway but assumes instant brakes.
export function brakingSpeedLimitMps(gapM, leaderSpeedMps = 0, brakingMps2 = 5) {
    if (!(gapM > 0)) return 0;
    const leader = Math.max(0, Number(leaderSpeedMps) || 0);
    return Math.sqrt(leader * leader + 2 * brakingMps2 * gapM);
}

export function updateDriverDelayState(driver, {
    dt = 0.016,
    movedDistanceM = 0,
    waitingAtRedSignal = false,
    rng = Math.random,
    nowS = 0,
} = {}) {
    if (!driver || !(dt > 0)) return { shouldHonk: false };
    const slow = (movedDistanceM / dt) < 0.45;
    if (waitingAtRedSignal) {
        // Legitimate red-light wait: do not accumulate obstacle-bypass impatience!
        driver.stuckForS = 0;
    } else {
        driver.stuckForS = slow ? driver.stuckForS + dt : Math.max(0, driver.stuckForS - dt * 2.5);
    }
    if (slow) driver.totalDelayS += dt;
    const deltaFrustration = slow && driver.stuckForS > 1.8
        ? (waitingAtRedSignal ? 0.002 : 0.025) * (12 / Math.max(4, driver.patienceS))
        : (slow ? 0 : -0.015);
    driver.frustration = Math.max(0, Math.min(1, driver.frustration + dt * deltaFrustration));

    let shouldHonk = false;
    if (!waitingAtRedSignal && driver.stuckForS > driver.patienceS * 0.65 && nowS >= driver.nextHonkAtS) {
        if (rng() < 0.45) {
            driver.honkCount += 1;
            shouldHonk = true;
        }
        driver.nextHonkAtS = nowS + 14 + rng() * 24;
    }
    return { shouldHonk };
}

// ─── 3. Roadbed Spatial Index (12 m cells) & Weighted-A* Escape Search ─────

export class RoadbedSpace {
    constructor(segments = []) {
        this.cells = new Map();
        for (const seg of segments) {
            if (!seg) continue;
            const pts = Array.isArray(seg.points)
                ? seg.points
                : [[seg.x0, seg.z0], [seg.x1, seg.z1]];
            const half = Math.max(1.6, (Number(seg.widthM ?? seg.width) || 3.4) * 0.5 + 0.12);
            for (let i = 1; i < pts.length; i += 1) {
                const a = pts[i - 1];
                const b = pts[i];
                if (!a || !b) continue;
                const dx = b[0] - a[0];
                const dz = b[1] - a[1];
                const lenSq = dx * dx + dz * dz;
                if (lenSq < 1e-6) continue;
                const item = {
                    ax: a[0],
                    az: a[1],
                    dx,
                    dz,
                    lenSq,
                    len: Math.sqrt(lenSq),
                    half,
                };
                const minCellX = Math.floor((Math.min(a[0], b[0]) - half) / 12);
                const maxCellX = Math.floor((Math.max(a[0], b[0]) + half) / 12);
                const minCellZ = Math.floor((Math.min(a[1], b[1]) - half) / 12);
                const maxCellZ = Math.floor((Math.max(a[1], b[1]) + half) / 12);
                for (let cx = minCellX; cx <= maxCellX; cx += 1) {
                    for (let cz = minCellZ; cz <= maxCellZ; cz += 1) {
                        const key = `${cx}:${cz}`;
                        let list = this.cells.get(key);
                        if (!list) {
                            list = [];
                            this.cells.set(key, list);
                        }
                        list.push(item);
                    }
                }
            }
        }
    }

    paved(x, z) {
        const list = this.cells.get(`${Math.floor(x / 12)}:${Math.floor(z / 12)}`);
        if (!list) return false;
        for (let i = 0; i < list.length; i += 1) {
            const s = list[i];
            const t = Math.max(0, Math.min(1, ((x - s.ax) * s.dx + (z - s.az) * s.dz) / s.lenSq));
            if (Math.hypot(x - s.ax - t * s.dx, z - s.az - t * s.dz) <= s.half) return true;
        }
        return false;
    }

    distanceToPavementM(x, z) {
        let best = Infinity;
        const baseX = Math.floor(x / 12);
        const baseZ = Math.floor(z / 12);
        for (let cx = baseX - 1; cx <= baseX + 1; cx += 1) {
            for (let cz = baseZ - 1; cz <= baseZ + 1; cz += 1) {
                const list = this.cells.get(`${cx}:${cz}`);
                if (!list) continue;
                for (let i = 0; i < list.length; i += 1) {
                    const s = list[i];
                    const t = Math.max(0, Math.min(1, ((x - s.ax) * s.dx + (z - s.az) * s.dz) / s.lenSq));
                    const d = Math.max(0, Math.hypot(x - s.ax - t * s.dx, z - s.az - t * s.dz) - s.half);
                    if (d < best) best = d;
                }
            }
        }
        return best;
    }

    offroadDepthM(pose, vehicle, limitM = Infinity) {
        const dims = vehicleDimensions(vehicle || pose);
        const fx = Math.sin(pose.heading || 0);
        const fz = Math.cos(pose.heading || 0);
        const rx = fz;
        const rz = -fx;
        const steps = Math.max(2, Math.ceil(dims.lengthM / 1.4));
        let maxDepth = 0;
        for (let i = 0; i <= steps; i += 1) {
            const along = dims.lengthM * (i / steps - 0.5);
            for (const across of [-dims.widthM * 0.5, 0, dims.widthM * 0.5]) {
                const px = pose.x + fx * along + rx * across;
                const pz = pose.z + fz * along + rz * across;
                if (this.paved(px, pz)) continue;
                const d = this.distanceToPavementM(px, pz);
                if (d > limitM) return Infinity;
                if (d > maxDepth) maxDepth = d;
            }
        }
        return maxDepth;
    }
}

// True while something stands in the lane a car would slide back into after going
// round an obstacle. offsetM is how far right of its lane the car is now.
export function laneReturnBlocked({ egoId, egoPose, offsetM, speedMps, obbIndex }) {
    if (!egoPose || !obbIndex) return false;
    const heading = Number(egoPose.heading) || 0;
    const fx = Math.sin(heading);
    const fz = Math.cos(heading);
    const forwardM = Math.min(6, Math.max(0, speedMps) * Math.abs(offsetM) / 1.95);
    return obbIndex.blocked(egoId, {
        ...egoPose,
        x: egoPose.x + fx * forwardM + fz * offsetM,
        z: egoPose.z + fz * forwardM - fx * offsetM,
    }, egoPose);
}

const PASSING_S = 5;
const RETURN_GAP_M = 2;

// Whether a car can go round an obstacle and be back in its lane before anyone comes
// the other way: the lane it borrows must stay free of oncoming traffic for as long
// as the pass takes, and its own lane must have room for it beyond the obstacle.
export function passingRoomFor({ egoId, egoPose, obstacle, offsetM, obbIndex }) {
    const heading = Number(egoPose.heading) || 0;
    const fx = Math.sin(heading);
    const fz = Math.cos(heading);
    const ego = vehicleDimensions(egoPose);
    const alongM = other => (other.x - egoPose.x) * fx + (other.z - egoPose.z) * fz;
    const rightM = other => (other.z - egoPose.z) * fx - (other.x - egoPose.x) * fz;
    const backInLaneM = alongM(obstacle) + (obstacle.lengthM + ego.lengthM) * 0.5 + RETURN_GAP_M;
    for (const other of obbIndex.nearby(egoPose, backInLaneM + 60)) {
        if (other.id === egoId || other.id === obstacle.id) continue;
        const aheadM = alongM(other);
        if (aheadM < 0) continue;
        const besideM = (ego.widthM + other.widthM) * 0.5;
        const facing = (other.fwdX ?? Math.sin(other.heading)) * fx + (other.fwdZ ?? Math.cos(other.heading)) * fz;
        const speedMps = Math.max(0, Number(other.speedMps) || 0);
        if (facing < 0 && Math.abs(rightM(other) - offsetM) < besideM
            && aheadM - other.lengthM * 0.5 < backInLaneM + ego.lengthM * 0.5 + speedMps * PASSING_S) return false;
        if (facing > 0 && speedMps < 0.5 && Math.abs(rightM(other)) < besideM
            && Math.abs(aheadM - backInLaneM) < (ego.lengthM + other.lengthM) * 0.5) return false;
    }
    return true;
}

// Evaluates a smooth lateral bypass offset (left > 0 or right < 0 in Station3D's
// right-hand-side lateral convention where right = (-fz, +fx)) around a stopped
// obstacle ahead, checking the full swept OBB corridor against `obbIndex`.
export function planLateralBypassOffset({
    egoId,
    egoPose,
    obbIndex,
    roadbedSpace = null,
    obstacleGapM = null,
    obstacleId = null,
    candidateOffsetsM = [-2.85, 2.85, -3.55, 3.55],
    lookaheadM = 11.5,
    maxVergeM = ESCAPE_VERGE_ALLOWANCE_M,
} = {}) {
    if (!egoPose || !obbIndex) return null;
    const dims = vehicleDimensions(egoPose);
    const obstacle = obbIndex.positions?.get(obstacleId);
    const h = Number(egoPose.heading) || 0;
    const fx = Math.sin(h);
    const fz = Math.cos(h);
    // Lateral right unit vector in Station3D (+X east, +Z south): (-fz, +fx)
    const rightX = -fz;
    const rightZ = fx;
    // Complete lateral lane shift within the open gap ahead of the front bumper
    // so the car clears the obstacle's rear corner before pulling alongside it.
    const taperSpanM = Math.max(
        2.4,
        Math.min(lookaheadM * 0.55, (Number.isFinite(obstacleGapM) ? Math.max(1.2, obstacleGapM) : 3.4) + 1.1),
    );

    for (let c = 0; c < candidateOffsetsM.length; c += 1) {
        const offsetM = candidateOffsetsM[c];
        let clear = true;
        let prev = {
            x: egoPose.x,
            y: egoPose.y,
            z: egoPose.z,
            heading: h,
            lengthM: dims.lengthM,
            widthM: dims.widthM,
            heightM: dims.heightM,
        };
        const samples = 6;
        for (let step = 1; step <= samples; step += 1) {
            const fwd = step === 1
                ? taperSpanM * 0.45
                : step === 2
                    ? taperSpanM
                    : taperSpanM + ((lookaheadM - taperSpanM) * (step - 2)) / (samples - 2);
            const t = Math.max(0, Math.min(1, fwd / taperSpanM));
            const taper = t * t * t * (10 + t * (-15 + 6 * t));
            const lat = offsetM * taper;
            const lateralSlope = t < 1 ? Math.atan2(offsetM, taperSpanM) * 0.45 : 0;
            const samplePose = {
                x: egoPose.x + fx * fwd + rightX * lat,
                y: egoPose.y,
                z: egoPose.z + fz * fwd + rightZ * lat,
                // Shifting toward right (+lat) decreases heading slightly; shifting left (-lat) increases heading
                heading: h - lateralSlope,
                lengthM: dims.lengthM,
                widthM: dims.widthM,
                heightM: dims.heightM,
            };
            if (roadbedSpace && roadbedSpace.offroadDepthM(samplePose, dims, maxVergeM) > maxVergeM) {
                clear = false;
                break;
            }
            if (obbIndex.blocker(egoId, samplePose, prev, null, VEHICLE_OBB_MARGIN_M) !== null) {
                clear = false;
                break;
            }
            prev = samplePose;
        }
        if (clear && (!obstacle || passingRoomFor({ egoId, egoPose, obstacle, offsetM, obbIndex }))) {
            return { offsetM, kind: 'bypass' };
        }
    }
    return null;
}

function heapPush(heap, node) {
    let i = heap.length;
    heap.push(node);
    while (i > 0) {
        const parent = (i - 1) >> 1;
        if (heap[parent].f <= node.f) break;
        heap[i] = heap[parent];
        i = parent;
    }
    heap[i] = node;
}

function heapPop(heap) {
    const top = heap[0];
    const last = heap.pop();
    if (heap.length === 0) return top;
    let i = 0;
    while (i * 2 + 1 < heap.length) {
        let child = i * 2 + 1;
        if (child + 1 < heap.length && heap[child + 1].f < heap[child].f) child += 1;
        if (last.f <= heap[child].f) break;
        heap[i] = heap[child];
        i = child;
    }
    heap[i] = last;
    return top;
}

// Budgeted weighted-A* forward/reverse multi-point escape search ported from
// companion lane-traffic simulator (`Search`).
export class EscapeManeuverSearch {
    constructor({
        egoId,
        startPose,
        goalPose,
        vehicleSpec = {},
        obbIndex = null,
        roadbedSpace = null,
        maxNodes = 420,
        maxDistanceM = ESCAPE_MAX_DISTANCE_M,
        weight = 2.0,
        vergeAllowanceM = ESCAPE_VERGE_ALLOWANCE_M,
    }) {
        this.egoId = String(egoId ?? 'ego');
        this.startPose = { ...startPose };
        this.goalPose = { ...goalPose };
        this.dims = vehicleDimensions(vehicleSpec);
        this.vehicleSpec = {
            wheelbaseM: vehicleSpec.wheelbaseM || Math.max(2.2, this.dims.lengthM * 0.58),
            minTurnRadiusM: vehicleSpec.minTurnRadiusM || Math.max(4.6, this.dims.lengthM * 1.12),
        };
        this.obbIndex = obbIndex;
        this.roadbedSpace = roadbedSpace;
        this.maxNodes = maxNodes;
        this.maxDistanceM = maxDistanceM;
        this.weight = weight;
        this.vergeAllowanceM = vergeAllowanceM;
        this.open = [];
        this.visited = new Map();
        this.nodes = 0;
        this.done = false;
        this.result = null;
        heapPush(this.open, {
            pose: this.startPose,
            gear: 1,
            steer: 0,
            cost: 0,
            f: this.weight * this.heuristic(this.startPose),
            poses: [this.startPose],
            parent: null,
        });
    }

    heuristic(pose) {
        const dist = Math.hypot(this.goalPose.x - pose.x, this.goalPose.z - pose.z);
        const dAng = Math.abs(wrapAngle(this.goalPose.heading - pose.heading));
        return dist + dAng * this.vehicleSpec.minTurnRadiusM * 0.75;
    }

    poseClear(pose, prevPose) {
        const body = {
            ...pose,
            y: this.startPose.y,
            lengthM: this.dims.lengthM,
            widthM: this.dims.widthM,
            heightM: this.dims.heightM,
        };
        const prev = {
            ...prevPose,
            y: this.startPose.y,
            lengthM: this.dims.lengthM,
            widthM: this.dims.widthM,
            heightM: this.dims.heightM,
        };
        if (this.roadbedSpace
            && this.roadbedSpace.offroadDepthM(body, this.dims, this.vergeAllowanceM) > this.vergeAllowanceM) {
            return false;
        }
        if (this.obbIndex
            && this.obbIndex.blocker(this.egoId, body, prev, null, VEHICLE_OBB_CONTACT_M) !== null) {
            return false;
        }
        return true;
    }

    advance(budget = 45) {
        if (this.done) return this;
        let remaining = budget;
        while (remaining > 0 && this.open.length > 0 && this.nodes < this.maxNodes) {
            remaining -= 1;
            this.nodes += 1;
            const node = heapPop(this.open);
            const p = node.pose;
            const key = `${Math.round(p.x / 0.7)}:${Math.round(p.z / 0.7)}:${Math.round(wrapAngle(p.heading) / 0.20)}:${node.gear}`;
            if ((this.visited.get(key) ?? Infinity) <= node.cost) continue;
            this.visited.set(key, node.cost);

            if (Math.hypot(this.goalPose.x - p.x, this.goalPose.z - p.z) <= 1.85
                && Math.abs(wrapAngle(this.goalPose.heading - p.heading)) <= 0.42) {
                const chain = [];
                for (let cur = node; cur && cur.parent; cur = cur.parent) chain.push(cur);
                chain.reverse();
                const waypoints = [this.startPose];
                for (const step of chain) {
                    for (let k = 1; k < step.poses.length; k += 1) {
                        waypoints.push({ ...step.poses[k], gear: step.gear });
                    }
                }
                this.result = { kind: 'escape', waypoints, cursor: 0 };
                this.done = true;
                return this;
            }

            for (const gear of [1, -1]) {
                for (const steer of [-1, 0, 1]) {
                    const poses = buildBicyclePrimitive(p, gear, steer, this.vehicleSpec, 1.35);
                    const next = poses[poses.length - 1];
                    if (Math.hypot(next.x - this.startPose.x, next.z - this.startPose.z) > this.maxDistanceM) {
                        continue;
                    }
                    let valid = true;
                    for (let k = 1; k < poses.length; k += 1) {
                        if (!this.poseClear(poses[k], poses[k - 1])) {
                            valid = false;
                            break;
                        }
                    }
                    if (!valid) continue;
                    const offroadPenalty = this.roadbedSpace
                        ? Math.min(this.vergeAllowanceM, this.roadbedSpace.offroadDepthM(next, this.dims, this.vergeAllowanceM)) * 2.5
                        : 0;
                    const stepCost = (gear < 0 ? 1.35 : 1.0)
                        + (gear !== node.gear ? 2.4 : 0)
                        + (steer !== node.steer ? 0.12 : 0)
                        + offroadPenalty;
                    const cost = node.cost + stepCost;
                    heapPush(this.open, {
                        pose: next,
                        gear,
                        steer,
                        cost,
                        f: cost + this.weight * this.heuristic(next),
                        poses,
                        parent: node,
                    });
                }
            }
        }
        if (this.open.length === 0 || this.nodes >= this.maxNodes) {
            this.done = true;
        }
        return this;
    }
}

// Fast cooperative reverse setback when a vehicle is nose-blocked < 1.2 m from
// a stationary obstacle so it can open steering room to swing around it.
export function planReverseSetback({
    egoId,
    egoPose,
    obbIndex,
    roadbedSpace = null,
    vehicleSpec = {},
} = {}) {
    if (!egoPose || !obbIndex) return null;
    const dims = vehicleDimensions(egoPose);
    for (const distanceM of [1.8, 2.8, 0.9]) {
        for (const steerUnit of [0, 0.7, -0.7]) {
            const poses = buildBicyclePrimitive(egoPose, -1, steerUnit, vehicleSpec, distanceM);
            let clear = true;
            for (let i = 1; i < poses.length; i += 1) {
                const sample = { ...poses[i], y: egoPose.y, ...dims };
                const prev = { ...poses[i - 1], y: egoPose.y, ...dims };
                if (roadbedSpace
                    && roadbedSpace.offroadDepthM(sample, dims, ESCAPE_VERGE_ALLOWANCE_M) > ESCAPE_VERGE_ALLOWANCE_M) {
                    clear = false;
                    break;
                }
                if (obbIndex.blocker(egoId, sample, prev, null, VEHICLE_OBB_CONTACT_M) !== null) {
                    clear = false;
                    break;
                }
            }
            if (clear) {
                return { distanceM, steerUnit, targetPose: poses[poses.length - 1] };
            }
        }
    }
    return null;
}
