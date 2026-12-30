// First-principles civil engineering compiler for baked Station3D tunnels.
// Pure JS (no DOM or Three.js dependencies), 100% city-agnostic.
//
// Produces one cohesive engineered structure per underground corridor:
//   1. Portal approach grading corridors (level cutting approach before terrain meshing)
//   2. Exact portal mouth terrain cutout predicate (strictly inside piers & cover hood)
//   3. Underground bore clearance envelope (clips building skirts/foundations overhead)
//   4. Monumental arched concrete portal headwalls with solid spandrels & sloped wing walls
//   5. Cut-and-cover concrete overburden hood sealing the rising hillside
//   6. Full-length vaulted concrete tunnel lining with raised safety walkways (banquettes),
//      structural arch ribs every 18 m, recessed wall luminaires, steel rails, catenary,
//      walkable/drivable floor slab, and interior side-wall collision guidance.

import {
    planTunnelDistanceMarkers,
    TUNNEL_MARKER_CENTRE_ABOVE_FLOOR_M,
} from './tunnel-distance-markers.js';
import {
    groupContiguousWayPieces,
    smoothRailPolyline,
} from './baked-traffic-network.js';

const ARCH_SEGMENTS = 10;
const RAIL_CLEAR_H_M = 5.6;
const ROAD_CLEAR_H_M = 4.9;
const WALKWAY_WIDTH_M = 0.85;
const WALKWAY_HEIGHT_M = 0.46;
const PORTAL_FLOOR_SKIRT_M = 2.8;
const RIB_INTERVAL_M = 18.0;
const PIER_W_M = 3.8;

function polylineLength(line) {
    let total = 0;
    for (let i = 1; i < line.length; i += 1) {
        total += Math.hypot(line[i][0] - line[i - 1][0], line[i][1] - line[i - 1][1]);
    }
    return total;
}

function pointToPolylineDistM(px, pz, line) {
    let bestSq = Infinity;
    for (let i = 0; i < line.length - 1; i += 1) {
        const ax = line[i][0];
        const az = line[i][1];
        const bx = line[i + 1][0];
        const bz = line[i + 1][1];
        const dx = bx - ax;
        const dz = bz - az;
        const lenSq = dx * dx + dz * dz;
        const t = lenSq > 1e-8
            ? Math.max(0, Math.min(1, ((px - ax) * dx + (pz - az) * dz) / lenSq))
            : 0;
        const cx = ax + dx * t;
        const cz = az + dz * t;
        const dSq = (px - cx) ** 2 + (pz - cz) ** 2;
        if (dSq < bestSq) bestSq = dSq;
    }
    return Math.sqrt(bestSq);
}

function insideBounds(x, z, frame, margin = 0) {
    return x >= -margin && x <= frame.spanX + margin && z >= -margin && z <= frame.spanZ + margin;
}

function resampleLineWithMeta(line, segMeta = null, maxStepM = 6.0) {
    if (!line || line.length < 2) {
        return { pts: line ? line.slice() : [], segMeta: [] };
    }
    const hasMeta = Array.isArray(segMeta) && segMeta.length >= line.length - 1;
    const out = [[line[0][0], line[0][1]]];
    const outMeta = hasMeta ? [] : null;
    for (let i = 1; i < line.length; i += 1) {
        const a = line[i - 1];
        const b = line[i];
        const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
        if (len < 0.05) continue;
        const steps = Math.max(1, Math.ceil(len / maxStepM));
        const meta = hasMeta ? segMeta[i - 1] : null;
        for (let s = 1; s <= steps; s += 1) {
            const t = s / steps;
            out.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
            if (outMeta) outMeta.push(meta);
        }
    }
    return { pts: out, segMeta: outMeta };
}

function resampleLine(line, maxStepM = 6.0) {
    return resampleLineWithMeta(line, null, maxStepM).pts;
}

function projectPointToBoreChainage(px, pz, pts, cumDist) {
    let bestD2 = Infinity;
    let bestS = 0;
    for (let i = 0; i < pts.length - 1; i += 1) {
        const ax = pts[i][0];
        const az = pts[i][1];
        const bx = pts[i + 1][0];
        const bz = pts[i + 1][1];
        const dx = bx - ax;
        const dz = bz - az;
        const lenSq = dx * dx + dz * dz;
        const t = lenSq > 1e-6 ? Math.max(0, Math.min(1, ((px - ax) * dx + (pz - az) * dz) / lenSq)) : 0;
        const qx = ax + dx * t;
        const qz = az + dz * t;
        const d2 = (px - qx) ** 2 + (pz - qz) ** 2;
        if (d2 < bestD2) {
            bestD2 = d2;
            bestS = cumDist[i] + (cumDist[i + 1] - cumDist[i]) * t;
        }
    }
    return bestS;
}

// Compute the canonical arched cross-section offsets (rOff, yOff) for half-width `hw` and clear height `clearH`.
// Returns ARCH_SEGMENTS + 3 points from left floor -> left springline -> arch crown -> right springline -> right floor.
function archProfileOffsets(hw, clearH) {
    const springH = clearH * 0.54;
    const archRise = clearH - springH;
    // Wide vaults have fuller shoulders, so the outer track or lane keeps its headroom.
    const k = Math.max(0.55, Math.min(1, 1 - (hw - 4) * 0.12));
    const pts = [];
    pts.push([-hw, 0]);
    for (let a = 0; a <= ARCH_SEGMENTS; a += 1) {
        const ang = (a / ARCH_SEGMENTS) * Math.PI;
        const c = Math.cos(ang);
        pts.push([-Math.sign(c) * Math.abs(c) ** k * hw, springH + Math.max(0, Math.sin(ang)) ** k * archRise]);
    }
    pts.push([hw, 0]);
    return pts;
}

function pushOrientedTri(col, a, b, c, targetNx, targetNy, targetNz) {
    const e1x = b[0] - a[0]; const e1y = b[1] - a[1]; const e1z = b[2] - a[2];
    const e2x = c[0] - a[0]; const e2y = c[1] - a[1]; const e2z = c[2] - a[2];
    const nx = e1y * e2z - e1z * e2y;
    const ny = e1z * e2x - e1x * e2z;
    const nz = e1x * e2y - e1y * e2x;
    if (nx * nx + ny * ny + nz * nz < 1e-10) return;
    const dot = nx * targetNx + ny * targetNy + nz * targetNz;
    if (dot >= 0) {
        col.pushFlatTri(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]);
    } else {
        col.pushFlatTri(a[0], a[1], a[2], c[0], c[1], c[2], b[0], b[1], b[2]);
    }
}

function pushOrientedQuad(col, a, b, c, d, targetNx, targetNy, targetNz) {
    // Orient BOTH triangles independently so a slightly skewed or curved wide quad
    // can NEVER emit an upside-down (backface-culled / non-walkable) second triangle.
    pushOrientedTri(col, a, b, c, targetNx, targetNy, targetNz);
    pushOrientedTri(col, a, c, d, targetNx, targetNy, targetNz);
}

function emitBox(col, cx, baseY, cz, ux, uz, rx, rz, halfU, halfR, heightM, underside = false) {
    const topY = baseY + heightM;
    const pt = (su, sr, y) => [cx + ux * su + rx * sr, y, cz + uz * su + rz * sr];
    const bFL = pt(-halfU, -halfR, baseY);
    const bFR = pt(-halfU, +halfR, baseY);
    const bBR = pt(+halfU, +halfR, baseY);
    const bBL = pt(+halfU, -halfR, baseY);
    const tFL = pt(-halfU, -halfR, topY);
    const tFR = pt(-halfU, +halfR, topY);
    const tBR = pt(+halfU, +halfR, topY);
    const tBL = pt(+halfU, -halfR, topY);
    pushOrientedQuad(col, tFL, tFR, tBR, tBL, 0, 1, 0);
    if (underside) pushOrientedQuad(col, bFL, bFR, bBR, bBL, 0, -1, 0);
    pushOrientedQuad(col, bFL, bFR, tFR, tFL, -ux, 0, -uz);
    pushOrientedQuad(col, bBR, bBL, tBL, tBR, ux, 0, uz);
    pushOrientedQuad(col, bBL, bFL, tFL, tBL, -rx, 0, -rz);
    pushOrientedQuad(col, bFR, bBR, tBR, tFR, rx, 0, rz);
}

// Emits a tapered trapezoidal concrete retaining wall running from u = 0 to u = len along (ux, uz)
// with smooth sloped top from startTopY -> endTopY and coping cap.
function emitSlopedRetainingWall(col, startX, startZ, ux, uz, baseY, startTopY, endTopY, lenM, halfThickM) {
    const rx = -uz;
    const rz = ux;
    const pt = (u, r, y) => [startX + ux * u + rx * r, y, startZ + uz * u + rz * r];
    const b0L = pt(0, -halfThickM, baseY);
    const b0R = pt(0, +halfThickM, baseY);
    const b1L = pt(lenM, -halfThickM, baseY);
    const b1R = pt(lenM, +halfThickM, baseY);
    const t0L = pt(0, -halfThickM, startTopY);
    const t0R = pt(0, +halfThickM, startTopY);
    const t1L = pt(lenM, -halfThickM, endTopY);
    const t1R = pt(lenM, +halfThickM, endTopY);
    // Left, right, top slope, front cap, back cap
    pushOrientedQuad(col, b0L, b1L, t1L, t0L, -rx, 0, -rz);
    pushOrientedQuad(col, b0R, t0R, t1R, b1R, rx, 0, rz);
    pushOrientedQuad(col, t0L, t1L, t1R, t0R, 0, 1, 0);
    pushOrientedQuad(col, b0L, t0L, t0R, b0R, -ux, 0, -uz);
    pushOrientedQuad(col, b1L, b1R, t1R, t1L, ux, 0, uz);

    // Projecting stone coping cap along the sloped top
    const capH = 0.24;
    const capR = halfThickM + 0.12;
    const cB0L = pt(-0.08, -capR, startTopY - 0.04);
    const cB0R = pt(-0.08, +capR, startTopY - 0.04);
    const cB1L = pt(lenM + 0.12, -capR, endTopY - 0.04);
    const cB1R = pt(lenM + 0.12, +capR, endTopY - 0.04);
    const cT0L = pt(-0.08, -capR, startTopY + capH);
    const cT0R = pt(-0.08, +capR, startTopY + capH);
    const cT1L = pt(lenM + 0.12, -capR, endTopY + capH);
    const cT1R = pt(lenM + 0.12, +capR, endTopY + capH);
    pushOrientedQuad(col, cT0L, cT1L, cT1R, cT0R, 0, 1, 0);
    pushOrientedQuad(col, cB0L, cB1L, cT1L, cT0L, -rx, 0, -rz);
    pushOrientedQuad(col, cB0R, cT0R, cT1R, cB1R, rx, 0, rz);
    pushOrientedQuad(col, cB1L, cB1R, cT1R, cT1L, ux, 0, uz);
}

