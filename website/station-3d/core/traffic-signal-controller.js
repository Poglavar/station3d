// Coordinated intersection traffic-signal controller and approach braking.
// Coordinates multi-arm signal phases into a pure,
// city-agnostic ES module supporting both spatial pole clustering (streamed
// decor & baked-city S3T1 props) and lane-level topology signal controls.

export const COORDINATED_GREEN_SECONDS = 22;
export const COORDINATED_AMBER_SECONDS = 3;
export const COORDINATED_CLEAR_SECONDS = 2;
export const COORDINATED_SLOT_SECONDS =
    COORDINATED_GREEN_SECONDS + COORDINATED_AMBER_SECONDS + COORDINATED_CLEAR_SECONDS;

function stableHash(text) {
    let hash = 2166136261;
    const str = String(text || '');
    for (let i = 0; i < str.length; i += 1) {
        hash ^= str.charCodeAt(i);
        hash = Math.imul(hash, 16777619);
    }
    return hash >>> 0;
}

// Undirected axis difference in [0, PI/2]: opposite directions (0 and PI)
// have angleGap === 0 so Northbound and Southbound share the same green phase.
export function undirectedAxisAngleGap(angleA, angleB) {
    return Math.acos(Math.min(1, Math.abs(Math.cos(angleA - angleB))));
}

function signalTravelAxisAngle(signal) {
    if (Number.isFinite(signal?.roadX) && Number.isFinite(signal?.roadZ)) {
        const len = Math.hypot(signal.roadX, signal.roadZ);
        if (len > 1e-6) return Math.atan2(signal.roadX, signal.roadZ);
    }
    if (Number.isFinite(signal?.bearingDeg)) {
        const rad = (Number(signal.bearingDeg) * Math.PI) / 180;
        return Math.atan2(Math.sin(rad), -Math.cos(rad));
    }
    if (Number.isFinite(signal?.yaw)) {
        // Baked-city prop yaw: lens faces (+cos(yaw), -sin(yaw)) toward oncoming traffic,
        // so vehicle travel axis is (-cos(yaw), +sin(yaw)).
        const fx = -Math.cos(signal.yaw);
        const fz = Math.sin(signal.yaw);
        return Math.atan2(fx, fz);
    }
    return 0;
}

function signalOncomingFace(signal) {
    // Unit vector pointing FROM the signal pole TOWARD oncoming vehicles
    // (so approaching vehicles have fwd · face < -0.45).
    if (Number.isFinite(signal?.yaw) && !Number.isFinite(signal?.roadX) && !Number.isFinite(signal?.bearingDeg)) {
        return {
            faceX: Math.cos(signal.yaw),
            faceZ: -Math.sin(signal.yaw),
            bidirectional: false,
        };
    }
    const axis = signalTravelAxisAngle(signal);
    return {
        faceX: -Math.sin(axis),
        faceZ: -Math.cos(axis),
        // Decor OSM highway=traffic_signals nodes often carry road axis bearing
        // without one-way orientation and render dual lamp faces.
        bidirectional: signal?.bidirectional !== false,
    };
}

