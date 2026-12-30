// Pluggable NPC vehicle decision-making interface, policy registry, strongly
// connected circulation analyzer, and built-in road & tram driver policies.
//
// Custom intelligence policies can be registered via `registerNpcDriverPolicy`
// and activated globally or per vehicle via `setNpcDriverPolicy(id)`.

import {
    brakingSpeedLimitMps,
    createSeededRng,
    createSimulacijaDriverProfile,
    followingSpeedLimitMps,
    laneReturnBlocked,
    planLateralBypassOffset,
    planReverseSetback,
    updateDriverDelayState,
} from './npc-obstacle-avoidance.js';
import { coordinatedSignalBrakeFactor } from './traffic-signal-controller.js';
import { vehicleObbOverlaps } from './vehicle-obb-collision.js';

// Time after which a car boxed in from both ends pulls out without room to steer.
const SQUEEZE_OUT_AFTER_S = 6;

export const DEFAULT_NPC_ROAD_POLICY_ID = 'simulacija-intersection-turn';
export const WAYPOINT_NPC_ROAD_POLICY_ID = 'waypoint-destination';
export const DEFAULT_NPC_TRAM_POLICY_ID = 'tram-transit-signal';

// Iterative two-pass Kosaraju strongly-connected components ported from
// companion lane-traffic simulator (`circulationRegions`).
// Ensures ambient traffic circulates indefinitely without draining into dead-end stubs.
// Edges from which a vehicle can drive on without end. The rest only lead to a dead
// end, where a car would stand for good and block the street behind it.
export function computeEndlessEdges(edgeIds, getOutgoingEdgeIds) {
    const endless = new Set(edgeIds);
    const previous = new Map([...endless].map(id => [id, []]));
    const waysOn = new Map();
    for (const id of endless) {
        const outs = new Set((getOutgoingEdgeIds(id) || []).filter(to => previous.has(to)));
        waysOn.set(id, outs.size);
        for (const to of outs) previous.get(to).push(id);
    }
    const queue = [...endless].filter(id => waysOn.get(id) === 0);
    while (queue.length) {
        const id = queue.pop();
        endless.delete(id);
        for (const from of previous.get(id)) {
            waysOn.set(from, waysOn.get(from) - 1);
            if (waysOn.get(from) === 0) queue.push(from);
        }
    }
    return endless;
}

export function computeCirculationRegions(edgeIds, getOutgoingEdgeIds) {
    const ids = [...edgeIds];
    const next = new Map();
    const previous = new Map();
    for (const id of ids) {
        previous.set(id, []);
    }
    for (const id of ids) {
        const outs = (getOutgoingEdgeIds(id) || []).filter(to => previous.has(to));
        next.set(id, outs);
        for (const to of outs) {
            previous.get(to).push(id);
        }
    }

    const seen = new Set();
    const order = [];
    for (const startId of ids) {
        if (seen.has(startId)) continue;
        seen.add(startId);
        const stack = [{ id: startId, index: 0 }];
        while (stack.length > 0) {
            const current = stack[stack.length - 1];
            const targets = next.get(current.id) || [];
            if (current.index >= targets.length) {
                order.push(current.id);
                stack.pop();
                continue;
            }
            const to = targets[current.index];
            current.index += 1;
            if (!seen.has(to)) {
                seen.add(to);
                stack.push({ id: to, index: 0 });
            }
        }
    }

    seen.clear();
    const regions = new Map();
    for (let k = order.length - 1; k >= 0; k -= 1) {
        const rootId = order[k];
        if (seen.has(rootId)) continue;
        const component = [rootId];
        seen.add(rootId);
        for (let i = 0; i < component.length; i += 1) {
            const preds = previous.get(component[i]) || [];
            for (let p = 0; p < preds.length; p += 1) {
                const from = preds[p];
                if (!seen.has(from)) {
                    seen.add(from);
                    component.push(from);
                }
            }
        }
        if (component.length > 1 || (next.get(rootId) || []).includes(rootId)) {
            for (const member of component) {
                regions.set(member, rootId);
            }
        }
    }
    return regions;
}

