// Pure, city-agnostic driving rules infraction tracker and A->B / instructor
// driving exam evaluator. Zero DOM or Three.js dependencies.

import { finiteOrNull } from './math.js';

const DEG_TO_RAD = Math.PI / 180;
const EARTH_RADIUS_M = 6378137;

function clamp(v, lo, hi) {
    return Math.max(lo, Math.min(hi, v));
}

function segmentsIntersect2D(ax, az, bx, bz, cx, cz, dx, dz) {
    const abx = bx - ax;
    const abz = bz - az;
    const cdx = dx - cx;
    const cdz = dz - cz;
    const denom = abx * cdz - abz * cdx;
    if (Math.abs(denom) < 1e-8) return false;
    const acx = cx - ax;
    const acz = cz - az;
    const t = (acx * cdz - acz * cdx) / denom;
    const u = (acx * abz - acz * abx) / denom;
    return t >= 0 && t <= 1 && u >= 0 && u <= 1;
}

function nearestPointOnPolylineXZ(points, px, pz) {
    if (!Array.isArray(points) || points.length < 2) return null;
    let best = null;
    for (let i = 1; i < points.length; i += 1) {
        const a = points[i - 1];
        const b = points[i];
        const ax = Array.isArray(a) ? a[0] : a.x;
        const az = Array.isArray(a) ? a[1] : a.z;
        const bx = Array.isArray(b) ? b[0] : b.x;
        const bz = Array.isArray(b) ? b[1] : b.z;
        const dx = bx - ax;
        const dz = bz - az;
        const lenSq = dx * dx + dz * dz;
        if (lenSq < 1e-6) continue;
        const t = clamp(((px - ax) * dx + (pz - az) * dz) / lenSq, 0, 1);
        const qx = ax + dx * t;
        const qz = az + dz * t;
        const dist = Math.hypot(px - qx, pz - qz);
        if (!best || dist < best.dist) {
            const len = Math.sqrt(lenSq);
            best = { dist, qx, qz, tx: dx / len, tz: dz / len };
        }
    }
    return best;
}

export function geoDistanceM(latA, lonA, latB, lonB) {
    const cosLat = Math.cos(((latA + latB) * 0.5) * DEG_TO_RAD);
    const dx = (lonB - lonA) * DEG_TO_RAD * EARTH_RADIUS_M * cosLat;
    const dz = (latA - latB) * DEG_TO_RAD * EARTH_RADIUS_M;
    return Math.hypot(dx, dz);
}

export function geoBearingDeg(latA, lonA, latB, lonB) {
    const cosLat = Math.cos(((latA + latB) * 0.5) * DEG_TO_RAD);
    const dx = (lonB - lonA) * DEG_TO_RAD * EARTH_RADIUS_M * cosLat;
    const dy = (latB - latA) * DEG_TO_RAD * EARTH_RADIUS_M;
    return ((Math.atan2(dx, dy) * 180 / Math.PI) + 360) % 360;
}

const SIGNAL_LATERAL_M = 9.5;
const STANDING_AFTER_S = 0.5;

// How squarely a signal faces a driver: 1 = head on, 0 = sideways, below 0 = from
// behind. Signals without a known face are judged by the line of their road alone.
function signalFacing(sig, fwdX, fwdZ) {
    if (Number.isFinite(sig.oncomingFaceX) && Number.isFinite(sig.oncomingFaceZ)) {
        const facing = -(fwdX * sig.oncomingFaceX + fwdZ * sig.oncomingFaceZ);
        return sig.bidirectional ? Math.abs(facing) : facing;
    }
    const dirX = Number.isFinite(sig.roadX) ? sig.roadX : Math.cos(sig.yaw || 0);
    const dirZ = Number.isFinite(sig.roadZ) ? sig.roadZ : -Math.sin(sig.yaw || 0);
    return Math.abs(fwdX * dirX + fwdZ * dirZ);
}

// Where roads merge at a shallow angle the neighbour's signal nearly faces the
// driver too. The one facing them best is theirs.
function facingByController(signals, { x, z, fwdX, fwdZ }) {
    const best = new Map();
    for (const sig of signals) {
        if (!sig?.controllerId) continue;
        const dx = sig.x - x;
        const dz = sig.z - z;
        const along = dx * fwdX + dz * fwdZ;
        if (!(along > -10 && along < 36) || Math.abs(dz * fwdX - dx * fwdZ) > SIGNAL_LATERAL_M) continue;
        best.set(sig.controllerId, Math.max(best.get(sig.controllerId) ?? 0, signalFacing(sig, fwdX, fwdZ)));
    }
    return best;
}

