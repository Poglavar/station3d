// The host's trams once they are in the simulation. The host says where a tram should be;
// that is where it starts. From then on it is a body on rails like any other: it waits for
// the tram ahead and for whoever is on the crossing, falls behind its timetable by doing so,
// and makes up the time when the way is clear.
//
// Each tram keeps the course its host has given it and follows that course at its own pace,
// so stops, bends and switches stay the host's. Everything is in scene metres, x east, z south.

import { STRAIGHT, TRAM_JOINT_M, tramSectionBodies } from './tram-bend.js';
import { tramLookAheadM, tramOnRoute, tramSpotTaken } from './tram-yield.js';

const ACTIVE_M = 1400;
const SAMPLE_S = 0.2;
const KEEP_BEHIND_S = 1;
const SPEED_WINDOW_S = 0.4;
const CATCH_UP = 1.15;
const ACCEL_MPS2 = 1.2;
const BRAKE_MPS2 = 3;
const TOP_SPEED_MPS = 45;          // the host moved it faster: it was put somewhere else
const JUMP_MIN_M = 6;
const TURNED_DOT = -0.3;
const WAY_AHEAD_S = 4.5;
const LEVEL_M = 3;                 // more than this apart in height is another level
const GIVE_UP_AFTER_S = 90;        // stuck out of sight: rejoin the timetable
const OUT_OF_SIGHT_M = 500;
const STEP_M = 2;
const SIZE = { widthM: 2.42, heightM: 3.3 };
const HALF_LENGTH_M = 10.4;
const SECTION_M = HALF_LENGTH_M - TRAM_JOINT_M;
const FRONT_CENTRE_M = (HALF_LENGTH_M + TRAM_JOINT_M) / 2;

const forward = headingDeg => ({ x: Math.sin(headingDeg * Math.PI / 180), z: -Math.cos(headingDeg * Math.PI / 180) });
const between = (a, b, u) => a + (b - a) * u;
const turnDeg = (from, to) => ((to - from) % 360 + 540) % 360 - 180;

function isJump(a, b) {
    if (Math.hypot(b.x - a.x, b.z - a.z) > Math.max(JUMP_MIN_M, (b.t - a.t) * TOP_SPEED_MPS)) return true;
    const [f, g] = [forward(a.headingDeg), forward(b.headingDeg)];
    return f.x * g.x + f.z * g.z < TURNED_DOT;
}

// The entry the tram is at or has last passed.
function indexAt(course, t) {
    let i = course.length - 1;
    while (i > 0 && course[i].t > t) i -= 1;
    return i;
}

function courseAt(course, t) {
    const i = indexAt(course, t);
    const a = course[i];
    const b = course[i + 1];
    if (!b || b.jump || t <= a.t) return a;
    const u = Math.min(1, (t - a.t) / (b.t - a.t));
    return {
        t,
        x: between(a.x, b.x, u),
        z: between(a.z, b.z, u),
        y: between(a.y, b.y, u),
        headingDeg: a.headingDeg + turnDeg(a.headingDeg, b.headingDeg) * u,
    };
}

// The host's speed around that moment of the course.
function courseSpeed(course, t) {
    const from = Math.max(course[0].t, t - SPEED_WINDOW_S);
    const to = Math.min(course.at(-1).t, t + SPEED_WINDOW_S);
    if (to - from < 1e-3) return 0;
    let lengthM = 0;
    let last = courseAt(course, from);
    for (const entry of [...course.filter(e => e.t > from && e.t < to), courseAt(course, to)]) {
        if (!entry.jump) lengthM += Math.hypot(entry.x - last.x, entry.z - last.z);
        last = entry;
    }
    return lengthM / (to - from);
}

const asObstacle = ({ id, body, bodies, speed, way = [] }, withWay) => ({
    id,
    headX: body.x + body.fwdX * HALF_LENGTH_M,
    headZ: body.z + body.fwdZ * HALF_LENGTH_M,
    fwdX: body.fwdX,
    fwdZ: body.fwdZ,
    curSpeed: speed,
    roofSections: [...bodies, ...(withWay ? way : [])].map(b => ({
        cx: b.x, cz: b.z, fx: b.fwdX, fz: b.fwdZ, halfLen: b.lengthM / 2,
    })),
});