// Shared motion decision step used by road policies: combines coordinated traffic
// lights, simulacija bumper headway, red-light patience gating, swept-OBB lateral
// obstacle bypass, and cooperative reverse setback when nose-wedged.
function computeSimulacijaRoadMotion(ctx, dt) {
    const {
        vehicleId = 'npc',
        pose,
        // Where the car's body is when it trails the pose that follows the route.
        bodyPose = null,
        cruiseSpeedMps = 10,
        currentSpeedMps = 0,
        signalFactor = 1,
        signals = null,
        elapsedSeconds = 0,
        inLaneClearanceM = Infinity,
        forwardConflict = null,
        obbIndex = null,
        roadbedSpace = null,
        isEmergency = false,
        driver: providedDriver = null,
        rng = Math.random,
        nowS = 0,
    } = ctx;

    const driver = providedDriver || createSimulacijaDriverProfile(rng, nowS);
    const evaluatedSignalFactor = Array.isArray(signals) && signals.length > 0
        ? Math.min(signalFactor, coordinatedSignalBrakeFactor({
            vehicleX: pose?.x,
            vehicleZ: pose?.z,
            heading: pose?.heading,
            fwdX: pose?.fwdX,
            fwdZ: pose?.fwdZ,
            signals,
            elapsedSeconds,
            isEmergency,
        }))
        : signalFactor;

    const waitingAtRedSignal = !isEmergency && evaluatedSignalFactor < 0.32;
    let targetSpeedMps = Math.max(0, cruiseSpeedMps * Math.max(0, Math.min(1, evaluatedSignalFactor)));

    // 1. In-lane car-following speed limit
    if (Number.isFinite(inLaneClearanceM)) {
        const followCap = followingSpeedLimitMps(driver, currentSpeedMps, inLaneClearanceM, Math.max(0.01, dt));
        targetSpeedMps = Math.min(targetSpeedMps, followCap);
    }

    // 2. Oriented-OBB forward conflict speed limit
    let stationaryObstacleAhead = false;
    if (forwardConflict) {
        const desiredStopGapM = Math.min(2.4, Math.max(1.2, driver.gapM * 0.45));
        const netGapM = forwardConflict.gapM - desiredStopGapM;
        if (netGapM <= 0) {
            targetSpeedMps = 0;
        } else {
            const conflictCap = followingSpeedLimitMps(driver, currentSpeedMps, netGapM, Math.max(0.01, dt));
            const leaderSpeedMps = (Number(forwardConflict.otherSpeedMps) || 0)
                * Math.max(0, Number(forwardConflict.headDot) || 0);
            targetSpeedMps = Math.min(
                targetSpeedMps, conflictCap, brakingSpeedLimitMps(netGapM, leaderSpeedMps),
            );
        }
        const bypassable = forwardConflict.isStalledBypassable !== undefined
            ? forwardConflict.isStalledBypassable
            : forwardConflict.isStatic;
        if (bypassable && forwardConflict.gapM <= 9.5 && !waitingAtRedSignal) {
            stationaryObstacleAhead = true;
        }
    }

    const { shouldHonk } = updateDriverDelayState(driver, {
        dt,
        movedDistanceM: Math.abs(currentSpeedMps) * dt,
        waitingAtRedSignal,
        rng,
        nowS,
    });

    // 3. Active reverse setback playback (when nose-wedged right up against a stationary obstacle)
    if (driver.reverseDistanceLeftM > 0.02) {
        const stepBackM = Math.min(driver.reverseDistanceLeftM, 1.85 * dt);
        driver.reverseDistanceLeftM = Math.max(0, driver.reverseDistanceLeftM - stepBackM);
        return {
            driver,
            targetSpeedMps: 0,
            reverseSpeedMps: 1.85,
            reverseSteerUnit: driver.reverseSteerUnit,
            lateralOffsetM: driver.bypassOffsetM,
            shouldHonk,
            maneuverKind: 'yield-reverse',
        };
    }

    // 3b. Deterministic deadlock creep: if stalled > 3 s at a non-red angled conflict
    // with safe bumper margin and higher priority, creep cautiously so junctions never freeze.
    let deadlockCreep = false;
    if (!waitingAtRedSignal && forwardConflict && !forwardConflict.waitingAtRed
        && driver.stuckForS >= 3.0 && forwardConflict.gapM >= 0.45
        && Number.isFinite(forwardConflict.headDot) && forwardConflict.headDot < 0.72) {
        const otherPrio = Number.isFinite(forwardConflict.priority) ? forwardConflict.priority : 0.5;
        const otherStuck = Number(forwardConflict.stuckForS) || 0;
        if (driver.priority > otherPrio || driver.stuckForS > otherStuck + 2.0) {
            targetSpeedMps = Math.max(targetSpeedMps, Math.min(cruiseSpeedMps * 0.45, 2.6));
            deadlockCreep = true;
        }
    }

    // 4. Simulacija obstacle-avoidance intelligence: if held up by a stationary
    // obstacle (NOT a red traffic light!) beyond reaction time, probe a swept-OBB
    // lateral bypass corridor, or reverse slightly first if nose-blocked.
    if (stationaryObstacleAhead
        && driver.stuckForS >= driver.reactionS
        && nowS >= driver.nextTryAtS
        && Math.abs(driver.bypassTargetM) < 0.1) {
        const bypass = planLateralBypassOffset({
            egoId: vehicleId,
            egoPose: pose,
            obbIndex,
            roadbedSpace,
            obstacleGapM: forwardConflict?.gapM,
            obstacleId: forwardConflict?.id,
        });
        // A real body has to steer out, so it needs room ahead of it to do so. It backs
        // up to get that room, and squeezes out only when a queue behind leaves none.
        const gapM = forwardConflict.gapM;
        const roomToSteerM = bodyPose ? 2 : 0;
        const setback = !(bypass && gapM >= roomToSteerM) && gapM < Math.max(1.15, roomToSteerM)
            && driver.stuckForS >= driver.reactionS + 1.2
            ? planReverseSetback({ egoId: vehicleId, egoPose: pose, obbIndex, roadbedSpace })
            : null;
        if (setback) {
            driver.reverseDistanceLeftM = setback.distanceM;
            driver.reverseSteerUnit = setback.steerUnit;
            driver.nextTryAtS = nowS + 2.0;
        } else if (bypass && (gapM >= roomToSteerM || driver.stuckForS >= driver.reactionS + SQUEEZE_OUT_AFTER_S)) {
            driver.bypassTargetM = bypass.offsetM;
            driver.bypassHoldUntilS = nowS + 4.2;
            driver.nextTryAtS = nowS + 2.5;
        } else {
            driver.nextTryAtS = nowS + 1.6;
        }
    }

    // Release lateral bypass smoothly once past the obstacle and hold window expires
    if (Math.abs(driver.bypassTargetM) > 0.05 && !stationaryObstacleAhead && nowS >= driver.bypassHoldUntilS) {
        driver.bypassTargetM = 0;
    }

    // A car returns to its lane while it rolls, and only once the lane beside it is free.
    const returning = Math.abs(driver.bypassTargetM) < 0.05 && Math.abs(driver.bypassOffsetM) > 0.05;
    const mayShift = !returning || (currentSpeedMps > 0.5 && [pose, bodyPose].every(egoPose => !laneReturnBlocked({
        egoId: vehicleId, egoPose, offsetM: driver.bypassOffsetM, speedMps: currentSpeedMps, obbIndex,
    })));
    const maxLateralStep = mayShift ? 1.95 * Math.max(0.001, dt) : 0;
    const latDelta = driver.bypassTargetM - driver.bypassOffsetM;
    driver.bypassOffsetM = Math.abs(latDelta) <= maxLateralStep
        ? driver.bypassTargetM
        : driver.bypassOffsetM + Math.sign(latDelta) * maxLateralStep;

    // Once laterally displaced past half a lane width, allow cautious bypass creep speed
    // around the stationary obstacle, but never up to one that stands on the shifted path.
    if (stationaryObstacleAhead && Math.abs(driver.bypassOffsetM) >= 2.1 && !waitingAtRedSignal) {
        const creepSpeedMps = Math.min(cruiseSpeedMps * 0.55, 4.8, brakingSpeedLimitMps(forwardConflict.gapM - 0.8));
        targetSpeedMps = Math.max(targetSpeedMps, creepSpeedMps);
    }

    return {
        driver,
        targetSpeedMps,
        reverseSpeedMps: 0,
        reverseSteerUnit: 0,
        lateralOffsetM: driver.bypassOffsetM,
        shouldHonk,
        waitingAtRedSignal,
        maneuverKind: deadlockCreep ? 'deadlock-creep' : (Math.abs(driver.bypassOffsetM) > 0.2 ? 'bypass' : null),
    };
}