export function createDrivingRulesTracker({
    speedToleranceKph = 5,
    speedHoldSeconds = 2.0,
    wrongWayHoldSeconds = 1.4,
    wrongWayMinDistM = 5.0,
    crashForceThreshold = 1400,
    defaultSpeedLimitKph = 50,
    onInfraction = null,
} = {}) {
    const counts = {
        redLight: 0,
        solidLine: 0,
        wrongWay: 0,
        crash: 0,
        speeding: 0,
    };
    const recentEvents = [];
    const cooldownUntil = {
        solidLine: 0,
        wrongWay: 0,
        crash: 0,
        speeding: 0,
    };
    const signalCooldownUntil = new Map();
    const prevSignalAlong = new Map();

    let prevPos = null;
    let prevImpactCount = null;
    let stoodForS = 0;
    let pushedUntilS = -Infinity;
    let prevHealth = null;
    let speedingDurationS = 0;
    let wrongWayDurationS = 0;
    let wrongWayDistM = 0;
    let currentSpeedLimitKph = defaultSpeedLimitKph;
    let isSpeeding = false;
    let isWrongWay = false;
    let totalSeconds = 0;

    function record(type, nowS, detail = {}) {
        if (!Object.prototype.hasOwnProperty.call(counts, type)) return null;
        counts[type] += 1;
        const ev = {
            id: `${type}:${counts[type]}:${Math.round(nowS * 10)}`,
            type,
            atS: Number(nowS.toFixed(1)),
            detail,
        };
        recentEvents.unshift(ev);
        if (recentEvents.length > 30) recentEvents.length = 30;
        if (typeof onInfraction === 'function') {
            try { onInfraction(ev); } catch (_err) { /* ignore listener errors */ }
        }
        return ev;
    }

    function update({
        dt = 0.05,
        nowS = null,
        x,
        z,
        headingDeg = 0,
        speedMps = 0,
        speedKmh = null,
        gear = 'D',
        health = null,
        impactCount = 0,
        lastImpactForce = 0,
        topology = null,
        signals = null,
    } = {}) {
        const stepDt = Math.max(0.001, Math.min(0.5, Number(dt) || 0.05));
        totalSeconds += stepDt;
        const t = finiteOrNull(nowS) ?? totalSeconds;

        if (!Number.isFinite(x) || !Number.isFinite(z)) {
            return getSnapshot();
        }
        const absSpeedMps = Math.abs(Number(speedMps) || 0);
        const speedKmhNum = finiteOrNull(speedKmh);
        const resolvedSpeedKmh = speedKmhNum != null
            ? Math.abs(speedKmhNum)
            : absSpeedMps * 3.6;
        const headingRad = (Number(headingDeg) || 0) * DEG_TO_RAD;
        // Compass heading: 0 = North (-Z), 90 = East (+X), 180 = South (+Z)
        const fwdX = Math.sin(headingRad);
        const fwdZ = -Math.cos(headingRad);

        // 1. Crash detection via physics impact history delta OR vehicle health drop
        const impCount = Math.max(0, Number(impactCount) || 0);
        const curHealth = finiteOrNull(health);
        let crashed = false;
        let crashDetail = {};
        if (prevImpactCount === null) {
            prevImpactCount = impCount;
        } else if (impCount > prevImpactCount) {
            prevImpactCount = impCount;
            const force = Number(lastImpactForce) || 0;
            if (force === 0 || force >= crashForceThreshold || (curHealth !== null && prevHealth !== null && curHealth < prevHealth - 1)) {
                crashed = true;
                crashDetail = { forceN: Math.round(force) };
            }
        }
        if (curHealth !== null) {
            if (prevHealth !== null && (prevHealth - curHealth) >= 3) {
                crashed = true;
                crashDetail = { ...crashDetail, damage: Math.round(prevHealth - curHealth) };
            }
            prevHealth = curHealth;
        }
        // Being hit while standing is the other driver's fault, and so is whatever
        // the car is pushed into right after.
        if (crashed && stoodForS >= STANDING_AFTER_S) {
            pushedUntilS = t + 2.0;
        } else if (crashed && t >= cooldownUntil.crash) {
            cooldownUntil.crash = t + 2.0;
            record('crash', t, crashDetail);
        }
        if (absSpeedMps <= 0.5) stoodForS += stepDt;
        else if (t >= pushedUntilS) stoodForS = 0;

        // 2. Lane matching (speed limit + wrong-way driving)
        const lanes = Array.isArray(topology?.lanes) ? topology.lanes : [];
        let nearestSameDir = null;
        let nearestOppDir = null;
        let nearestAny = null;
        for (let i = 0; i < lanes.length; i += 1) {
            const lane = lanes[i];
            if (!lane?.points || lane.points.length < 2) continue;
            if (lane.kind === 'foot' || lane.kind === 'cycle') continue;
            const hit = nearestPointOnPolylineXZ(lane.points, x, z);
            if (!hit || hit.dist > 4.2) continue;
            const align = fwdX * hit.tx + fwdZ * hit.tz;
            if (!nearestAny || hit.dist < nearestAny.dist) {
                nearestAny = { dist: hit.dist, lane, align };
            }
            if (align >= 0.35 && (!nearestSameDir || hit.dist < nearestSameDir.dist)) {
                nearestSameDir = { dist: hit.dist, lane, align };
            }
            if (align <= -0.55 && (!nearestOppDir || hit.dist < nearestOppDir.dist)) {
                nearestOppDir = { dist: hit.dist, lane, align };
            }
        }

        const activeLane = nearestSameDir?.lane || nearestAny?.lane || null;
        const laneLimit = finiteOrNull(activeLane?.speedKph);
        currentSpeedLimitKph = laneLimit != null
            ? laneLimit
            : defaultSpeedLimitKph;

        // 3. Speeding detection
        const overLimit = resolvedSpeedKmh > (currentSpeedLimitKph + speedToleranceKph);
        isSpeeding = overLimit;
        if (overLimit) {
            speedingDurationS += stepDt;
            if (speedingDurationS >= speedHoldSeconds && t >= cooldownUntil.speeding) {
                cooldownUntil.speeding = t + 7.0;
                speedingDurationS = 0;
                record('speeding', t, {
                    speedKmh: Math.round(resolvedSpeedKmh),
                    limitKph: Math.round(currentSpeedLimitKph),
                });
            }
        } else {
            speedingDurationS = Math.max(0, speedingDurationS - stepDt * 2);
        }

        // 4. Wrong-way driving (ignore reverse gear maneuvers)
        const movingForward = gear !== 'R' && (Number(speedMps) || 0) >= 1.5;
        const currentlyWrongWay = movingForward
            && Boolean(nearestOppDir)
            && nearestOppDir.dist <= 2.6
            && (!nearestSameDir || nearestSameDir.dist > 2.4);
        isWrongWay = currentlyWrongWay;
        if (currentlyWrongWay) {
            wrongWayDurationS += stepDt;
            wrongWayDistM += absSpeedMps * stepDt;
            if (wrongWayDurationS >= wrongWayHoldSeconds
                && wrongWayDistM >= wrongWayMinDistM
                && t >= cooldownUntil.wrongWay) {
                cooldownUntil.wrongWay = t + 6.0;
                wrongWayDurationS = 0;
                wrongWayDistM = 0;
                record('wrongWay', t, { laneId: nearestOppDir.lane?.id || null });
            }
        } else {
            wrongWayDurationS = Math.max(0, wrongWayDurationS - stepDt * 2);
            if (wrongWayDurationS <= 0.05) wrongWayDistM = 0;
        }

        // 5. Solid line crossing detection
        if (prevPos && absSpeedMps >= 1.0 && t >= cooldownUntil.solidLine) {
            const movedM = Math.hypot(x - prevPos.x, z - prevPos.z);
            if (movedM >= 0.08 && movedM <= 18) {
                const solidLines = Array.isArray(topology?.solidLines) ? topology.solidLines : [];
                let crossed = false;
                for (let i = 0; i < solidLines.length && !crossed; i += 1) {
                    const pts = solidLines[i]?.points;
                    if (!Array.isArray(pts) || pts.length < 2) continue;
                    for (let k = 1; k < pts.length; k += 1) {
                        const a = pts[k - 1];
                        const b = pts[k];
                        const ax = Array.isArray(a) ? a[0] : a.x;
                        const az = Array.isArray(a) ? a[1] : a.z;
                        const bx = Array.isArray(b) ? b[0] : b.x;
                        const bz = Array.isArray(b) ? b[1] : b.z;
                        if (Math.min(ax, bx) > Math.max(prevPos.x, x) + 0.5
                            || Math.max(ax, bx) < Math.min(prevPos.x, x) - 0.5
                            || Math.min(az, bz) > Math.max(prevPos.z, z) + 0.5
                            || Math.max(az, bz) < Math.min(prevPos.z, z) - 0.5) {
                            continue;
                        }
                        if (segmentsIntersect2D(prevPos.x, prevPos.z, x, z, ax, az, bx, bz)) {
                            crossed = true;
                            break;
                        }
                    }
                }
                if (crossed) {
                    cooldownUntil.solidLine = t + 3.5;
                    record('solidLine', t, {});
                }
            }
        }

        // 6. Red light violation detection
        if (Array.isArray(signals) && signals.length > 0 && absSpeedMps >= 1.2) {
            const ownFacing = facingByController(signals, { x, z, fwdX, fwdZ });
            for (let i = 0; i < signals.length; i += 1) {
                const sig = signals[i];
                if (!sig || !Number.isFinite(sig.x) || !Number.isFinite(sig.z)) continue;
                const sigId = String(sig.id ?? `${Math.round(sig.x)}:${Math.round(sig.z)}`);
                const dx = sig.x - x;
                const dz = sig.z - z;
                if (dx * dx + dz * dz > 36 * 36) {
                    prevSignalAlong.delete(sigId);
                    continue;
                }
                // Distance ahead along vehicle forward direction (positive = approaching signal, negative = passed)
                const along = dx * fwdX + dz * fwdZ;
                const lateral = Math.abs(-dx * fwdZ + dz * fwdX);
                const facing = signalFacing(sig, fwdX, fwdZ);
                const prevAlong = prevSignalAlong.get(sigId);
                prevSignalAlong.set(sigId, along);

                if (sig.state === 0
                    && lateral <= SIGNAL_LATERAL_M
                    && facing >= 0.45
                    && facing > (ownFacing.get(sig.controllerId) ?? 0) - 0.1
                    && Number.isFinite(prevAlong)
                    && prevAlong > 0.5
                    && prevAlong <= 14.0
                    && along <= 0.5
                    && t >= (signalCooldownUntil.get(sigId) || 0)) {
                    signalCooldownUntil.set(sigId, t + 8.0);
                    record('redLight', t, { signalId: sigId });
                }
            }
        }

        prevPos = { x, z };
        return getSnapshot();
    }

    function reset() {
        counts.redLight = 0;
        counts.solidLine = 0;
        counts.wrongWay = 0;
        counts.crash = 0;
        counts.speeding = 0;
        recentEvents.length = 0;
        cooldownUntil.solidLine = 0;
        cooldownUntil.wrongWay = 0;
        cooldownUntil.crash = 0;
        cooldownUntil.speeding = 0;
        signalCooldownUntil.clear();
        prevSignalAlong.clear();
        prevPos = null;
        prevImpactCount = null;
        stoodForS = 0;
        pushedUntilS = -Infinity;
        prevHealth = null;
        speedingDurationS = 0;
        wrongWayDurationS = 0;
        wrongWayDistM = 0;
        isSpeeding = false;
        isWrongWay = false;
        totalSeconds = 0;
    }

    function getSnapshot() {
        const total = counts.redLight + counts.solidLine + counts.wrongWay + counts.crash + counts.speeding;
        return {
            counts: { ...counts },
            total,
            currentSpeedLimitKph,
            isSpeeding,
            isWrongWay,
            recentEvents: recentEvents.slice(),
        };
    }

    return { update, reset, getSnapshot };
}