// Emits a solid arched concrete tunnel portal headwall:
//   - Left & right heavy buttress piers (width `pierW`)
//   - Solid spandrel face filling EVERY pixel between the curved inner arch and `parapetTopY`
//   - Deep arched concrete soffit (`u = uFront .. uBack`) matching the tunnel lining vertex-for-vertex
//   - Projecting cornice coping cap across the full headwall
//   - Outer cut-and-cover concrete hood sealing back into the rising hillside (`u = uBack .. hoodEndU`)
function emitArchedPortalHeadwall(col, portal, sampleLocal = null) {
    const { x, z, ux, uz, rx, rz, floorY, hillY, clearHalfW, clearH, parapetTopY, hoodEndU, pierW } = portal;
    const uFront = -1.2;
    const uBack = 1.6;
    const baseY = floorY - 4.0;
    // Outer edges of the headwall; a side stops short where the next street or track begins.
    const outL = -clearHalfW - pierW[0];
    const outR = clearHalfW + pierW[1];
    const midR = (outL + outR) * 0.5;
    const archPts = archProfileOffsets(clearHalfW, clearH);
    const pt = (u, r, y) => [x + ux * u + rx * r, y, z + uz * u + rz * r];

    // 1. Heavy left & right concrete piers (stop 0.02 m below cornice coping so zero coplanar z-fighting)
    for (const side of [-1, 1]) {
        const pw = pierW[side < 0 ? 0 : 1];
        const centerR = side * (clearHalfW + pw * 0.5);
        emitBox(
            col,
            x + ux * ((uFront + uBack) * 0.5) + rx * centerR,
            baseY,
            z + uz * ((uFront + uBack) * 0.5) + rz * centerR,
            ux, uz, rx, rz,
            (uBack - uFront) * 0.5,
            pw * 0.5,
            (parapetTopY - 0.02) - baseY,
        );
    }

    // 2. Solid arched spandrel wall above the arch curve (front face, back face, and inner arch soffit;
    //    top face is capped cleanly by the cornice coping beam with zero coplanar overlap).
    for (let k = 1; k <= ARCH_SEGMENTS; k += 1) {
        const [r0, y0] = archPts[k];
        const [r1, y1] = archPts[k + 1];
        const aF = pt(uFront, r0, floorY + y0);
        const bF = pt(uFront, r1, floorY + y1);
        const cF = pt(uFront, r1, parapetTopY - 0.02);
        const dF = pt(uFront, r0, parapetTopY - 0.02);
        // Front spandrel face (-u)
        pushOrientedQuad(col, aF, bF, cF, dF, -ux, 0, -uz);

        const aB = pt(uBack, r0, floorY + y0);
        const bB = pt(uBack, r1, floorY + y1);
        const cB = pt(uBack, r1, parapetTopY - 0.02);
        const dB = pt(uBack, r0, parapetTopY - 0.02);
        // Back spandrel face (+u)
        pushOrientedQuad(col, bB, aB, dB, cB, ux, 0, uz);

        // Inner arched concrete soffit (facing inward toward centerline)
        const midY = (y0 + y1) * 0.5;
        const inR = -(r0 + r1) * 0.5;
        const inY = (clearH * 0.45) - midY;
        const inNx = rx * inR;
        const inNz = rz * inR;
        pushOrientedQuad(col, aF, bF, bB, aB, inNx, inY, inNz);
    }

    // Inner vertical jamb faces below the springline (u = uFront .. uBack)
    for (const side of [-1, 1]) {
        const rWall = side * clearHalfW;
        const springY = floorY + archPts[1][1];
        const fBot = pt(uFront, rWall, baseY);
        const fTop = pt(uFront, rWall, springY);
        const bTop = pt(uBack, rWall, springY);
        const bBot = pt(uBack, rWall, baseY);
        pushOrientedQuad(col, fBot, bBot, bTop, fTop, -side * rx, 0, -side * rz);
    }

    // 3. Projecting stone cornice coping cap across the entire headwall top
    emitBox(
        col,
        x + ux * ((uFront + uBack) * 0.5 - 0.12) + rx * midR,
        parapetTopY - 0.02,
        z + uz * ((uFront + uBack) * 0.5 - 0.12) + rz * midR,
        ux, uz, rx, rz,
        (uBack - uFront) * 0.5 + 0.34,
        (outR - outL) * 0.5 + 0.2,
        0.44,
        true,
    );

    // 4. Cut-and-cover concrete overburden hood sealing beneath the rising hillside behind the headwall.
    //    Starts cleanly at uBack + 0.04 and stays slightly below hillY so surface roads & sidewalks
    //    above the portal rest snug on top with zero z-fighting and zero gaps.
    const hoodStartU = uBack + 0.04;
    const hoodLen = Math.max(1.0, hoodEndU - hoodStartU + 2.4);
    const hoodCenterU = hoodStartU + hoodLen * 0.5;
    const hoodRoofY = floorY + clearH + 0.18;
    const maxHoodTop = Number.isFinite(hillY) ? (hillY - 0.04) : (parapetTopY - 0.18);
    const hoodTopY = Math.max(hoodRoofY + 0.48, Math.min(parapetTopY - 0.14, maxHoodTop));
    // The hood reaches into the hill beside the bore, but not under a neighbouring street.
    const hoodL = outL - (pierW[0] >= PIER_W_M ? 5.2 : 0);
    const hoodR = outR + (pierW[1] >= PIER_W_M ? 5.2 : 0);
    const hoodMidR = (hoodL + hoodR) * 0.5;
    // Solid concrete roof deck over the cut-and-cover transition
    emitBox(
        col,
        x + ux * hoodCenterU + rx * hoodMidR,
        hoodRoofY,
        z + uz * hoodCenterU + rz * hoodMidR,
        ux, uz, rx, rz,
        hoodLen * 0.5,
        (hoodR - hoodL) * 0.5,
        Math.max(0.42, hoodTopY - hoodRoofY),
    );
    // Left & right earth-retaining cheeks stop strictly at hoodRoofY - 0.02 (never coplanar with roof deck!)
    for (const side of [-1, 1]) {
        const cheekHalfW = ((side < 0 ? -hoodL : hoodR) - clearHalfW) * 0.5;
        const cR = side * (clearHalfW + cheekHalfW);
        emitBox(
            col,
            x + ux * hoodCenterU + rx * cR,
            baseY,
            z + uz * hoodCenterU + rz * cR,
            ux, uz, rx, rz,
            hoodLen * 0.5,
            cheekHalfW,
            (hoodRoofY - 0.02) - baseY,
        );
    }

    // 5. Smooth sloped concrete wing retaining walls framing the open-air cutting approach.
    //    Adapts cleanly between deep hillside cuttings (short low-flare transition into the
    //    cutting retaining walls without poking buried corners through upper grass banks)
    //    and shallow/embankment portals (flared retaining wings framing the toe slope).
    for (const side of [-1, 1]) {
        const pw = pierW[side < 0 ? 0 : 1];
        if (pw < 1.6) continue;
        const probeX = x - ux * 10.0 + rx * (side * (clearHalfW + 1.8));
        const probeZ = z - uz * 10.0 + rz * (side * (clearHalfW + 1.8));
        const sideGroundY = typeof sampleLocal === 'function' ? sampleLocal(probeX, probeZ) : (floorY + 1.6);
        const isDeepCuttingSide = Number.isFinite(sideGroundY) && sideGroundY > floorY + 2.8;
        const wingLen = isDeepCuttingSide ? 8.5 : 14.5;
        const flareRad = isDeepCuttingSide || pw < PIER_W_M ? 0.03 : 0.12;
        const cosA = Math.cos(flareRad);
        const sinA = Math.sin(flareRad) * side;
        const wux = -ux * cosA + rx * sinA;
        const wuz = -uz * cosA + rz * sinA;
        const rStart = clearHalfW + (isDeepCuttingSide ? 0.28 : Math.min(pw - 0.5, 1.3));
        const startX = x + ux * (uFront + 0.22) + rx * (side * rStart);
        const startZ = z + uz * (uFront + 0.22) + rz * (side * rStart);
        const startTopY = Math.min(parapetTopY - 0.28, Math.max(floorY + clearH * 0.85, hillY - 0.15));
        const endTopY = isDeepCuttingSide
            ? Math.min(startTopY - 0.4, Math.max(floorY + 1.35, sideGroundY - 0.30))
            : (floorY + 1.55);
        emitSlopedRetainingWall(col, startX, startZ, wux, wuz, baseY, startTopY, endTopY, wingLen, 0.36);
    }
}

function dirUnit(a, b) {
    const dx = b[0] - a[0];
    const dz = b[1] - a[1];
    const l = Math.hypot(dx, dz);
    return l > 1e-4 ? [dx / l, dz / l] : null;
}

function stitchTunnelSegments(tunnelEntries) {
    const byCat = new Map();
    for (const tun of tunnelEntries || []) {
        if (!tun?.line || tun.line.length < 2) continue;
        let list = byCat.get(tun.category);
        if (!list) byCat.set(tun.category, list = []);
        const meta = {
            osmId: tun.osmId != null ? String(tun.osmId) : '',
            ref: tun.ref != null ? String(tun.ref) : '',
        };
        list.push({
            ...tun,
            line: tun.line.slice(),
            segMeta: Array.isArray(tun.segMeta) && tun.segMeta.length === tun.line.length - 1
                ? tun.segMeta.slice()
                : new Array(tun.line.length - 1).fill(meta),
        });
    }
    const stitched = [];
    for (const [category, list] of byCat.entries()) {
        list.sort((a, b) => polylineLength(b.line) - polylineLength(a.line));
        const used = new Uint8Array(list.length);
        for (let i = 0; i < list.length; i += 1) {
            if (used[i]) continue;
            used[i] = 1;
            let chain = list[i].line.slice();
            let chainMeta = list[i].segMeta.slice();
            let maxHalfW = list[i].halfW;
            let gaugeM = list[i].gaugeM || 0;
            let grew = true;
            while (grew) {
                grew = false;
                for (let j = 0; j < list.length; j += 1) {
                    if (used[j]) continue;
                    const c = list[j].line;
                    const cMeta = list[j].segMeta;
                    const head = chain[0];
                    const tail = chain[chain.length - 1];
                    const c0 = c[0];
                    const c1 = c[c.length - 1];
                    const tailDir = dirUnit(chain[chain.length - 2], tail);
                    const headDir = dirUnit(head, chain[1]);
                    const cStartDir = dirUnit(c0, c[1]);
                    const cEndDir = dirUnit(c[c.length - 2], c1);
                    const forwardOk = (u, v) => Boolean(u && v && (u[0] * v[0] + u[1] * v[1]) >= 0.45);
                    if (Math.hypot(tail[0] - c0[0], tail[1] - c0[1]) <= 0.55 && forwardOk(tailDir, cStartDir)) {
                        chain = chain.concat(c.slice(1));
                        chainMeta = chainMeta.concat(cMeta);
                    } else if (Math.hypot(tail[0] - c1[0], tail[1] - c1[1]) <= 0.55 && cEndDir && forwardOk(tailDir, [-cEndDir[0], -cEndDir[1]])) {
                        chain = chain.concat(c.slice(0, -1).reverse());
                        chainMeta = chainMeta.concat(cMeta.slice().reverse());
                    } else if (Math.hypot(head[0] - c1[0], head[1] - c1[1]) <= 0.55 && forwardOk(cEndDir, headDir)) {
                        chain = c.slice(0, -1).concat(chain);
                        chainMeta = cMeta.concat(chainMeta);
                    } else if (Math.hypot(head[0] - c0[0], head[1] - c0[1]) <= 0.55 && cStartDir && forwardOk([-cStartDir[0], -cStartDir[1]], headDir)) {
                        chain = c.slice(1).reverse().concat(chain);
                        chainMeta = cMeta.slice().reverse().concat(chainMeta);
                    } else {
                        continue;
                    }
                    maxHalfW = Math.max(maxHalfW, list[j].halfW);
                    if (!gaugeM && list[j].gaugeM) gaugeM = list[j].gaugeM;
                    used[j] = 1;
                    grew = true;
                    break;
                }
            }
            // Canonical translation-invariant orientation so adjacent tiles agree on chainage direction
            const dX = chain[chain.length - 1][0] - chain[0][0];
            const dZ = chain[chain.length - 1][1] - chain[0][1];
            if (Math.abs(dZ) >= Math.abs(dX) ? dZ < 0 : dX < 0) {
                chain.reverse();
                chainMeta.reverse();
            }
            stitched.push({ category, line: chain, segMeta: chainMeta, halfW: maxHalfW, gaugeM, lenM: polylineLength(chain) });
        }
    }
    stitched.sort((a, b) => b.lenM - a.lenM);
    return stitched;
}