// Clusters nearby traffic-light poles into unified intersection controllers and
// assigns coordinated non-conflicting phases by undirected approach heading axis.
export function coordinateSignalProps(signals, {
    clusterRadiusM = 52,
    maxClusterSpanM = 88,
    axisAngleToleranceRad = Math.PI / 6.5,
} = {}) {
    if (!Array.isArray(signals) || signals.length === 0) return [];
    const n = signals.length;
    const clusters = new Map();
    const membership = new Array(n);

    for (let i = 0; i < n; i += 1) {
        const s = signals[i];
        const px = Number(s?.x) || 0;
        const pz = Number(s?.z) || 0;
        clusters.set(i, {
            id: i,
            indices: [i],
            minX: px,
            maxX: px,
            minZ: pz,
            maxZ: pz,
        });
        membership[i] = i;
    }

    const pairs = [];
    const maxPairSq = clusterRadiusM * clusterRadiusM;
    for (let i = 0; i < n; i += 1) {
        const ax = Number(signals[i]?.x) || 0;
        const az = Number(signals[i]?.z) || 0;
        for (let j = i + 1; j < n; j += 1) {
            const dx = (Number(signals[j]?.x) || 0) - ax;
            const dz = (Number(signals[j]?.z) || 0) - az;
            const dSq = dx * dx + dz * dz;
            if (dSq <= maxPairSq) pairs.push({ i, j, dSq });
        }
    }
    pairs.sort((a, b) => a.dSq - b.dSq);

    for (let p = 0; p < pairs.length; p += 1) {
        const { i, j } = pairs[p];
        const ca = clusters.get(membership[i]);
        const cb = clusters.get(membership[j]);
        if (!ca || !cb || ca === cb) continue;
        const minX = Math.min(ca.minX, cb.minX);
        const maxX = Math.max(ca.maxX, cb.maxX);
        const minZ = Math.min(ca.minZ, cb.minZ);
        const maxZ = Math.max(ca.maxZ, cb.maxZ);
        if (Math.hypot(maxX - minX, maxZ - minZ) > maxClusterSpanM) continue;
        const mergedId = Math.min(ca.id, cb.id);
        const merged = {
            id: mergedId,
            indices: ca.indices.concat(cb.indices),
            minX,
            maxX,
            minZ,
            maxZ,
        };
        clusters.delete(ca.id);
        clusters.delete(cb.id);
        clusters.set(mergedId, merged);
        for (const idx of merged.indices) membership[idx] = mergedId;
    }

    for (const cluster of clusters.values()) {
        const axes = [];
        const assignedAxis = new Array(cluster.indices.length);
        // Sort indices deterministically by angle then position so phase 0 is stable across tile loads.
        const ordered = [...cluster.indices].sort((ia, ib) => {
            const sa = signals[ia];
            const sb = signals[ib];
            const idA = String(sa?.id ?? '');
            const idB = String(sb?.id ?? '');
            return idA.localeCompare(idB) || ((sa?.x || 0) - (sb?.x || 0)) || ((sa?.z || 0) - (sb?.z || 0));
        });

        for (let k = 0; k < ordered.length; k += 1) {
            const sig = signals[ordered[k]];
            const angle = signalTravelAxisAngle(sig);
            let axisIdx = axes.findIndex(existing => undirectedAxisAngleGap(existing, angle) < axisAngleToleranceRad);
            if (axisIdx < 0) {
                axisIdx = axes.length;
                axes.push(angle);
            }
            assignedAxis[k] = axisIdx;
        }

        // Even a single-axis pedestrian crossing alternates with a clearance/pedestrian phase.
        const phaseCount = Math.max(2, axes.length);
        const cx = (cluster.minX + cluster.maxX) * 0.5;
        const cz = (cluster.minZ + cluster.maxZ) * 0.5;
        const controllerId = `junction:${Math.round(cx / 24)}:${Math.round(cz / 24)}`;
        const cycleSeconds = phaseCount * COORDINATED_SLOT_SECONDS;
        const offsetSeconds = stableHash(controllerId) % cycleSeconds;

        for (let k = 0; k < ordered.length; k += 1) {
            const sig = signals[ordered[k]];
            if (!sig || typeof sig !== 'object') continue;
            const face = signalOncomingFace(sig);
            sig.controllerId = controllerId;
            sig.phaseIndex = assignedAxis[k];
            sig.phaseCount = phaseCount;
            sig.phaseOffsetSeconds = offsetSeconds;
            sig.cycleSeconds = cycleSeconds;
            sig.oncomingFaceX = face.faceX;
            sig.oncomingFaceZ = face.faceZ;
            sig.bidirectional = face.bidirectional;
        }
    }

    return signals;
}

export function scheduledCoordinatedSignalPhase(signal, elapsedSeconds = 0) {
    const phaseCount = Math.max(2, Number(signal?.phaseCount) || 2);
    const phaseIndex = Number.isInteger(signal?.phaseIndex) ? signal.phaseIndex : 0;
    if (phaseIndex < 0 || phaseIndex >= phaseCount) return 'red';
    const cycle = phaseCount * COORDINATED_SLOT_SECONDS;
    const offset = Number.isFinite(signal?.phaseOffsetSeconds)
        ? signal.phaseOffsetSeconds
        : (stableHash(signal?.controllerId || signal?.id) % cycle);
    const t = (((Number(elapsedSeconds) || 0) + offset) % cycle + cycle) % cycle;
    const activeSlot = Math.floor(t / COORDINATED_SLOT_SECONDS);
    if (activeSlot !== phaseIndex) return 'red';
    const inSlot = t - activeSlot * COORDINATED_SLOT_SECONDS;
    if (inSlot < COORDINATED_GREEN_SECONDS) return 'green';
    if (inSlot < COORDINATED_GREEN_SECONDS + COORDINATED_AMBER_SECONDS) return 'amber';
    // Final COORDINATED_CLEAR_SECONDS (2 s) is all-red intersection clearance!
    return 'red';
}