export class HostTramTraffic {
    // toLocal(lon, lat) → { x, z }, toGeo(x, z) → { lon, lat }.
    // place(pose) puts a pose on its bogies: { lat, lon, headingDeg, bend }.
    // trackAhead(pose, distanceM, stepM) → [{ x, z }], where the host's track leads from there.
    // levelOf(pose) is its height above the street in metres.
    // followsRules(pose) is false for what is not a tram and keeps to the host's word.
    constructor({ toLocal, toGeo, place = pose => pose, trackAhead = () => [], levelOf = pose => Number(pose.y) || 0, followsRules = () => true }) {
        Object.assign(this, { toLocal, toGeo, place, trackAhead, levelOf, followsRules });
        this.trams = new Map();
        this.clock = 0;
        this.shown = [];
    }

    // Moves the trams on by dt. cityTrams are { id, headX, headZ, fwdX, fwdZ, curSpeed, roofSections }
    // on street level; ridden is the player's { x, z, fwdX, fwdZ, levelM, speedMps, bodies } or null.
    step(hostPoses, { dt, playerX = 0, playerZ = 0, cityTrams = [], ridden = null }) {
        this.clock += dt;
        const seen = new Set();
        const active = [];
        const shown = new Map();
        for (const pose of hostPoses || []) {
            seen.add(pose.id);
            shown.set(pose.id, null);
            const local = this.toLocal(pose.lon, pose.lat);
            const awayM = Math.hypot(local.x - playerX, local.z - playerZ);
            if (awayM > ACTIVE_M || !this.followsRules(pose)) {
                this.trams.delete(pose.id);
                shown.set(pose.id, pose);
                continue;
            }
            const tram = this.record(pose, local);
            tram.awayM = Math.min(awayM, tram.body ? Math.hypot(tram.body.x - playerX, tram.body.z - playerZ) : awayM);
            active.push(tram);
        }
        for (const id of this.trams.keys()) if (!seen.has(id)) this.trams.delete(id);

        for (const tram of active) {
            const others = this.obstaclesFor(tram, active, cityTrams, ridden);
            if (tram.placed) this.move(tram, others, dt);
            else this.tryPlace(tram, this.clock, others);
            if (tram.placed) shown.set(tram.id, this.poseOf(tram));
        }
        this.shown = [...shown.values()].filter(Boolean);
        return this.shown;
    }

    // Adds the host's present word to the tram's course.
    record(pose, local) {
        let tram = this.trams.get(pose.id);
        const entry = { t: this.clock, x: local.x, z: local.z, y: Number(pose.y) || 0, headingDeg: pose.headingDeg };
        if (!tram) {
            tram = { id: pose.id, course: [entry], at: this.clock, speed: 0, placed: false, stuckS: 0 };
            this.trams.set(pose.id, tram);
        } else {
            const { course } = tram;
            const last = course.at(-1);
            entry.jump = isJump(last, entry);
            const previous = course.at(-2);
            const replaces = !entry.jump && !last.jump && previous && last.t - previous.t < SAMPLE_S;
            if (replaces) course[course.length - 1] = entry;
            else if (entry.t > last.t || entry.jump) course.push(entry);
            const first = indexAt(course, tram.at - KEEP_BEHIND_S);
            if (first > 0) course.splice(0, first);
        }
        tram.pose = pose;
        return tram;
    }

    obstaclesFor(tram, active, cityTrams, ridden) {
        const level = tram.body ? tram.level : this.levelOf(tram.pose);
        const others = [];
        for (const other of active) {
            if (other === tram || !other.placed || Math.abs(other.level - level) > LEVEL_M) continue;
            // On a crossing the one that comes first in the list goes first.
            others.push(asObstacle(other, active.indexOf(other) < active.indexOf(tram)));
        }
        if (Math.abs(level) < LEVEL_M) others.push(...cityTrams);
        if (ridden && Math.abs((ridden.levelM || 0) - level) < LEVEL_M) {
            others.push(asObstacle({ id: 'ridden', body: ridden, bodies: ridden.bodies, speed: ridden.speedMps || 0 }));
        }
        return others;
    }