// ─── Built-in Policy 1: Strongly-Connected Intersection Turn Policy (Default) ───

export const SimulacijaIntersectionTurnPolicy = Object.freeze({
    id: DEFAULT_NPC_ROAD_POLICY_ID,
    label: 'Simulacija intersection turn & obstacle avoidance',

    createDriverState(vehicle, rng = Math.random, nowS = 0) {
        return createSimulacijaDriverProfile(rng, nowS);
    },

    chooseNextEdge({
        currentEdgeId,
        candidates = [],
        regions = null,
        isBus = false,
    } = {}, rng = Math.random) {
        if (!Array.isArray(candidates) || candidates.length === 0) return null;
        if (candidates.length === 1) return candidates[0];

        // Keep vehicles inside their strongly-connected circulation region when known
        let pool = candidates;
        if (regions instanceof Map && currentEdgeId != null) {
            const curRegion = regions.get(currentEdgeId);
            if (curRegion != null) {
                const inRegion = candidates.filter(c => regions.get(c.id ?? c.edgeIdx ?? c.segIdx) === curRegion);
                if (inRegion.length > 0) pool = inRegion;
            }
        }
        // Prefer candidates that have downstream continuations over dead-end leaves
        const continuing = pool.filter(c => c.hasContinuation !== false);
        if (continuing.length > 0) pool = continuing;

        // Buses favor straighter arterial continuations (turnAngleRad near 0)
        if (isBus && pool.some(c => Number.isFinite(c.turnAngleRad))) {
            const sorted = [...pool].sort((a, b) => Math.abs(a.turnAngleRad || 0) - Math.abs(b.turnAngleRad || 0));
            return sorted[rng() < 0.78 ? 0 : Math.floor(rng() * sorted.length)];
        }
        return pool[Math.floor(rng() * pool.length)];
    },

    decideMotion(ctx, dt) {
        return computeSimulacijaRoadMotion(ctx, dt);
    },
});