export function coordinatedSignalStateCode(signal, elapsedSeconds = 0) {
    const phase = scheduledCoordinatedSignalPhase(signal, elapsedSeconds);
    return phase === 'green' ? 2 : phase === 'amber' ? 1 : 0;
}

function polylineLength(pts) {
    let total = 0;
    for (let i = 1; i < pts.length; i += 1) {
        total += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
    }
    return total;
}

function samplePolylineAtS(pts, targetS) {
    if (!Array.isArray(pts) || pts.length === 0) return null;
    if (pts.length === 1) return { x: pts[0][0], z: pts[0][1], fx: 0, fz: 1, heading: 0 };
    let acc = 0;
    const clamped = Math.max(0, targetS);
    for (let i = 1; i < pts.length; i += 1) {
        const dx = pts[i][0] - pts[i - 1][0];
        const dz = pts[i][1] - pts[i - 1][1];
        const segLen = Math.hypot(dx, dz);
        if (segLen < 1e-6) continue;
        if (acc + segLen >= clamped || i === pts.length - 1) {
            const t = Math.max(0, Math.min(1, (clamped - acc) / segLen));
            const fx = dx / segLen;
            const fz = dz / segLen;
            return {
                x: pts[i - 1][0] + dx * t,
                z: pts[i - 1][1] + dz * t,
                fx,
                fz,
                heading: Math.atan2(fx, fz),
            };
        }
        acc += segLen;
    }
    const last = pts[pts.length - 1];
    return { x: last[0], z: last[1], fx: 0, fz: 1, heading: 0 };
}

// Builds a lane-level coordinated signal plan from compiled lane topology
// ({ lanes, connections }) + topology signal records ({ id, point, controls }).
export function buildTopologySignalPlan(compiledTopology, rawSignals = [], toLocal = null) {
    const lanesById = new Map();
    for (const lane of compiledTopology?.lanes || []) {
        if (!lane?.id || !Array.isArray(lane.points) || lane.points.length < 2) continue;
        lanesById.set(String(lane.id), {
            ...lane,
            lengthM: Number.isFinite(lane.lengthM) ? lane.lengthM : polylineLength(lane.points),
        });
    }
    const derivedStopSignals = [];
    const laneControls = new Map();

    for (const record of rawSignals || []) {
        const controls = Array.isArray(record?.controls) ? record.controls : [];
        for (const ctrl of controls) {
            const lane = lanesById.get(String(ctrl?.laneId || ''));
            if (!lane) continue;
            const frac = Math.max(0, Math.min(1, Number(ctrl?.fraction) || 1));
            const stopS = Math.max(0, frac * lane.lengthM - 2.5);
            const pose = samplePolylineAtS(lane.points, stopS);
            if (!pose) continue;
            // Right of travel in Station3D (+X east, +Z south): right = (-fz, fx)
            // Wait: forward = (sin(h), cos(h)) -> heading 0 (+Z south) has right = (-1, 0) west!
            // Verify: Up (0,1,0) x Forward (fx, 0, fz) = (fz, 0, -fx) = LEFT; so RIGHT = (-fz, +fx)!
            const rightX = -pose.fz;
            const rightZ = pose.fx;
            const poleOffsetM = (Number(lane.width) || 3.2) * 0.5 + 0.85;
            const sigObj = {
                id: `topo-sig:${record.id}:${lane.id}`,
                sourceSignalId: String(record.id || ''),
                laneId: String(lane.id),
                stopS,
                x: pose.x,
                z: pose.z,
                poleX: pose.x + rightX * poleOffsetM,
                poleZ: pose.z + rightZ * poleOffsetM,
                roadX: pose.fx,
                roadZ: pose.fz,
                // Strict one-way approach facing oncoming vehicles on this lane
                bidirectional: false,
                yaw: Math.atan2(pose.fz, -pose.fx),
            };
            if (!sigObj.x && typeof toLocal === 'function' && Array.isArray(record.point)) {
                const p = toLocal(record.point[0], record.point[1]);
                if (p) { sigObj.x = p[0]; sigObj.z = p[1]; }
            }
            derivedStopSignals.push(sigObj);
            let list = laneControls.get(sigObj.laneId);
            if (!list) {
                list = [];
                laneControls.set(sigObj.laneId, list);
            }
            list.push(sigObj);
        }
    }

    coordinateSignalProps(derivedStopSignals, {
        clusterRadiusM: 58,
        maxClusterSpanM: 92,
    });

    for (const list of laneControls.values()) {
        list.sort((a, b) => a.stopS - b.stopS);
    }

    return {
        signals: derivedStopSignals,
        laneControls,
        stoppingDistanceForLane(laneId, currentS, elapsedSeconds = 0) {
            const list = laneControls.get(String(laneId || ''));
            if (!list || list.length === 0) return Infinity;
            for (let i = 0; i < list.length; i += 1) {
                const sig = list[i];
                if (sig.stopS < currentS - 0.5) continue;
                if (scheduledCoordinatedSignalPhase(sig, elapsedSeconds) !== 'green') {
                    return Math.max(0, sig.stopS - currentS);
                }
            }
            return Infinity;
        },
    };
}