// ─── Driving Trial (A->B) & Interactive Driving Instructor Evaluator ───────

export function createDrivingExamSession({
    mode = 'free', // 'free' | 'trial' | 'instructor'
    route = null,
    targetRadiusM = 22,
} = {}) {
    const waypoints = Array.isArray(route?.waypoints) ? route.waypoints : [];
    let stepIndex = 0;
    let status = mode === 'free' ? 'free' : (waypoints.length > 0 ? 'active' : 'free');
    let elapsedS = 0;
    let missedBlinkers = 0;
    let blinkerConfirmedForStep = false;
    let lastNotice = null;
    const feedbackLog = [];

    function pushNotice(code, meta = {}) {
        lastNotice = { code, atS: Number(elapsedS.toFixed(1)), meta };
        feedbackLog.unshift(lastNotice);
        if (feedbackLog.length > 20) feedbackLog.length = 20;
    }

    function update({
        dt = 0.05,
        lat,
        lon,
        turnSignal = 'off',
        rulesSnapshot = null,
    } = {}) {
        if (status !== 'active' || waypoints.length === 0) return getState();
        elapsedS += Math.max(0.001, Math.min(0.5, Number(dt) || 0.05));
        if (!Number.isFinite(lat) || !Number.isFinite(lon)) return getState();

        const target = waypoints[stepIndex];
        const distM = geoDistanceM(lat, lon, target.lat, target.lon);
        const bearingDeg = geoBearingDeg(lat, lon, target.lat, target.lon);

        // In instructor mode, track whether driver signals left/right within 85 m of a turn waypoint
        if (mode === 'instructor' && distM <= 85) {
            if (target.maneuver === 'left' && turnSignal === 'left') blinkerConfirmedForStep = true;
            if (target.maneuver === 'right' && turnSignal === 'right') blinkerConfirmedForStep = true;
        }

        const radius = Number(target.radiusM) || targetRadiusM;
        let reachedIndex = -1;
        if (distM <= radius) {
            reachedIndex = stepIndex;
        } else if (stepIndex + 1 < waypoints.length) {
            // If driver took an outer lane or bypass slightly wide of stepIndex and already
            // entered the next waypoint's zone, advance cleanly instead of stalling forever.
            const nextWp = waypoints[stepIndex + 1];
            const nextRadius = Number(nextWp.radiusM) || targetRadiusM;
            if (geoDistanceM(lat, lon, nextWp.lat, nextWp.lon) <= nextRadius) {
                reachedIndex = stepIndex + 1;
            }
        }
        if (reachedIndex >= 0) {
            if (mode === 'instructor'
                && (target.maneuver === 'left' || target.maneuver === 'right')
                && !blinkerConfirmedForStep) {
                missedBlinkers += 1;
                pushNotice('missed-blinker', { maneuver: target.maneuver, label: target.label || '' });
            } else if (reachedIndex < waypoints.length - 1) {
                pushNotice('step-complete', { stepIndex: reachedIndex, label: waypoints[reachedIndex].label || '' });
            }
            stepIndex = reachedIndex + 1;
            blinkerConfirmedForStep = false;

            if (stepIndex >= waypoints.length) {
                const infractions = Number(rulesSnapshot?.total) || 0;
                const passed = infractions === 0 && (mode !== 'instructor' || missedBlinkers === 0);
                status = passed ? 'passed' : 'failed';
                pushNotice(passed ? 'exam-passed' : 'exam-failed', {
                    infractions,
                    missedBlinkers,
                    elapsedS: Math.round(elapsedS),
                });
            }
        }

        return getState(lat, lon);
    }

    function onInfractionEvent(ev) {
        if (status !== 'active') return;
        pushNotice(`infraction-${ev.type}`, ev.detail || {});
    }

    function getState(lat = null, lon = null) {
        const current = waypoints[Math.min(stepIndex, Math.max(0, waypoints.length - 1))] || null;
        const distM = (current && Number.isFinite(lat) && Number.isFinite(lon))
            ? Math.round(geoDistanceM(lat, lon, current.lat, current.lon))
            : null;
        const bearingDeg = (current && Number.isFinite(lat) && Number.isFinite(lon))
            ? Math.round(geoBearingDeg(lat, lon, current.lat, current.lon))
            : null;
        return {
            mode,
            routeId: route?.id || null,
            routeName: route?.name || '',
            status,
            stepIndex,
            totalSteps: waypoints.length,
            currentWaypoint: current,
            distanceM: distM,
            bearingDeg,
            elapsedS: Math.round(elapsedS),
            missedBlinkers,
            blinkerConfirmedForStep,
            lastNotice,
            feedbackLog: feedbackLog.slice(),
        };
    }

    function reset() {
        stepIndex = 0;
        status = mode === 'free' ? 'free' : (waypoints.length > 0 ? 'active' : 'free');
        elapsedS = 0;
        missedBlinkers = 0;
        blinkerConfirmedForStep = false;
        lastNotice = null;
        feedbackLog.length = 0;
    }

    return { update, onInfractionEvent, getState, reset };
}