// ─── Built-in Policy 2: Random City A→B Destination Waypoint Policy ─────────

export const WaypointDestinationPolicy = Object.freeze({
    id: WAYPOINT_NPC_ROAD_POLICY_ID,
    label: 'Random city A-to-B destination routing & obstacle avoidance',

    createDriverState(vehicle, rng = Math.random, nowS = 0) {
        return createSimulacijaDriverProfile(rng, nowS);
    },

    chooseNextEdge({
        currentEdgeId,
        candidates = [],
        regions = null,
        driver = null,
        sampleRandomDestination = null,
    } = {}, rng = Math.random) {
        if (!Array.isArray(candidates) || candidates.length === 0) return null;
        let pool = candidates;
        if (regions instanceof Map && currentEdgeId != null) {
            const curRegion = regions.get(currentEdgeId);
            if (curRegion != null) {
                const inRegion = candidates.filter(c => regions.get(c.id ?? c.edgeIdx ?? c.segIdx) === curRegion);
                if (inRegion.length > 0) pool = inRegion;
            }
        }
        const continuing = pool.filter(c => c.hasContinuation !== false);
        if (continuing.length > 0) pool = continuing;

        if (driver) {
            const needNewTarget = !driver.destinationPoint
                || (Number.isFinite(pool[0]?.endX)
                    && Math.hypot(pool[0].endX - driver.destinationPoint.x, pool[0].endZ - driver.destinationPoint.z) < 28);
            if (needNewTarget && typeof sampleRandomDestination === 'function') {
                driver.destinationPoint = sampleRandomDestination(rng);
            }
            if (driver.destinationPoint && pool.every(c => Number.isFinite(c.endX) && Number.isFinite(c.endZ))) {
                const tx = driver.destinationPoint.x;
                const tz = driver.destinationPoint.z;
                let best = pool[0];
                let bestDistSq = Infinity;
                for (let i = 0; i < pool.length; i += 1) {
                    const c = pool[i];
                    const dSq = (c.endX - tx) ** 2 + (c.endZ - tz) ** 2;
                    if (dSq < bestDistSq) {
                        bestDistSq = dSq;
                        best = c;
                    }
                }
                return best;
            }
        }
        return pool[Math.floor(rng() * pool.length)];
    },

    decideMotion(ctx, dt) {
        return computeSimulacijaRoadMotion(ctx, dt);
    },
});

// ─── Built-in Policy 3: Tram Transit, Coordinated Signal & Track-Obstacle Policy ───