// Evaluates smooth braking factor [0..1] for any road vehicle, bus, or tram
// approaching a set of coordinated intersection signals.
export function coordinatedSignalBrakeFactor({
    vehicleX,
    vehicleZ,
    heading = null,
    fwdX = null,
    fwdZ = null,
    signals = [],
    elapsedSeconds = 0,
    detectDistanceM = 19,
    stopLineOffsetM = 2.2,
    lateralToleranceM = 5.2,
    isEmergency = false,
} = {}) {
    if (!Array.isArray(signals) || signals.length === 0) return 1;
    let fx = Number(fwdX);
    let fz = Number(fwdZ);
    if (!Number.isFinite(fx) || !Number.isFinite(fz)) {
        const h = Number(heading) || 0;
        fx = Math.sin(h);
        fz = Math.cos(h);
    }
    const len = Math.hypot(fx, fz) || 1;
    fx /= len;
    fz /= len;

    let minFactor = 1;
    const rampSpanM = Math.max(1.5, detectDistanceM - stopLineOffsetM);

    for (let i = 0; i < signals.length; i += 1) {
        const sig = signals[i];
        if (!sig) continue;
        const phase = Number.isInteger(sig.phaseIndex) && sig.phaseCount >= 2
            ? scheduledCoordinatedSignalPhase(sig, elapsedSeconds)
            : (sig.state === 2 ? 'green' : sig.state === 1 ? 'amber' : 'red');
        if (phase === 'green') continue;

        const dx = Number(sig.x) - Number(vehicleX);
        const dz = Number(sig.z) - Number(vehicleZ);
        const aheadM = dx * fx + dz * fz;
        if (aheadM <= stopLineOffsetM * 0.45 || aheadM > detectDistanceM) continue;
        const lateralM = Math.abs(dx * fz - dz * fx);
        if (lateralM > lateralToleranceM) continue;

        // Alignment check: vehicle must travel parallel to the controlled approach
        if (Number.isFinite(sig.oncomingFaceX) && Number.isFinite(sig.oncomingFaceZ)) {
            const dot = fx * sig.oncomingFaceX + fz * sig.oncomingFaceZ;
            const aligned = sig.bidirectional ? Math.abs(dot) >= 0.65 : dot <= -0.52;
            if (!aligned) continue;
        } else if (Number.isFinite(sig.yaw)) {
            const faceX = Math.cos(sig.yaw);
            const faceZ = -Math.sin(sig.yaw);
            if (fx * faceX + fz * faceZ > -0.45) continue;
        }

        const rawFactor = aheadM <= stopLineOffsetM
            ? 0
            : Math.max(0, Math.min(1, (aheadM - stopLineOffsetM) / rampSpanM));
        const factor = isEmergency ? Math.max(0.45, rawFactor) : rawFactor;
        if (factor < minFactor) minFactor = factor;
    }

    return minFactor;
}