// The ground opening of a mouth ends this far behind the side walls: ended inside them, the
// ground between the opening and the wall would climb from the track to the hill in plain view.
const MOUTH_LAP_M = 0.3;

// Plans tunnel portals, approach grading corridors, and complete bore geometry before terrain
// meshing runs, so terrain conditioning, ground carving, and building skirt clipping all agree.
export function planEngineeredTunnels({
    tunnelEntries,
    solvedPortals = [],
    solvedTunnelY,
    sampleGround,
    frame,
    localCustomModels = [],
    bespokeStructureWayIds = null,
    // Distance from a point to the next street or track edge at a given level.
    nextEdgeAt = () => Infinity,
    // Lowest underside of whatever crosses above a point.
    undersideAt = () => Infinity,
}) {
    // A carriageway sits a kerb below the solved street level, inside as outside.
    const floorAt = (x, z, category) => {
        const y = solvedTunnelY(x, z, category);
        return Number.isFinite(y) ? y + (category === 'road' ? -0.12 : 0) : null;
    };
    const stitched = stitchTunnelSegments(tunnelEntries);
    if (!stitched.length) {
        return {
            portals: [],
            bores: [],
            mouthOutlines: () => [],
            onThreshold: () => false,
            thresholdPortalIndex: () => -1,
            findExcludingPortalIndex: () => () => -1,
            createGroundExcluder: () => null,
            isInPortalCutout2D: () => false,
            ceilingAt: () => null,
            getClearanceCorridors: () => [],
            isInsideTunnelClearance: () => false,
            emit: () => 0,
        };
    }

    // 1. Detect raw portal endpoints where an underground tunnel meets an open-air approach.
    //    Include portals up to 36 m outside the tile border so adjacent tiles sharing a portal
    //    near a tile seam apply identical approach grading, rail pinning, and mouth carving
    //    (physical headwall concrete is emitted strictly once by the owning [0..span) tile).
    const candidates = [];
    for (const tun of tunnelEntries || []) {
        const line = tun.line;
        if (!line || line.length < 2) continue;
        const ends = [
            { pt: line[0], next: line[1] },
            { pt: line[line.length - 1], next: line[line.length - 2] },
        ];
        for (const end of ends) {
            const [px, pz] = end.pt;
            if (!insideBounds(px, pz, frame, 36.0)) continue;
            if (!solvedPortals.some(sp => Math.hypot(sp.x - px, sp.z - pz) <= 1.0)) continue;
            const dx = end.next[0] - px;
            const dz = end.next[1] - pz;
            const len = Math.hypot(dx, dz);
            if (len < 0.2) continue;
            candidates.push({
                x: px,
                z: pz,
                ux: dx / len,
                uz: dz / len,
                halfW: tun.halfW,
                category: tun.category,
                osmId: tun.osmId != null ? String(tun.osmId) : null,
            });
        }
    }

    // Merge parallel multi-track portals within 13 m pointing the same way, tracking exact lateral spread.
    const mergedRaw = [];
    for (const c of candidates) {
        let merged = false;
        for (const p of mergedRaw) {
            if (p.category !== c.category) continue;
            const dist = Math.hypot(p.x - c.x, p.z - c.z);
            const dot = p.ux * c.ux + p.uz * c.uz;
            if (dist <= 13.0 && dot >= 0.7) {
                p.members.push(c);
                const n = p.members.length;
                let sx = 0; let sz = 0; let sux = 0; let suz = 0;
                for (const m of p.members) { sx += m.x; sz += m.z; sux += m.ux; suz += m.uz; }
                const uLen = Math.hypot(sux, suz) || 1;
                p.x = sx / n;
                p.z = sz / n;
                p.ux = sux / uLen;
                p.uz = suz / uLen;
                merged = true;
                break;
            }
        }
        if (!merged) mergedRaw.push({ ...c, members: [c] });
    }

    const portals = [];
    for (const p of mergedRaw) {
        // Keep custom-owned tunnel portals in `portals` so mouthOutlines() still carves
        // the ground open and the drivable bore floor + walls remain connected; suppress
        // only the duplicate procedural concrete headwall when covered.
        let suppressHeadwall = false;
        if (bespokeStructureWayIds && bespokeStructureWayIds.size > 0) {
            suppressHeadwall = p.members.some(m => m.osmId && bespokeStructureWayIds.has(String(m.osmId)));
        } else {
            for (const cm of localCustomModels) {
                if (Math.hypot(cm.x - p.x, cm.z - p.z) <= Math.max(10, Math.min(22, cm.radiusM * 0.7))) {
                    suppressHeadwall = true;
                    break;
                }
            }
        }

        const ux = p.ux;
        const uz = p.uz;
        const rx = -uz;
        const rz = ux;
        const trackPad = p.category === 'rail' ? 1.85 : p.halfW + 0.45;
        let minLat = -trackPad;
        let maxLat = trackPad;
        for (const m of p.members) {
            const lat = (m.x - p.x) * rx + (m.z - p.z) * rz;
            const mPad = p.category === 'rail' ? 1.85 : m.halfW + 0.45;
            if (lat - mPad < minLat) minLat = lat - mPad;
            if (lat + mPad > maxLat) maxLat = lat + mPad;
        }
        const centerShift = 0.5 * (minLat + maxLat);
        const px = p.x + rx * centerShift;
        const pz = p.z + rz * centerShift;
        const clearHalfW = Math.max(3.0, Math.min(8.2, 0.5 * (maxLat - minLat) + WALKWAY_WIDTH_M));
        const clearH = p.category === 'rail' ? RAIL_CLEAR_H_M : ROAD_CLEAR_H_M;

        const floorY = floorAt(p.x, p.z, p.category);
        if (floorY === null) continue;

        const hillY = Math.max(
            sampleGround(px + ux * 2.5, pz + uz * 2.5),
            sampleGround(px + ux * 6.5, pz + uz * 6.5),
            sampleGround(px + ux * 11.0, pz + uz * 11.0),
            sampleGround(px + ux * 16.0, pz + uz * 16.0),
        );
        // Find where the hillside achieves full cover over the tunnel roof so the cut-and-cover hood seals cleanly
        let hoodEndU = 5.5;
        for (let u = 3.0; u <= 18.0; u += 1.5) {
            const cY = Math.min(
                sampleGround(px + ux * u, pz + uz * u),
                sampleGround(px + ux * u - rx * (clearHalfW * 0.7), pz + uz * u - rz * (clearHalfW * 0.7)),
                sampleGround(px + ux * u + rx * (clearHalfW * 0.7), pz + uz * u + rz * (clearHalfW * 0.7)),
            );
            hoodEndU = u;
            if (cY >= floorY + clearH + 0.65) break;
        }
        // A railway or street running over the portal limits how high the headwall stands.
        let under = Infinity;
        for (const r of [-1, -0.5, 0, 0.5, 1]) {
            for (const u of [-1.4, 0.2, 1.8]) {
                const at = r * (clearHalfW + PIER_W_M);
                under = Math.min(under, undersideAt(px + ux * u + rx * at, pz + uz * u + rz * at, floorY + 2.5));
            }
        }
        const parapetTopY = Math.max(floorY + clearH + 0.1, Math.min(under - 0.5,
            Math.max(floorY + clearH + 1.35, Math.min(floorY + clearH + 3.4, hillY + 0.65))));

        // Room for the headwall on each side before it would stand in another way.
        const pierW = [-1, 1].map((side) => {
            let w = PIER_W_M;
            for (const u of [-1.2, 0]) {
                for (let r = 0.4; r <= PIER_W_M; r += 0.4) {
                    const at = side * (clearHalfW + r);
                    if (nextEdgeAt(px + ux * u + rx * at, pz + uz * u + rz * at, floorY, clearH) < 0.5) { w = Math.min(w, r - 0.4); break; }
                }
            }
            return Math.max(0.35, w);
        });
        const bore = stitched.find(t => t.category === p.category && [t.line[0], t.line[t.line.length - 1]].some(e => Math.hypot(e[0] - p.x, e[1] - p.z) < 9));
        const halfBore = bore ? Math.max(3.0, bore.lenM * 0.5 - 2.4) : 18.0;

        portals.push({
            pierW,
            x: px,
            z: pz,
            ux,
            uz,
            rx,
            rz,
            floorY,
            hillY,
            clearHalfW,
            clearH,
            hoodEndU: Math.min(halfBore, Math.max(4.5, Math.min(18.0, hoodEndU + 1.5))),
            parapetTopY,
            category: p.category,
            suppressHeadwall,
        });
    }

    // Tunnels side by side share the room between their openings: a headwall as wide as it
    // likes would stand in front of its neighbour.
    for (const p of portals) {
        for (const q of portals) {
            if (q === p || Math.abs(p.ux * q.ux + p.uz * q.uz) < 0.7 || Math.abs(p.floorY - q.floorY) > p.clearH) continue;
            const u = (q.x - p.x) * p.ux + (q.z - p.z) * p.uz;
            const r = (q.x - p.x) * p.rx + (q.z - p.z) * p.rz;
            if (Math.abs(u) > 20 || Math.abs(r) < p.clearHalfW) continue;
            const side = r < 0 ? 0 : 1;
            p.pierW[side] = Math.max(0.35, Math.min(p.pierW[side], (Math.abs(r) - p.clearHalfW - q.clearHalfW) / 2));
        }
    }

    // 3. Group parallel stitched tunnel tracks into unified multi-track bore corridors
    const findPortal = (pt, category) => {
        let best = null;
        let bestD = 15.0;
        for (const p of portals) {
            if (p.category !== category) continue;
            const d = Math.hypot(p.x - pt[0], p.z - pt[1]);
            if (d < bestD) { bestD = d; best = p; }
        }
        return best;
    };

    const boreGroups = [];
    for (const tun of stitched) {
        const startPortal = findPortal(tun.line[0], tun.category);
        const endPortal = findPortal(tun.line[tun.line.length - 1], tun.category);
        // Only a bore that runs beside another one for its whole length shares its vault.
        const near = tun.category === 'rail' ? 14.0 : 9.0;
        const group = boreGroups.find(g => g.category === tun.category
            && resampleLine(tun.line, 8.0).every(p => pointToPolylineDistM(p[0], p[1], g.primary.line) <= near));
        if (group) {
            group.tracks.push(tun);
            group.maxHalfW = Math.max(group.maxHalfW, tun.halfW);
            // Never overwrite a primary centerline's start/end portal with a secondary track's portal
            // (a reverse-oriented parallel track would otherwise assign the same portal to both ends!).
        } else {
            boreGroups.push({
                category: tun.category,
                primary: tun,
                tracks: [tun],
                startPortal,
                endPortal: endPortal !== startPortal ? endPortal : null,
                maxHalfW: tun.halfW,
            });
        }
    }

    // 4. Finalize bore centerlines, exact per-station half-widths, and civil longitudinal grades
    //    once the conditioned terrain sampler `sampleLocal` is available.
    let finalizedBores = null;
    function finalizeBores(sampleLocal) {
        if (finalizedBores) return finalizedBores;
        finalizedBores = [];
        for (const grp of boreGroups) {
            const tun = grp.primary;
            const startPortal = grp.startPortal;
            const endPortal = grp.endPortal;
            const smoothedPrimary = smoothRailPolyline(tun.line, {
                maxFilletM: 14.0,
                minTurnDeg: 2.0,
                sampleSpacingM: 3.0,
            }).pts;
            const pts = resampleLine(smoothedPrimary, 5.0);
            if (pts.length < 2) continue;

            // Strip degenerate points right inside the headwall throat, then snap portal endpoints
            // cleanly at u = -PORTAL_FLOOR_SKIRT_M, u = 0.0, and u = +1.6 (uBack) so the tunnel
            // lining connects flush vertex-for-vertex into the concrete portal soffit with zero sky gap.
            if (startPortal) {
                while (pts.length > 2) {
                    const u = (pts[0][0] - startPortal.x) * startPortal.ux + (pts[0][1] - startPortal.z) * startPortal.uz;
                    if (u < 2.6) pts.shift();
                    else break;
                }
                pts.unshift(
                    [startPortal.x - startPortal.ux * PORTAL_FLOOR_SKIRT_M, startPortal.z - startPortal.uz * PORTAL_FLOOR_SKIRT_M],
                    [startPortal.x, startPortal.z],
                    [startPortal.x + startPortal.ux * 1.6, startPortal.z + startPortal.uz * 1.6],
                );
            }
            if (endPortal) {
                while (pts.length > 2) {
                    const last = pts[pts.length - 1];
                    const u = (last[0] - endPortal.x) * endPortal.ux + (last[1] - endPortal.z) * endPortal.uz;
                    if (u < 2.6) pts.pop();
                    else break;
                }
                pts.push(
                    [endPortal.x + endPortal.ux * 1.6, endPortal.z + endPortal.uz * 1.6],
                    [endPortal.x, endPortal.z],
                    [endPortal.x - endPortal.ux * PORTAL_FLOOR_SKIRT_M, endPortal.z - endPortal.uz * PORTAL_FLOOR_SKIRT_M],
                );
            }

            const clearH = grp.category === 'rail' ? RAIL_CLEAR_H_M : ROAD_CLEAR_H_M;
            const cumDist = new Float64Array(pts.length);
            for (let i = 1; i < pts.length; i += 1) {
                cumDist[i] = cumDist[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
            }
            const totalLen = Math.max(1e-3, cumDist[pts.length - 1]);

            // Compute exact lateral envelope across all tracks in the group.
            // Resample every secondary track at 4 m so long straight OSM tunnel ways
            // (whose raw vertices can be 40-80 m apart) never pinch the bore down to
            // single-track width between sparse vertices.
            const otherPts = [];
            for (const tr of grp.tracks) {
                if (tr === tun) continue;
                for (const p of resampleLine(tr.line, 4.0)) otherPts.push(p);
            }
            const halfWidths = new Float64Array(pts.length);
            const rawShifts = new Float64Array(pts.length);
            const origRx = new Float64Array(pts.length);
            const origRz = new Float64Array(pts.length);
            const trackClear = grp.category === 'rail' ? 2.4 : Math.max(2.15, grp.maxHalfW + 0.45);
            const minHalfW = Math.max(3.0, trackClear + WALKWAY_WIDTH_M);
            // Pass A: compute lateral shifts & widths from the UNMODIFIED centerline
            // (never mutate `pts[i]` in-place during tangent evaluation, which created
            // sawtooth zig-zags and bow-tie floor gaps on wide curving bores!).
            for (let i = 0; i < pts.length; i += 1) {
                const prev = pts[Math.max(0, i - 1)];
                const next = pts[Math.min(pts.length - 1, i + 1)];
                const tx = next[0] - prev[0];
                const tz = next[1] - prev[1];
                const tLen = Math.hypot(tx, tz) || 1;
                const ux = tx / tLen;
                const uz = tz / tLen;
                const rx = -uz;
                const rz = ux;
                origRx[i] = rx;
                origRz[i] = rz;
                let minR = -minHalfW;
                let maxR = minHalfW;
                for (const tp of otherPts) {
                    const dx = tp[0] - pts[i][0];
                    const dz = tp[1] - pts[i][1];
                    if (Math.abs(dx * ux + dz * uz) > 10.0) continue;
                    const lat = dx * rx + dz * rz;
                    if (Math.abs(lat) > 15.0) continue;
                    if (lat - (trackClear + WALKWAY_WIDTH_M) < minR) minR = lat - (trackClear + WALKWAY_WIDTH_M);
                    if (lat + (trackClear + WALKWAY_WIDTH_M) > maxR) maxR = lat + (trackClear + WALKWAY_WIDTH_M);
                }
                // Match exact portal clearHalfW right at the headwall so lining seats flush
                const nearStart = startPortal && cumDist[i] <= PORTAL_FLOOR_SKIRT_M + 26.0;
                const nearEnd = endPortal && (totalLen - cumDist[i]) <= PORTAL_FLOOR_SKIRT_M + 26.0;
                let portalW = 0;
                if (nearStart) {
                    const dInto = Math.max(0, cumDist[i] - (PORTAL_FLOOR_SKIRT_M + 1.6));
                    portalW = Math.max(0, 1 - dInto / 24.0);
                    portalW = portalW * portalW * (3 - 2 * portalW);
                    const pLat = (startPortal.x - pts[i][0]) * rx + (startPortal.z - pts[i][1]) * rz;
                    minR = Math.min(minR, minR * (1 - portalW) + (pLat - startPortal.clearHalfW) * portalW);
                    maxR = Math.max(maxR, maxR * (1 - portalW) + (pLat + startPortal.clearHalfW) * portalW);
                } else if (nearEnd) {
                    const dInto = Math.max(0, (totalLen - cumDist[i]) - (PORTAL_FLOOR_SKIRT_M + 1.6));
                    portalW = Math.max(0, 1 - dInto / 24.0);
                    portalW = portalW * portalW * (3 - 2 * portalW);
                    const pLat = (endPortal.x - pts[i][0]) * rx + (endPortal.z - pts[i][1]) * rz;
                    minR = Math.min(minR, minR * (1 - portalW) + (pLat - endPortal.clearHalfW) * portalW);
                    maxR = Math.max(maxR, maxR * (1 - portalW) + (pLat + endPortal.clearHalfW) * portalW);
                }
                const pinnedStart = startPortal && i <= 2;
                const pinnedEnd = endPortal && i >= pts.length - 3;
                rawShifts[i] = (pinnedStart || pinnedEnd) ? 0 : 0.5 * (minR + maxR) * (1 - portalW);
                halfWidths[i] = Math.min(9.0, Math.max(minHalfW, 0.5 * (maxR - minR)));
            }
            // Pin exact portal mouth widths across the entire headwall throat (u = -8 .. +1.6 m)
            if (startPortal) {
                halfWidths[0] = startPortal.clearHalfW;
                halfWidths[1] = startPortal.clearHalfW;
                halfWidths[2] = startPortal.clearHalfW;
            }
            if (endPortal) {
                halfWidths[pts.length - 1] = endPortal.clearHalfW;
                halfWidths[pts.length - 2] = endPortal.clearHalfW;
                halfWidths[pts.length - 3] = endPortal.clearHalfW;
            }
            const smoothStart = startPortal ? 3 : 1;
            const smoothEnd = endPortal ? pts.length - 3 : pts.length - 1;
            // Smooth shifts & halfWidths BEFORE applying shifts so the bore never kinks
            for (let pass = 0; pass < 4; pass += 1) {
                const sCopy = Float64Array.from(rawShifts);
                const wCopy = Float64Array.from(halfWidths);
                for (let i = smoothStart; i < smoothEnd; i += 1) {
                    rawShifts[i] = sCopy[i - 1] * 0.25 + sCopy[i] * 0.5 + sCopy[i + 1] * 0.25;
                    halfWidths[i] = wCopy[i - 1] * 0.25 + wCopy[i] * 0.5 + wCopy[i + 1] * 0.25;
                }
            }
            for (let i = smoothStart; i < smoothEnd; i += 1) {
                pts[i] = [pts[i][0] + origRx[i] * rawShifts[i], pts[i][1] + origRz[i] * rawShifts[i]];
            }
            for (let pass = 0; pass < 3; pass += 1) {
                const pCopy = pts.map(p => [p[0], p[1]]);
                for (let i = smoothStart; i < smoothEnd; i += 1) {
                    pts[i][0] = pCopy[i - 1][0] * 0.25 + pCopy[i][0] * 0.5 + pCopy[i + 1][0] * 0.25;
                    pts[i][1] = pCopy[i - 1][1] * 0.25 + pCopy[i][1] * 0.5 + pCopy[i + 1][1] * 0.25;
                }
            }
            // Recompute cumulative chainage after lateral centering & smoothing
            cumDist[0] = 0;
            for (let i = 1; i < pts.length; i += 1) {
                cumDist[i] = cumDist[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
            }
            const updatedTotalLen = Math.max(1e-3, cumDist[pts.length - 1]);

            // Portal chainages: index 1 when a skirt was put in front of the start portal.
            const sStart = startPortal ? cumDist[Math.min(1, pts.length - 1)] : 0;
            const sEnd = endPortal ? cumDist[Math.max(0, pts.length - 2)] : updatedTotalLen;
            // Floors are the solved profile; the skirts outside a portal hold its level.
            const floorYs = new Float64Array(pts.length).fill(NaN);
            for (let i = 0; i < pts.length; i += 1) {
                if (startPortal && cumDist[i] <= sStart + 0.05) floorYs[i] = startPortal.floorY;
                else if (endPortal && cumDist[i] >= sEnd - 0.05) floorYs[i] = endPortal.floorY;
                else floorYs[i] = floorAt(pts[i][0], pts[i][1], grp.category) ?? NaN;
            }
            for (let i = 1; i < pts.length; i += 1) if (!Number.isFinite(floorYs[i])) floorYs[i] = floorYs[i - 1];
            for (let i = pts.length - 2; i >= 0; i -= 1) if (!Number.isFinite(floorYs[i])) floorYs[i] = floorYs[i + 1];
            if (!Number.isFinite(floorYs[0])) continue;

            // Compute smooth station right-vectors and enforce monotonic forward progression
            // along both outer walls so wide curved bores can never bow-tie on inner bends.
            const rights = [];
            for (let i = 0; i < pts.length; i += 1) {
                const prev = pts[Math.max(0, i - 1)];
                const next = pts[Math.min(pts.length - 1, i + 1)];
                const tx = next[0] - prev[0];
                const tz = next[1] - prev[1];
                const tLen = Math.hypot(tx, tz) || 1;
                rights.push([-tz / tLen, tx / tLen]);
            }
            // Gently smooth right-vectors along interior stations so rapid curvature transitions
            // never cause consecutive cross-section rings to cross on the inner radius.
            for (let pass = 0; pass < 2; pass += 1) {
                const rCopy = rights.map(r => [r[0], r[1]]);
                for (let i = smoothStart; i < smoothEnd; i += 1) {
                    const rx = rCopy[i - 1][0] * 0.25 + rCopy[i][0] * 0.5 + rCopy[i + 1][0] * 0.25;
                    const rz = rCopy[i - 1][1] * 0.25 + rCopy[i][1] * 0.5 + rCopy[i + 1][1] * 0.25;
                    const l = Math.hypot(rx, rz) || 1;
                    rights[i] = [rx / l, rz / l];
                }
            }
            let minX = Infinity; let maxX = -Infinity; let minZ = Infinity; let maxZ = -Infinity;
            for (let i = 0; i < pts.length; i += 1) {
                const pad = halfWidths[i] + 2.0;
                if (pts[i][0] - pad < minX) minX = pts[i][0] - pad;
                if (pts[i][0] + pad > maxX) maxX = pts[i][0] + pad;
                if (pts[i][1] - pad < minZ) minZ = pts[i][1] - pad;
                if (pts[i][1] + pad > maxZ) maxZ = pts[i][1] + pad;
            }

            finalizedBores.push({
                category: grp.category,
                tracks: grp.tracks,
                startPortal,
                endPortal,
                pts,
                cumDist,
                sStart,
                sEnd,
                totalLen,
                halfWidths,
                floorYs,
                rights,
                clearH,
                bbox: { minX, maxX, minZ, maxZ },
            });
        }
        return finalizedBores;
    }

    // Carves ONLY the rising hill face strictly INSIDE the portal headwall (u >= 0.0)
    // and strictly between the concrete piers (`|r| < clearHalfW + MOUTH_LAP_M`) and reaching
    // below the tunnel crown (`lowY < floorY + clearH + 0.15`), NEVER carving open-air ground
    // outside the portal mouth (u < 0) so ballast, grass, and sidewalks seat 100% snugly!
    const excludePortalIndexOnly = portals.length
        ? (cx, lowY, cz) => {
            for (let pIdx = 0; pIdx < portals.length; pIdx += 1) {
                const p = portals[pIdx];
                const dx = cx - p.x;
                const dz = cz - p.z;
                const u = dx * p.ux + dz * p.uz;
                if (u < 0.0 || u > p.hoodEndU + 1.2) continue;
                const r = Math.abs(dx * p.rx + dz * p.rz);
                if (r > p.clearHalfW + MOUTH_LAP_M) continue;
                if (lowY < p.floorY + p.clearH + 0.15) return pIdx;
            }
            return -1;
        }
        : null;

    function findExcludingPortalIndex(sampleLocal) {
        const bores = finalizeBores(sampleLocal);
        if (!portals.length && !bores.length) return () => -1;
        return (cx, lowY, cz, highY = lowY) => {
            if (excludePortalIndexOnly) {
                const hit = excludePortalIndexOnly(cx, lowY, cz);
                if (hit >= 0) return hit;
            }
            for (const b of bores) {
                if (cx < b.bbox.minX || cx > b.bbox.maxX || cz < b.bbox.minZ || cz > b.bbox.maxZ) continue;
                for (let i = 0; i < b.pts.length - 1; i += 1) {
                    const sMid = (b.cumDist[i] + b.cumDist[i + 1]) * 0.5;
                    const dStart = b.startPortal ? (sMid - b.sStart) : Infinity;
                    const dEnd = b.endPortal ? (b.sEnd - sMid) : Infinity;
                    // Strictly carve intentional portal throat openings only (0 <= d <= hoodEndU + 2.5 m):
                    // never punch open sinkholes into parks or streets mid-mountain over deep bores!
                    const inStartMouth = b.startPortal && dStart >= 0.0 && dStart <= b.startPortal.hoodEndU + 2.5;
                    const inEndMouth = b.endPortal && dEnd >= 0.0 && dEnd <= b.endPortal.hoodEndU + 2.5;
                    if (!inStartMouth && !inEndMouth) continue;
                    const ax = b.pts[i][0]; const az = b.pts[i][1];
                    const bx = b.pts[i + 1][0]; const bz = b.pts[i + 1][1];
                    const dx = bx - ax; const dz = bz - az;
                    const lenSq = dx * dx + dz * dz;
                    if (lenSq < 1e-6) continue;
                    const rawT = ((cx - ax) * dx + (cz - az) * dz) / lenSq;
                    // Never carve backward into open-air approaches outside a portal mouth.
                    if (b.startPortal && b.cumDist[i] <= b.sStart + 0.05 && rawT < 0) continue;
                    if (b.endPortal && b.cumDist[i + 1] >= b.sEnd - 0.05 && rawT > 1) continue;
                    const t = Math.max(0, Math.min(1, rawT));
                    const px = ax + dx * t; const pz = az + dz * t;
                    const hw = b.halfWidths[i] + (b.halfWidths[i + 1] - b.halfWidths[i]) * t;
                    if ((cx - px) ** 2 + (cz - pz) ** 2 > (hw + MOUTH_LAP_M) ** 2) continue;
                    const fy = b.floorYs[i] + (b.floorYs[i + 1] - b.floorYs[i]) * t;
                    if ((lowY + highY) / 2 > fy + 0.25 && lowY < fy + b.clearH - 0.10) {
                        const targetPortal = (inStartMouth && (!inEndMouth || dStart <= dEnd))
                            ? b.startPortal
                            : b.endPortal;
                        return portals.indexOf(targetPortal);
                    }
                }
            }
            return -1;
        };
    }

    function createGroundExcluder(sampleLocal) {
        const bores = finalizeBores(sampleLocal);
        if (!portals.length && !bores.length) return null;
        const finder = findExcludingPortalIndex(sampleLocal);
        return (cx, lowY, cz, highY = lowY) => finder(cx, lowY, cz, highY) >= 0;
    }

    // Returns the portal index at road or track level on the threshold of a portal, or -1.
    function thresholdPortalIndex(x, z, y) {
        for (let pIdx = 0; pIdx < portals.length; pIdx += 1) {
            const p = portals[pIdx];
            const u = (x - p.x) * p.ux + (z - p.z) * p.uz;
            const r = Math.abs((x - p.x) * p.rx + (z - p.z) * p.rz);
            if (Math.abs(u) < 1.4 && r < p.clearHalfW && Math.abs(y - p.floorY) < 1.5) return pIdx;
        }
        return -1;
    }

    // Is a point at road or track level on the threshold of a portal, where no kerb or wall belongs?
    function onThreshold(x, z, y) {
        return thresholdPortalIndex(x, z, y) >= 0;
    }

    // Outlines of the ground openings above, for the ground meshes to be split along.
    function mouthOutlines(sampleLocal) {
        const quad = (a, b, ux, uz, h0, h1) => ({
            outer: [[a[0] + uz * h0, a[1] - ux * h0], [b[0] + uz * h1, b[1] - ux * h1], [b[0] - uz * h1, b[1] + ux * h1], [a[0] - uz * h0, a[1] + ux * h0]],
            holes: [],
        });
        const out = portals.map(p => quad([p.x, p.z], [p.x + p.ux * (p.hoodEndU + 1.2), p.z + p.uz * (p.hoodEndU + 1.2)], p.ux, p.uz, p.clearHalfW + MOUTH_LAP_M, p.clearHalfW + MOUTH_LAP_M));
        for (const b of finalizeBores(sampleLocal)) {
            for (let i = 0; i + 1 < b.pts.length; i += 1) {
                const sMid = (b.cumDist[i] + b.cumDist[i + 1]) * 0.5;
                const d = Math.min(b.startPortal ? Math.abs(sMid - b.sStart - b.startPortal.hoodEndU * 0.5) - b.startPortal.hoodEndU * 0.5 : Infinity,
                    b.endPortal ? Math.abs(b.sEnd - sMid - b.endPortal.hoodEndU * 0.5) - b.endPortal.hoodEndU * 0.5 : Infinity);
                if (d > 2.5) continue;
                const dx = b.pts[i + 1][0] - b.pts[i][0];
                const dz = b.pts[i + 1][1] - b.pts[i][1];
                const l = Math.hypot(dx, dz);
                if (l > 1e-3) out.push(quad(b.pts[i], b.pts[i + 1], dx / l, dz / l, b.halfWidths[i] + MOUTH_LAP_M, b.halfWidths[i + 1] + MOUTH_LAP_M));
            }
        }
        return out;
    }

    // Tests whether a 2D surface point lies in an open portal cutting or on the headwall itself
    // where street lamps, traffic lights, crosswalks, and trees should not be placed.
    function isInPortalCutout2D(x, z) {
        for (const p of portals) {
            const dx = x - p.x;
            const dz = z - p.z;
            const u = dx * p.ux + dz * p.uz;
            if (u < -16.0 || u > 2.2) continue;
            const r = Math.abs(dx * p.rx + dz * p.rz);
            if (r <= p.clearHalfW + 1.4) return true;
        }
        return false;
    }

    // Returns the highest underground tunnel clearance ceiling above (x, z), or null if not over a bore.
    function ceilingAt(x, z, sampleLocal) {
        const bores = finalizeBores(sampleLocal);
        let maxCeil = null;
        for (const b of bores) {
            if (x < b.bbox.minX || x > b.bbox.maxX || z < b.bbox.minZ || z > b.bbox.maxZ) continue;
            for (let i = 0; i < b.pts.length - 1; i += 1) {
                const ax = b.pts[i][0]; const az = b.pts[i][1];
                const bx = b.pts[i + 1][0]; const bz = b.pts[i + 1][1];
                const dx = bx - ax; const dz = bz - az;
                const lenSq = dx * dx + dz * dz;
                if (lenSq < 1e-6) continue;
                const t = Math.max(0, Math.min(1, ((x - ax) * dx + (z - az) * dz) / lenSq));
                const cx = ax + dx * t; const cz = az + dz * t;
                const hw = b.halfWidths[i] + (b.halfWidths[i + 1] - b.halfWidths[i]) * t;
                if ((x - cx) ** 2 + (z - cz) ** 2 > (hw + 0.10) ** 2) continue;
                const fy = b.floorYs[i] + (b.floorYs[i + 1] - b.floorYs[i]) * t;
                const cY = fy + b.clearH + 0.05;
                if (maxCeil === null || cY > maxCeil) maxCeil = cY;
            }
        }
        return maxCeil;
    }

    // Returns oriented 3D clearance boxes along every bore segment so building walls & basements
    // protruding downward into a tunnel vault are surgically carved off at the clearance envelope.
    function getClearanceCorridors(sampleLocal) {
        const bores = finalizeBores(sampleLocal);
        const boxes = [];
        for (const b of bores) {
            for (let i = 0; i < b.pts.length - 1; i += 1) {
                const ax = b.pts[i][0]; const az = b.pts[i][1];
                const bx = b.pts[i + 1][0]; const bz = b.pts[i + 1][1];
                const dx = bx - ax; const dz = bz - az;
                const len = Math.hypot(dx, dz);
                if (len < 0.1) continue;
                const ux = dx / len;
                const uz = dz / len;
                const rx = -uz;
                const rz = ux;
                const mx = (ax + bx) * 0.5;
                const mz = (az + bz) * 0.5;
                const halfLen = len * 0.5 + 0.65;
                const halfW = Math.max(b.halfWidths[i], b.halfWidths[i + 1]) + 0.35;
                const floorY = Math.min(b.floorYs[i], b.floorYs[i + 1]) - 1.5;
                const ceilY = Math.max(b.floorYs[i], b.floorYs[i + 1]) + b.clearH + 0.45;
                const extX = Math.abs(ux) * halfLen + Math.abs(rx) * halfW;
                const extZ = Math.abs(uz) * halfLen + Math.abs(rz) * halfW;
                boxes.push({
                    mx, mz, ux, uz, rx, rz, halfLen, halfW, floorY, ceilY,
                    minX: mx - extX, maxX: mx + extX, minZ: mz - extZ, maxZ: mz + extZ,
                });
            }
        }
        return boxes;
    }

    // Tests whether a 3D point (e.g. a building basement or foundation skirt vertex) intrudes
    // downward into any underground tunnel bore envelope.
    function isInsideTunnelClearance(x, y, z, sampleLocal) {
        const bores = finalizeBores(sampleLocal);
        for (const b of bores) {
            if (x < b.bbox.minX || x > b.bbox.maxX || z < b.bbox.minZ || z > b.bbox.maxZ) continue;
            for (let i = 0; i < b.pts.length - 1; i += 1) {
                const ax = b.pts[i][0]; const az = b.pts[i][1];
                const bx = b.pts[i + 1][0]; const bz = b.pts[i + 1][1];
                const dx = bx - ax; const dz = bz - az;
                const lenSq = dx * dx + dz * dz;
                if (lenSq < 1e-6) continue;
                const t = Math.max(0, Math.min(1, ((x - ax) * dx + (z - az) * dz) / lenSq));
                const cx = ax + dx * t; const cz = az + dz * t;
                const hw = b.halfWidths[i] + (b.halfWidths[i + 1] - b.halfWidths[i]) * t;
                if ((x - cx) ** 2 + (z - cz) ** 2 > (hw + 0.8) ** 2) continue;
                const fy = b.floorYs[i] + (b.floorYs[i + 1] - b.floorYs[i]) * t;
                if (y >= fy - 1.5 && y <= fy + b.clearH + 0.65) return true;
            }
        }
        return false;
    }

    function emit({
        structCollector,
        liningCollector,
        floorCollector,
        railCollector,
        sleeperCollector = null,
        catenaryCollector,
        lightCollector,
        sampleLocal,
        addSteelRailsFn,
        addRailSleeperStripFn = null,
        assignSleeperLayersFn = null,
        outWalls = null,
        outMarkers = null,
        outProvenance = null,
    }) {
        const bores = finalizeBores(sampleLocal);
        const portalHeadwallSpans = new Array(portals.length).fill(null);

        // 1. Monumental arched concrete portal headwalls, cut-and-cover hoods, & sloped wing walls
        //    (owned strictly by the single tile [0..spanX, 0..spanZ) containing the portal mouth)
        for (let pIdx = 0; pIdx < portals.length; pIdx += 1) {
            const p = portals[pIdx];
            if (!p.suppressHeadwall && p.x >= 0 && p.x < frame.spanX && p.z >= 0 && p.z < frame.spanZ) {
                const startIdx = structCollector.indices.length;
                emitArchedPortalHeadwall(structCollector, p, sampleLocal);
                const count = structCollector.indices.length - startIdx;
                if (count > 0) {
                    portalHeadwallSpans[pIdx] = { firstIndex: startIdx, indexCount: count };
                }
            }
        }
        if (outProvenance) {
            outProvenance.portalHeadwallSpans = portalHeadwallSpans;
            outProvenance.tunnelBores ||= [];
            outProvenance.railWays ||= [];
        }

        // Where bores branch or cross, the lining of one must not close off the other.
        const insideOtherBore = (own, x, z, y) => bores.some((b) => {
            if (b === own || x < b.bbox.minX || x > b.bbox.maxX || z < b.bbox.minZ || z > b.bbox.maxZ) return false;
            for (let i = 0; i + 1 < b.pts.length; i += 1) {
                const dx = b.pts[i + 1][0] - b.pts[i][0];
                const dz = b.pts[i + 1][1] - b.pts[i][1];
                const t = Math.max(0, Math.min(1, ((x - b.pts[i][0]) * dx + (z - b.pts[i][1]) * dz) / (dx * dx + dz * dz || 1)));
                const hw = b.halfWidths[i] + (b.halfWidths[i + 1] - b.halfWidths[i]) * t;
                if (Math.hypot(x - b.pts[i][0] - dx * t, z - b.pts[i][1] - dz * t) < hw - 0.1
                    && Math.abs(b.floorYs[i] + (b.floorYs[i + 1] - b.floorYs[i]) * t - y) < 2.5) return true;
            }
            return false;
        });

        // 2. Full-length lined vaulted bores with safety walkways, arch ribs, lights, rails & catenary
        for (let boreIdx = 0; boreIdx < bores.length; boreIdx += 1) {
            const b = bores[boreIdx];
            const { pts, cumDist, halfWidths, floorYs, rights, clearH, startPortal, endPortal } = b;
            const rings = [];
            for (let i = 0; i < pts.length; i += 1) {
                const [px, pz] = pts[i];
                const [rx, rz] = rights[i];
                const fy = floorYs[i];
                const hw = halfWidths[i];
                const profile = archProfileOffsets(hw, clearH);
                rings.push(profile.map(([rOff, yOff]) => [px + rx * rOff, fy + yOff, pz + rz * rOff]));
            }

            const emittedRings = [];
            let nextRibDist = (startPortal ? PORTAL_FLOOR_SKIRT_M : 0) + 12.0;

            for (let i = 0; i < pts.length - 1; i += 1) {
                const mx = (pts[i][0] + pts[i + 1][0]) * 0.5;
                const mz = (pts[i][1] + pts[i + 1][1]) * 0.5;
                const hw0 = halfWidths[i];
                const hw1 = halfWidths[i + 1];
                // Generous border overlap (>= half-width + 5 m) so wide multi-track bores
                // hugging a tile edge or 4-tile corner never leave a gap on the neighbor tile.
                const margin = Math.max(14.0, Math.max(hw0, hw1) + 5.0);
                if (!insideBounds(mx, mz, frame, margin)) continue;

                const floorStart = floorCollector.indices.length;
                const structStart = structCollector.indices.length;
                const liningStart = liningCollector.indices.length;
                const lightStart = lightCollector ? lightCollector.indices.length : 0;
                const wallStartLocal = outWalls ? Math.floor(outWalls.length / 8) : 0;

                const r0 = rings[i];
                const r1 = rings[i + 1];
                const sMid = (cumDist[i] + cumDist[i + 1]) * 0.5;
                const dFromStart = startPortal ? (sMid - b.sStart) : 9999;
                const dFromEnd = endPortal ? (b.sEnd - sMid) : 9999;
                // Slightly recess the external threshold apron (-1.5 cm) so open-air ballast & sleepers
                // outside u < 0 never Z-fight the concrete threshold while keeping 0-gap support.
                const apronDrop = (dFromStart < 0.0 || dFromEnd < 0.0) ? -0.015 : 0.0;
                const f0L = apronDrop ? [r0[0][0], r0[0][1] + apronDrop, r0[0][2]] : r0[0];
                const f0R = apronDrop ? [r0[r0.length - 1][0], r0[r0.length - 1][1] + apronDrop, r0[r0.length - 1][2]] : r0[r0.length - 1];
                const f1L = apronDrop ? [r1[0][0], r1[0][1] + apronDrop, r1[0][2]] : r1[0];
                const f1R = apronDrop ? [r1[r1.length - 1][0], r1[r1.length - 1][1] + apronDrop, r1[r1.length - 1][2]] : r1[r1.length - 1];
                const my = (floorYs[i] + floorYs[i + 1]) * 0.5;
                const rx0 = rights[i][0]; const rz0 = rights[i][1];
                const rx1 = rights[i + 1][0]; const rz1 = rights[i + 1][1];

                const recordEmittedRing = () => {
                    if (!outProvenance) return;
                    const spans = [];
                    const pushSpan = (kind, start, cur) => {
                        if (cur > start) spans.push({ kind, firstIndex: start, indexCount: cur - start });
                    };
                    pushSpan('bridgeDeck', floorStart, floorCollector.indices.length);
                    pushSpan('bridgeStructure', structStart, structCollector.indices.length);
                    pushSpan('passage', liningStart, liningCollector.indices.length);
                    if (lightCollector) pushSpan('roadMarking', lightStart, lightCollector.indices.length);
                    const wallEndLocal = outWalls ? Math.floor(outWalls.length / 8) : wallStartLocal;
                    const wallCount = wallEndLocal - wallStartLocal;
                    if (!spans.length && !wallCount) return;
                    emittedRings.push({
                        axisFromM: cumDist[i],
                        axisToM: cumDist[i + 1],
                        sMid,
                        dFromStart,
                        dFromEnd,
                        cx: mx,
                        cz: mz,
                        floorY: my,
                        crownY: my + clearH,
                        halfWidthM: Math.max(hw0, hw1),
                        wallStartLocal,
                        wallCount,
                        spans,
                        markerIndices: [],
                    });
                };

                // Walkable/drivable tunnel floor slab (+Y upward normal)
                pushOrientedQuad(floorCollector, f0L, f1L, f1R, f0R, 0, 1, 0);

                // Strictly start the interior arch vault & ribs at the portal headwall using
                // arc-length chainage (100% invariant on 270° spiral and loop tunnels!).
                if (dFromStart < -0.05 || dFromEnd < -0.05) {
                    recordEmittedRing();
                    continue;
                }

                // Continuous raised concrete safety walkways (banquettes) along both tunnel walls
                const ww = Math.min(WALKWAY_WIDTH_M, Math.min(hw0, hw1) * 0.25);
                for (const side of [-1, 1]) {
                    if (insideOtherBore(b, mx + rx0 * side * hw0, mz + rz0 * side * hw0, my)) continue;
                    const out0 = side * hw0;
                    const in0 = side * (hw0 - ww);
                    const out1 = side * hw1;
                    const in1 = side * (hw1 - ww);
                    const y0 = floorYs[i];
                    const y1 = floorYs[i + 1];
                    const w0Out = [pts[i][0] + rx0 * out0, y0 + WALKWAY_HEIGHT_M, pts[i][1] + rz0 * out0];
                    const w0In = [pts[i][0] + rx0 * in0, y0 + WALKWAY_HEIGHT_M, pts[i][1] + rz0 * in0];
                    const w1In = [pts[i + 1][0] + rx1 * in1, y1 + WALKWAY_HEIGHT_M, pts[i + 1][1] + rz1 * in1];
                    const w1Out = [pts[i + 1][0] + rx1 * out1, y1 + WALKWAY_HEIGHT_M, pts[i + 1][1] + rz1 * out1];
                    const b0In = [pts[i][0] + rx0 * in0, y0, pts[i][1] + rz0 * in0];
                    const b1In = [pts[i + 1][0] + rx1 * in1, y1, pts[i + 1][1] + rz1 * in1];
                    // Walkway top (+Y) and vertical curb facing trackbed (-side * r)
                    pushOrientedQuad(structCollector, w0Out, w0In, w1In, w1Out, 0, 1, 0);
                    pushOrientedQuad(structCollector, b0In, b1In, w1In, w0In, -side * rx0, 0, -side * rz0);
                }

                // Smooth inward-facing arched tunnel lining (connecting vertex-for-vertex to portal soffit!)
                const centerY = my + clearH * 0.45;
                for (let k = 0; k < r0.length - 1; k += 1) {
                    const qx = (r0[k][0] + r0[k + 1][0] + r1[k + 1][0] + r1[k][0]) * 0.25;
                    const qy = (r0[k][1] + r0[k + 1][1] + r1[k + 1][1] + r1[k][1]) * 0.25;
                    const qz = (r0[k][2] + r0[k + 1][2] + r1[k + 1][2] + r1[k][2]) * 0.25;
                    if (insideOtherBore(b, qx, qz, my)) continue;
                    pushOrientedQuad(liningCollector, r0[k], r0[k + 1], r1[k + 1], r1[k], mx - qx, centerY - qy, mz - qz);
                }

                // Interior side-wall collision segments guiding walkers & vehicles along curving tunnels
                if (outWalls) {
                    const segDx = pts[i + 1][0] - pts[i][0];
                    const segDz = pts[i + 1][1] - pts[i][1];
                    const segLen = Math.hypot(segDx, segDz);
                    if (segLen >= 0.4) {
                        const uxSeg = segDx / segLen;
                        const uzSeg = segDz / segLen;
                        const rxW = (rx0 + rx1) * 0.5;
                        const rzW = (rz0 + rz1) * 0.5;
                        const rLen = Math.hypot(rxW, rzW) || 1;
                        const nxL = rxW / rLen;
                        const nzL = rzW / rLen;
                        const wTopY = my + clearH - 0.35;
                        const wBaseY = my - 0.5;
                        // Inset collision plane 0.45 m inside the concrete lining so the walker's
                        // camera near-plane can never poke through the single-sided vault wall.
                        const inset = 0.45;
                        const l0x = f0L[0] + rx0 * inset; const l0z = f0L[2] + rz0 * inset;
                        const l1x = f1L[0] + rx1 * inset; const l1z = f1L[2] + rz1 * inset;
                        const r0x = f0R[0] - rx0 * inset; const r0z = f0R[2] - rz0 * inset;
                        const r1x = f1R[0] - rx1 * inset; const r1z = f1R[2] - rz1 * inset;
                        const lLen = Math.hypot(l1x - l0x, l1z - l0z);
                        if (lLen >= 0.4 && !insideOtherBore(b, (l0x + l1x) * 0.5, (l0z + l1z) * 0.5, my) && Math.abs(((l1x - l0x) * uxSeg + (l1z - l0z) * uzSeg) / lLen) >= 0.55) {
                            outWalls.push(l0x, l0z, l1x, l1z, wBaseY, wTopY, nxL, nzL);
                        }
                        const rWallLen = Math.hypot(r1x - r0x, r1z - r0z);
                        if (rWallLen >= 0.4 && !insideOtherBore(b, (r0x + r1x) * 0.5, (r0z + r1z) * 0.5, my) && Math.abs(((r1x - r0x) * uxSeg + (r1z - r0z) * uzSeg) / rWallLen) >= 0.55) {
                            outWalls.push(r0x, r0z, r1x, r1z, wBaseY, wTopY, -nxL, -nzL);
                        }
                    }
                }

                // Periodic structural concrete arch ribs + warm recessed tunnel luminaires every 18 m
                if (cumDist[i + 1] >= nextRibDist && dFromStart >= 5.0 && dFromEnd >= 5.0) {
                    const segDx = pts[i + 1][0] - pts[i][0];
                    const segDz = pts[i + 1][1] - pts[i][1];
                    const segLen = Math.hypot(segDx, segDz) || 1;
                    const uxS = segDx / segLen;
                    const uzS = segDz / segLen;
                    const rxS = (rx0 + rx1) * 0.5;
                    const rzS = (rz0 + rz1) * 0.5;
                    const hwS = (hw0 + hw1) * 0.5;

                    // Protruding 0.42 m wide × 0.20 m deep concrete arch rib band around the interior vault
                    const ribHalfLen = 0.21;
                    const ribInset = 0.20;
                    const outerProf = archProfileOffsets(hwS - 0.01, clearH - 0.01);
                    const innerProf = archProfileOffsets(hwS - ribInset, clearH - ribInset);
                    for (let k = 0; k < outerProf.length - 1; k += 1) {
                        const [or0, oy0] = outerProf[k];
                        const [or1, oy1] = outerProf[k + 1];
                        const [ir0, iy0] = innerProf[k];
                        const [ir1, iy1] = innerProf[k + 1];
                        const mPt = (su, sr, sy) => [mx + uxS * su + rxS * sr, my + sy, mz + uzS * su + rzS * sr];
                        const iA = mPt(-ribHalfLen, ir0, iy0);
                        const iB = mPt(-ribHalfLen, ir1, iy1);
                        const iC = mPt(+ribHalfLen, ir1, iy1);
                        const iD = mPt(+ribHalfLen, ir0, iy0);
                        const oA = mPt(-ribHalfLen, or0, oy0);
                        const oB = mPt(-ribHalfLen, or1, oy1);
                        const oC = mPt(+ribHalfLen, or1, oy1);
                        const oD = mPt(+ribHalfLen, or0, oy0);
                        const midR = (ir0 + ir1) * 0.5;
                        const midY = (iy0 + iy1) * 0.5;
                        pushOrientedQuad(structCollector, iA, iB, iC, iD, -rxS * midR, clearH * 0.45 - midY, -rzS * midR);
                        pushOrientedQuad(structCollector, oA, oB, iB, iA, -uxS, 0, -uzS);
                        pushOrientedQuad(structCollector, iD, iC, oC, oD, uxS, 0, uzS);
                    }

                    // Recessed warm tunnel wall luminaires centered on the upper haunches between ribs
                    if (lightCollector) {
                        const ly = my + clearH * 0.58;
                        const halfL = 0.85;
                        for (const side of [-1, 1]) {
                            const insetR = side * (hwS - 0.14);
                            const lx = mx + uxS * 3.0 + rxS * insetR;
                            const lz = mz + uzS * 3.0 + rzS * insetR;
                            const a = [lx - uxS * halfL, ly - 0.08, lz - uzS * halfL];
                            const bb = [lx + uxS * halfL, ly - 0.08, lz + uzS * halfL];
                            const c = [lx + uxS * halfL, ly + 0.08, lz + uzS * halfL];
                            const d = [lx - uxS * halfL, ly + 0.08, lz - uzS * halfL];
                            pushOrientedQuad(lightCollector, a, bb, c, d, -side * rxS, 0, -side * rzS);
                        }
                    }

                    nextRibDist = cumDist[i + 1] + RIB_INTERVAL_M;
                }
                recordEmittedRing();
            }

            // Emit bidirectional classic tunnel exit-distance wall markings (every 50 m along bore)
            // measured from sStart = 0 so adjacent tiles stay 100% phase-locked across tile borders.
            const tunnelSpanM = Number.isFinite(b.sStart) && Number.isFinite(b.sEnd) ? (b.sEnd - b.sStart) : 0;
            if (outMarkers && tunnelSpanM >= 50) {
                const attachMarkerToRing = (targetS, markerIdx) => {
                    if (!emittedRings.length) return;
                    let bestRing = null;
                    let bestDist = Infinity;
                    for (const r of emittedRings) {
                        if (targetS >= r.axisFromM - 1e-3 && targetS <= r.axisToM + 1e-3) {
                            bestRing = r;
                            break;
                        }
                        const d = Math.min(Math.abs(targetS - r.axisFromM), Math.abs(targetS - r.axisToM));
                        if (d < bestDist) {
                            bestDist = d;
                            bestRing = r;
                        }
                    }
                    if (bestRing) bestRing.markerIndices.push(markerIdx);
                };
                const planned = planTunnelDistanceMarkers([{ startM: 0, endM: tunnelSpanM }]);
                const sampleAtChainage = (targetS) => {
                    for (let i = 0; i < pts.length - 1; i += 1) {
                        const s0 = cumDist[i];
                        const s1 = cumDist[i + 1];
                        if (targetS < s0 - 1e-4 || targetS > s1 + 1e-4) continue;
                        const span = Math.max(1e-4, s1 - s0);
                        const t = Math.max(0, Math.min(1, (targetS - s0) / span));
                        const x = pts[i][0] + (pts[i + 1][0] - pts[i][0]) * t;
                        const z = pts[i][1] + (pts[i + 1][1] - pts[i][1]) * t;
                        const y = floorYs[i] + (floorYs[i + 1] - floorYs[i]) * t;
                        const hw = halfWidths[i] + (halfWidths[i + 1] - halfWidths[i]) * t;
                        const dx = pts[i + 1][0] - pts[i][0];
                        const dz = pts[i + 1][1] - pts[i][1];
                        const l = Math.hypot(dx, dz) || 1;
                        const ux = dx / l;
                        const uz = dz / l;
                        return { x, y, z, hw, ux, uz, rx: -uz, rz: ux };
                    }
                    return null;
                };
                for (const m of planned) {
                    const targetS = b.sStart + m.chainageM;
                    const st = sampleAtChainage(targetS);
                    if (!st) continue;
                    // Strictly own markers inside [0..spanX, 0..spanZ) so neighbor tiles never duplicate
                    if (st.x < 0 || st.x >= frame.spanX || st.z < 0 || st.z >= frame.spanZ) continue;
                    // Skip markers too close to a portal mouth headwall (chainage-based, spiral-safe)
                    const dStartM = startPortal ? m.chainageM : 9999;
                    const dEndM = endPortal ? (tunnelSpanM - m.chainageM) : 9999;
                    if (dStartM < 12.0 || dEndM < 12.0) continue;
                    // Inset 0.24 m inside the arch lining so the 3 m tall painted glyph clears the haunch curve
                    const wallR = Math.max(2.0, st.hw - 0.24);
                    const plateY = st.y + TUNNEL_MARKER_CENTRE_ABOVE_FLOOR_M;
                    if (m.rightM != null) {
                        outMarkers.push({
                            x: Math.round((st.x + st.rx * wallR) * 100) / 100,
                            y: Math.round(plateY * 100) / 100,
                            z: Math.round((st.z + st.rz * wallR) * 100) / 100,
                            dirX: Math.round(-st.ux * 1000) / 1000,
                            dirZ: Math.round(-st.uz * 1000) / 1000,
                            text: String(m.rightM),
                        });
                        attachMarkerToRing(targetS, outMarkers.length - 1);
                    }
                    if (m.leftM != null) {
                        outMarkers.push({
                            x: Math.round((st.x - st.rx * wallR) * 100) / 100,
                            y: Math.round(plateY * 100) / 100,
                            z: Math.round((st.z - st.rz * wallR) * 100) / 100,
                            dirX: Math.round(st.ux * 1000) / 1000,
                            dirZ: Math.round(st.uz * 1000) / 1000,
                            text: String(m.leftM),
                        });
                        attachMarkerToRing(targetS, outMarkers.length - 1);
                    }
                }
            }

            let emittedBoreIndex = -1;
            if (outProvenance && emittedRings.length > 0) {
                const startPortalCapIndex = startPortal ? portals.indexOf(startPortal) : -1;
                const endPortalCapIndex = endPortal ? portals.indexOf(endPortal) : -1;
                let startMouthRingIndex = -1;
                if (startPortalCapIndex >= 0) {
                    const maxStartD = (startPortal.hoodEndU || 8) + 8.0;
                    for (let rIdx = 0; rIdx < emittedRings.length; rIdx += 1) {
                        if (emittedRings[rIdx].dFromStart >= -0.05 && emittedRings[rIdx].dFromStart <= maxStartD) {
                            startMouthRingIndex = rIdx;
                            break;
                        }
                    }
                    if (startMouthRingIndex < 0 && emittedRings[0].dFromStart <= maxStartD) {
                        startMouthRingIndex = 0;
                    }
                }
                let endMouthRingIndex = -1;
                if (endPortalCapIndex >= 0) {
                    const maxEndD = (endPortal.hoodEndU || 8) + 8.0;
                    for (let rIdx = emittedRings.length - 1; rIdx >= 0; rIdx -= 1) {
                        if (emittedRings[rIdx].dFromEnd >= -0.05 && emittedRings[rIdx].dFromEnd <= maxEndD) {
                            endMouthRingIndex = rIdx;
                            break;
                        }
                    }
                    if (endMouthRingIndex < 0 && emittedRings[emittedRings.length - 1].dFromEnd <= maxEndD) {
                        endMouthRingIndex = emittedRings.length - 1;
                    }
                }
                const members = [];
                for (const tr of b.tracks) {
                    for (const piece of groupContiguousWayPieces(tr.line, tr.segMeta)) {
                        const s0 = projectPointToBoreChainage(piece.line[0][0], piece.line[0][1], pts, cumDist);
                        const s1 = projectPointToBoreChainage(
                            piece.line[piece.line.length - 1][0],
                            piece.line[piece.line.length - 1][1],
                            pts,
                            cumDist,
                        );
                        members.push({
                            osmId: piece.osmId,
                            ref: piece.ref,
                            axisFromM: Math.min(s0, s1),
                            axisToM: Math.max(s0, s1),
                            polyline: piece.line,
                        });
                    }
                }
                emittedBoreIndex = outProvenance.tunnelBores.length;
                outProvenance.tunnelBores.push({
                    category: b.category,
                    startPortalCapIndex,
                    endPortalCapIndex,
                    startMouthRingIndex,
                    endMouthRingIndex,
                    members,
                    rings: emittedRings,
                });
            }

            // Emit gleaming twin steel rails + overhead catenary wire for each rail track in the bore
            if (b.category === 'rail') {
                // Exact continuous linear projection onto the nearest bore segment (zero staircase spikes!)
                const boreFloorAt = (x, z) => {
                    let bestY = floorYs[0];
                    let bestD2 = Infinity;
                    for (let i = 0; i < pts.length - 1; i += 1) {
                        const ax = pts[i][0]; const az = pts[i][1];
                        const bx = pts[i + 1][0]; const bz = pts[i + 1][1];
                        const dx = bx - ax; const dz = bz - az;
                        const lenSq = dx * dx + dz * dz;
                        const t = lenSq > 1e-6
                            ? Math.max(0, Math.min(1, ((x - ax) * dx + (z - az) * dz) / lenSq))
                            : 0;
                        const px = ax + dx * t; const pz = az + dz * t;
                        const d2 = (x - px) ** 2 + (z - pz) ** 2;
                        if (d2 < bestD2) {
                            bestD2 = d2;
                            bestY = floorYs[i] + (floorYs[i + 1] - floorYs[i]) * t;
                        }
                    }
                    return bestY;
                };
                const resampledTracks = b.tracks.map((track) => {
                    const sm = smoothRailPolyline(track.line, {
                        maxFilletM: 14.0,
                        minTurnDeg: 2.0,
                        sampleSpacingM: 2.0,
                        segMeta: track.segMeta,
                    });
                    const res = resampleLineWithMeta(sm.pts, sm.segMeta, 4.5);
                    return {
                        track,
                        tPts: res.pts,
                        tSegMeta: res.segMeta,
                    };
                });
                const sleeperLayers = typeof assignSleeperLayersFn === 'function'
                    ? assignSleeperLayersFn(resampledTracks.map(r => r.tPts))
                    : resampledTracks.map(() => 0);
                for (let ti = 0; ti < resampledTracks.length; ti += 1) {
                    const { track, tPts, tSegMeta } = resampledTracks[ti];
                    const layer = sleeperLayers[ti] || 0;
                    const sleeperLiftM = 0.04 + layer * 0.02;
                    const railLiftM = Math.max(0.06, sleeperLiftM + 0.018);
                    const provOpts = outProvenance ? {
                        segMeta: tSegMeta,
                        mode: 'rail',
                        inTunnel: true,
                        boreIndex: emittedBoreIndex,
                        outRailWays: outProvenance.railWays,
                    } : null;
                    if (sleeperCollector && addRailSleeperStripFn) {
                        addRailSleeperStripFn(sleeperCollector, tPts, track.gaugeM || 1.435, boreFloorAt, frame, sleeperLiftM, provOpts);
                    }
                    if (railCollector && addSteelRailsFn) {
                        addSteelRailsFn(railCollector, tPts, track.gaugeM || 1.435, boreFloorAt, frame, railLiftM, 0.045, null, provOpts);
                    }
                    if (catenaryCollector && tPts.length >= 2) {
                        const wireH = clearH - 0.62;
                        const wireR = 0.032;
                        const catSpansByPiece = provOpts ? new Map() : null;
                        for (let k = 0; k < tPts.length - 1; k += 1) {
                            const a = tPts[k]; const c = tPts[k + 1];
                            if (!insideBounds((a[0] + c[0]) * 0.5, (a[1] + c[1]) * 0.5, frame, 6.0)) continue;
                            const beforeCat = catenaryCollector.indices.length;
                            const dx = c[0] - a[0]; const dz = c[1] - a[1];
                            const l = Math.hypot(dx, dz) || 1;
                            const rwx = (-dz / l) * wireR; const rwz = (dx / l) * wireR;
                            const ya = boreFloorAt(a[0], a[1]) + wireH;
                            const yc = boreFloorAt(c[0], c[1]) + wireH;
                            pushOrientedQuad(
                                catenaryCollector,
                                [a[0] - rwx, ya, a[1] - rwz],
                                [a[0] + rwx, ya, a[1] + rwz],
                                [c[0] + rwx, yc, c[1] + rwz],
                                [c[0] - rwx, yc, c[1] - rwz],
                                0, -1, 0,
                            );
                            const afterCat = catenaryCollector.indices.length;
                            if (catSpansByPiece && afterCat > beforeCat) {
                                const m = tSegMeta?.[k] || {};
                                const pk = `${m.osmId ?? ''}\0${m.ref ?? ''}`;
                                let rec = catSpansByPiece.get(pk);
                                if (!rec) {
                                    rec = { osmId: m.osmId || '', ref: m.ref || '', pts: [a], spans: [] };
                                    catSpansByPiece.set(pk, rec);
                                }
                                rec.pts.push(c);
                                const last = rec.spans[rec.spans.length - 1];
                                if (last && last.firstIndex + last.indexCount === beforeCat) {
                                    last.indexCount += (afterCat - beforeCat);
                                } else {
                                    rec.spans.push({
                                        kind: 'catenaryWire',
                                        firstIndex: beforeCat,
                                        indexCount: afterCat - beforeCat,
                                        pieceIndices: 6,
                                    });
                                }
                            }
                        }
                        if (catSpansByPiece) {
                            for (const rec of catSpansByPiece.values()) {
                                if (!rec.spans.length) continue;
                                outProvenance.railWays.push({
                                    osmId: rec.osmId,
                                    ref: rec.ref,
                                    mode: 'rail',
                                    inTunnel: true,
                                    onBridge: false,
                                    boreIndex: emittedBoreIndex,
                                    polyline: rec.pts,
                                    spans: rec.spans,
                                });
                            }
                        }
                    }
                }
            }
        }

        return portals.length;
    }

    return {
        portals,
        mouthOutlines,
        onThreshold,
        thresholdPortalIndex,
        findExcludingPortalIndex,
        createGroundExcluder,
        isInPortalCutout2D,
        ceilingAt,
        getClearanceCorridors,
        isInsideTunnelClearance,
        emit,
    };
}