export const TramTransitSignalPolicy = Object.freeze({
    id: DEFAULT_NPC_TRAM_POLICY_ID,
    label: 'Tram transit stops, traffic-light compliance & track obstacle braking',

    decideTramMotion({
        tramX,
        tramY = null,
        tramZ,
        fwdX,
        fwdZ,
        cruiseSpeedMps = 9.0,
        currentSpeedMps = 0,
        signals = [],
        signalFactorOverride = null,
        elapsedSeconds = 0,
        obbIndex = null,
        pathSamples = null,
        sectionLengthM = 0, // of the section the path samples describe, nose at tramX/Z
        headSection = null, // where the first section stands: { x, z, fwdX, fwdZ, lengthM }
        selfId = 'tram',
        tramWidthM = 2.4,
        tramFrontOffsetM = 0,
        bellCooldownS = 0,
    } = {}) {
        const noseX = Number(tramX) + Number(fwdX) * tramFrontOffsetM;
        const noseZ = Number(tramZ) + Number(fwdZ) * tramFrontOffsetM;

        const sigFactor = Number.isFinite(signalFactorOverride)
            ? signalFactorOverride
            : coordinatedSignalBrakeFactor({
                vehicleX: noseX,
                vehicleZ: noseZ,
                fwdX,
                fwdZ,
                signals,
                elapsedSeconds,
                detectDistanceM: 21,
                stopLineOffsetM: 3.2,
                lateralToleranceM: 6.0,
            });

        let targetSpeedMps = cruiseSpeedMps * Math.max(0, Math.min(1, sigFactor));
        let blockedByObstacle = false;
        let obstacleId = null;
        let shouldRingBell = false;

        if (obbIndex) {
            const nose = {
                x: noseX - Number(fwdX) * sectionLengthM * 0.5,
                y: tramY,
                z: noseZ - Number(fwdZ) * sectionLengthM * 0.5,
                fwdX,
                fwdZ,
                // Probe from front bogie/bumper forward along the rail corridor
                lengthM: sectionLengthM || 2.0,
                widthM: tramWidthM,
                heightM: 3.3,
            };
            // Waiting would not undo contact with a vehicle that is against its side.
            const besideHead = (id, other) => Boolean(headSection)
                && (Number(other.x) - noseX) * fwdX + (Number(other.z) - noseZ) * fwdZ < -1
                && vehicleObbOverlaps({ ...headSection, y: tramY, widthM: tramWidthM, heightM: 3.3 }, other, 0);
            // The rails say where the tram goes; its heading only does on a straight.
            const conflict = pathSamples?.length
                ? obbIndex.nearestPathConflict(nose, pathSamples, { selfId, lateralMarginM: 0.32, ignore: besideHead })
                : obbIndex.nearestForwardConflict(nose, { selfId, lookaheadM: 16.5, lateralMarginM: 0.32 });
            if (conflict) {
                blockedByObstacle = true;
                obstacleId = conflict.id;
                const stopMarginM = 2.4;
                if (conflict.gapM <= stopMarginM) {
                    targetSpeedMps = 0;
                } else {
                    const frac = Math.max(0, Math.min(1, (conflict.gapM - stopMarginM) / 14.0));
                    targetSpeedMps = Math.min(targetSpeedMps, cruiseSpeedMps * frac);
                }
                if (bellCooldownS <= 0 && (currentSpeedMps > 1.2 || conflict.gapM < 6.0)) {
                    shouldRingBell = true;
                }
            }
        }

        return {
            targetSpeedMps,
            signalFactor: sigFactor,
            blockedBySignal: sigFactor < 0.25,
            blockedByObstacle,
            obstacleId,
            shouldRingBell,
        };
    },
});

// ─── Global Pluggable Policy Registry ───────────────────────────────────────

const policyRegistry = new Map([
    [SimulacijaIntersectionTurnPolicy.id, SimulacijaIntersectionTurnPolicy],
    [WaypointDestinationPolicy.id, WaypointDestinationPolicy],
    [TramTransitSignalPolicy.id, TramTransitSignalPolicy],
]);

let activeRoadPolicyId = DEFAULT_NPC_ROAD_POLICY_ID;
let activeTramPolicyId = DEFAULT_NPC_TRAM_POLICY_ID;

export function registerNpcDriverPolicy(policy) {
    const id = String(policy?.id || '').trim();
    if (!id) throw new Error('NpcDriverPolicy requires a non-empty string id');
    if (typeof policy.chooseNextEdge !== 'function' && typeof policy.decideTramMotion !== 'function') {
        throw new Error(`NpcDriverPolicy '${id}' must implement chooseNextEdge or decideTramMotion`);
    }
    policyRegistry.set(id, policy);
    return policy;
}

export function setNpcDriverPolicy(policyId, { domain = 'road' } = {}) {
    const id = String(policyId || '').trim();
    if (!policyRegistry.has(id)) return false;
    if (domain === 'tram') activeTramPolicyId = id;
    else activeRoadPolicyId = id;
    return true;
}

export function getNpcDriverPolicy(policyId = null, { domain = 'road' } = {}) {
    if (policyId === 'road' || policyId === 'tram') {
        return getNpcDriverPolicy(null, { domain: policyId });
    }
    if (policyId && policyRegistry.has(String(policyId))) {
        return policyRegistry.get(String(policyId));
    }
    const fallbackId = domain === 'tram' ? activeTramPolicyId : activeRoadPolicyId;
    return policyRegistry.get(fallbackId) || SimulacijaIntersectionTurnPolicy;
}

export function listNpcDriverPolicies() {
    return [...policyRegistry.values()].map(p => ({
        id: p.id,
        label: p.label || p.id,
    }));
}

export { createSeededRng };