    standAt(tram, t) {
        const at = courseAt(tram.course, t);
        const onTime = t >= tram.course.at(-1).t - 1e-6;
        const geo = onTime ? tram.pose : { ...tram.pose, ...this.toGeo(at.x, at.z), headingDeg: at.headingDeg, y: at.y };
        const placed = this.place(geo);
        const centre = this.toLocal(placed.lon, placed.lat);
        const fwd = forward(placed.headingDeg);
        return {
            level: this.levelOf(geo),
            geo,
            onBogies: placed,
            body: { x: centre.x, z: centre.z, fwdX: fwd.x, fwdZ: fwd.z },
            bodies: tramSectionBodies({ x: centre.x, y: 0, z: centre.z }, placed.headingDeg * Math.PI / 180, placed.bend || STRAIGHT, SIZE),
        };
    }

    // Puts the tram down where its course has it at t, if no other tram stands there.
    tryPlace(tram, t, others) {
        const stand = this.standAt(tram, t);
        if (tramSpotTaken(stand.bodies, others, 1)) return false;
        Object.assign(tram, stand, { at: t, placed: true, stuckS: 0 });
        return true;
    }

    move(tram, others, dt) {
        if (!(dt > 0)) return;
        const { course } = tram;
        const now = course.at(-1).t;
        const hostMps = courseSpeed(course, tram.at);
        const onTime = tram.at >= now - dt - 1e-6;
        const near = others.filter(o => (o.headX - tram.body.x) ** 2 + (o.headZ - tram.body.z) ** 2
            < (tramLookAheadM(Math.max(tram.speed, hostMps)) + 60) ** 2);

        const route = near.length ? this.routeAhead(tram, tramLookAheadM(Math.max(tram.speed, hostMps)) + HALF_LENGTH_M) : [];
        const ahead = near.length && route.length ? tramOnRoute(asObstacle(tram), route, SECTION_M, near) : null;
        let wantedMps = onTime ? hostMps : Math.min(hostMps * CATCH_UP, tram.speed + ACCEL_MPS2 * dt);
        if (ahead && ahead.limitMps < wantedMps) {
            wantedMps = ahead.gapM < 0.5 ? 0 : Math.max(ahead.limitMps, tram.speed - BRAKE_MPS2 * dt);
        }
        if (wantedMps < 0.05 && ahead) wantedMps = 0;

        const paceMax = Math.min(now - tram.at, dt * CATCH_UP);
        const pace = hostMps > 0.3 ? Math.min(paceMax, wantedMps / hostMps * (onTime ? Math.max(dt, now - tram.at) : dt)) : paceMax;
        let to = Math.min(now, tram.at + pace);
        const jump = course.find(entry => entry.jump && entry.t > tram.at && entry.t <= to + 1e-6);
        // Where the host lifts it to the other track it must first be let in.
        const letIn = jump && this.tryPlace(tram, jump.t, others);
        if (jump) to = letIn ? jump.t : jump.t - 1e-4;
        tram.stuckS = (hostMps > 0.3 && wantedMps === 0) || (jump && !letIn) ? tram.stuckS + dt : 0;
        if (tram.stuckS > GIVE_UP_AFTER_S && tram.awayM > OUT_OF_SIGHT_M) {
            const place = course.at(-1);
            if (Math.hypot(place.x - tram.body.x, place.z - tram.body.z) > 2 * HALF_LENGTH_M
                && this.tryPlace(tram, now, others)) course.splice(0, course.length - 1);
            if (tram.at === now) return;
        }

        const stand = this.standAt(tram, to);
        // Nothing gets past this, however little room there was to brake in.
        const touches = near.some(other => tramSpotTaken(stand.bodies, [other], 0) && !tramSpotTaken(tram.bodies, [other], 0));
        const movedM = touches || jump ? 0 : Math.hypot(stand.body.x - tram.body.x, stand.body.z - tram.body.z);
        if (!touches) Object.assign(tram, stand, { at: to });
        tram.speed = onTime && !touches && wantedMps >= hostMps ? hostMps : Math.min(wantedMps, movedM / dt);
        tram.way = this.wayAhead(tram, route);
    }

    // Where the front section will stand as the tram goes on along its course and, beyond
    // what the host has said so far, along the host's track.
    routeAhead(tram, lookM) {
        const { course } = tram;
        const points = [{ x: tram.body.x, z: tram.body.z }];
        let lengthM = 0;
        const add = ({ x, z }) => {
            const last = points.at(-1);
            const stepM = Math.hypot(x - last.x, z - last.z);
            if (stepM < 0.3) return;
            points.push({ x, z });
            lengthM += stepM;
        };
        let jumpsOff = false;
        for (let i = indexAt(course, tram.at) + 1; i < course.length && lengthM < lookM; i += 1) {
            jumpsOff = course[i].jump;
            if (jumpsOff) break;
            add(course[i]);
        }
        if (!jumpsOff && lengthM < lookM) {
            const last = course.at(-1);
            const pose = { ...tram.pose, ...this.toGeo(last.x, last.z) };
            for (const point of this.trackAhead(pose, lookM - lengthM, STEP_M)) add(point);
        }
        // No track known: straight on over its own length, which is how it stands.
        if (lengthM < HALF_LENGTH_M + STEP_M) {
            const last = points.at(-1);
            add({ x: last.x + tram.body.fwdX * (HALF_LENGTH_M + STEP_M - lengthM), z: last.z + tram.body.fwdZ * (HALF_LENGTH_M + STEP_M - lengthM) });
        }

        const at = [];
        let fromM = 0;
        let k = 1;
        const endM = lengthM;
        for (let centreM = FRONT_CENTRE_M; centreM <= endM - 1; centreM += STEP_M / 2) {
            const pointAt = (distM) => {
                while (k < points.length - 1 && fromM + Math.hypot(points[k].x - points[k - 1].x, points[k].z - points[k - 1].z) < distM) {
                    fromM += Math.hypot(points[k].x - points[k - 1].x, points[k].z - points[k - 1].z);
                    k += 1;
                }
                const [a, b] = [points[k - 1], points[k]];
                const u = Math.min(1, Math.max(0, (distM - fromM) / (Math.hypot(b.x - a.x, b.z - a.z) || 1)));
                return { x: between(a.x, b.x, u), z: between(a.z, b.z, u) };
            };
            const rear = pointAt(centreM - 1);
            const front = pointAt(centreM + 1);
            const baseM = Math.hypot(front.x - rear.x, front.z - rear.z);
            const fwd = baseM > 0.2
                ? { fwdX: (front.x - rear.x) / baseM, fwdZ: (front.z - rear.z) / baseM }
                : { fwdX: tram.body.fwdX, fwdZ: tram.body.fwdZ };
            at.push({ arcM: centreM - FRONT_CENTRE_M, x: (front.x + rear.x) / 2, z: (front.z + rear.z) / 2, ...fwd });
            // The next look back starts a little behind this one.
            while (k > 1 && fromM > centreM - 1) {
                k -= 1;
                fromM -= Math.hypot(points[k].x - points[k - 1].x, points[k].z - points[k - 1].z);
            }
        }
        if (at.length && tram.bodies) at[0] = { arcM: 0, ...tram.bodies[0] };
        return at;
    }

    // The ground it is about to take, for those that let it go first.
    wayAhead(tram, route) {
        const reachM = tram.speed * WAY_AHEAD_S;
        return route.filter(({ arcM }, i) => i > 0 && arcM < reachM && i % 3 === 0)
            .map(({ x, z, fwdX, fwdZ }) => ({ x, z, fwdX, fwdZ, lengthM: SECTION_M }));
    }

    poseOf(tram) {
        return {
            ...tram.geo,
            speedMps: tram.speed,
            behindS: Math.max(0, tram.course.at(-1).t - tram.at),
            onBogies: tram.onBogies,
        };
    }
}

