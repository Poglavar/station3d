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
import { smoothRailPolyline } from './baked-traffic-network.js';

const ARCH_SEGMENTS = 10;
const RAIL_CLEAR_H_M = 5.6;
const ROAD_CLEAR_H_M = 4.9;
const WALKWAY_WIDTH_M = 0.85;
const WALKWAY_HEIGHT_M = 0.46;
const PORTAL_FLOOR_SKIRT_M = 2.8;
const RIB_INTERVAL_M = 18.0;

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

function resampleLine(line, maxStepM = 6.0) {
    if (!line || line.length < 2) return line ? line.slice() : [];
    const out = [[line[0][0], line[0][1]]];
    for (let i = 1; i < line.length; i += 1) {
        const a = line[i - 1];
        const b = line[i];
        const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
        if (len < 0.05) continue;
        const steps = Math.max(1, Math.ceil(len / maxStepM));
        for (let s = 1; s <= steps; s += 1) {
            const t = s / steps;
            out.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
        }
    }
    return out;
}

// Compute the canonical arched cross-section offsets (rOff, yOff) for half-width `hw` and clear height `clearH`.
// Returns ARCH_SEGMENTS + 3 points from left floor -> left springline -> arch crown -> right springline -> right floor.
function archProfileOffsets(hw, clearH) {
    const springH = clearH * 0.54;
    const archRise = clearH - springH;
    const pts = [];
    pts.push([-hw, 0]);
    for (let a = 0; a <= ARCH_SEGMENTS; a += 1) {
        const ang = (a / ARCH_SEGMENTS) * Math.PI;
        pts.push([-Math.cos(ang) * hw, springH + Math.sin(ang) * archRise]);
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

function emitBox(col, cx, baseY, cz, ux, uz, rx, rz, halfU, halfR, heightM) {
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
    const { x, z, ux, uz, rx, rz, floorY, hillY, clearHalfW, clearH, parapetTopY, hoodEndU } = portal;
    const pierW = 3.8;
    const uFront = -1.2;
    const uBack = 1.6;
    const baseY = floorY - 4.0;
    const totalHalfW = clearHalfW + pierW;
    const archPts = archProfileOffsets(clearHalfW, clearH);
    const pt = (u, r, y) => [x + ux * u + rx * r, y, z + uz * u + rz * r];

    // 1. Heavy left & right concrete piers (stop 0.02 m below cornice coping so zero coplanar z-fighting)
    for (const side of [-1, 1]) {
        const centerR = side * (clearHalfW + pierW * 0.5);
        emitBox(
            col,
            x + ux * ((uFront + uBack) * 0.5) + rx * centerR,
            baseY,
            z + uz * ((uFront + uBack) * 0.5) + rz * centerR,
            ux, uz, rx, rz,
            (uBack - uFront) * 0.5,
            pierW * 0.5,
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
        const midR = (r0 + r1) * 0.5;
        const midY = (y0 + y1) * 0.5;
        const inR = -midR;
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
        x + ux * ((uFront + uBack) * 0.5 - 0.12),
        parapetTopY - 0.02,
        z + uz * ((uFront + uBack) * 0.5 - 0.12),
        ux, uz, rx, rz,
        (uBack - uFront) * 0.5 + 0.34,
        totalHalfW + 0.36,
        0.44,
    );

    // 4. Cut-and-cover concrete overburden hood sealing beneath the rising hillside behind the headwall.
    //    Starts cleanly at uBack + 0.04 and stays slightly below hillY so surface roads & sidewalks
    //    above the portal rest snug on top with zero z-fighting and zero gaps.
    const hoodStartU = uBack + 0.04;
    const hoodLen = Math.max(4.5, hoodEndU - hoodStartU + 2.4);
    const hoodCenterU = hoodStartU + hoodLen * 0.5;
    const hoodRoofY = floorY + clearH + 0.18;
    const maxHoodTop = Number.isFinite(hillY) ? (hillY - 0.04) : (parapetTopY - 0.18);
    const hoodTopY = Math.max(hoodRoofY + 0.48, Math.min(parapetTopY - 0.14, maxHoodTop));
    const hoodHalfW = totalHalfW + 5.2;
    // Solid concrete roof deck over the cut-and-cover transition
    emitBox(
        col,
        x + ux * hoodCenterU,
        hoodRoofY,
        z + uz * hoodCenterU,
        ux, uz, rx, rz,
        hoodLen * 0.5,
        hoodHalfW,
        Math.max(0.42, hoodTopY - hoodRoofY),
    );
    // Left & right earth-retaining cheeks stop strictly at hoodRoofY - 0.02 (never coplanar with roof deck!)
    for (const side of [-1, 1]) {
        const cheekHalfW = (hoodHalfW - clearHalfW) * 0.5;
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
        const probeX = x - ux * 10.0 + rx * (side * (clearHalfW + 1.8));
        const probeZ = z - uz * 10.0 + rz * (side * (clearHalfW + 1.8));
        const sideGroundY = typeof sampleLocal === 'function' ? sampleLocal(probeX, probeZ) : (floorY + 1.6);
        const isDeepCuttingSide = Number.isFinite(sideGroundY) && sideGroundY > floorY + 2.8;
        const wingLen = isDeepCuttingSide ? 8.5 : 14.5;
        const flareRad = isDeepCuttingSide ? 0.03 : 0.12;
        const cosA = Math.cos(flareRad);
        const sinA = Math.sin(flareRad) * side;
        const wux = -ux * cosA + rx * sinA;
        const wuz = -uz * cosA + rz * sinA;
        const rStart = clearHalfW + (isDeepCuttingSide ? 0.28 : pierW * 0.34);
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
        list.push({ ...tun, line: tun.line.slice() });
    }
    const stitched = [];
    for (const [category, list] of byCat.entries()) {
        list.sort((a, b) => polylineLength(b.line) - polylineLength(a.line));
        const used = new Uint8Array(list.length);
        for (let i = 0; i < list.length; i += 1) {
            if (used[i]) continue;
            used[i] = 1;
            let chain = list[i].line.slice();
            let maxHalfW = list[i].halfW;
            let gaugeM = list[i].gaugeM || 0;
            let grew = true;
            while (grew) {
                grew = false;
                for (let j = 0; j < list.length; j += 1) {
                    if (used[j]) continue;
                    const c = list[j].line;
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
                    } else if (Math.hypot(tail[0] - c1[0], tail[1] - c1[1]) <= 0.55 && cEndDir && forwardOk(tailDir, [-cEndDir[0], -cEndDir[1]])) {
                        chain = chain.concat(c.slice(0, -1).reverse());
                    } else if (Math.hypot(head[0] - c1[0], head[1] - c1[1]) <= 0.55 && forwardOk(cEndDir, headDir)) {
                        chain = c.slice(0, -1).concat(chain);
                    } else if (Math.hypot(head[0] - c0[0], head[1] - c0[1]) <= 0.55 && cStartDir && forwardOk([-cStartDir[0], -cStartDir[1]], headDir)) {
                        chain = c.slice(1).reverse().concat(chain);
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
            }
            stitched.push({ category, line: chain, halfW: maxHalfW, gaugeM, lenM: polylineLength(chain) });
        }
    }
    stitched.sort((a, b) => b.lenM - a.lenM);
    return stitched;
}

// Plans tunnel portals, approach grading corridors, and complete bore geometry before terrain
// meshing runs, so terrain conditioning, ground carving, and building skirt clipping all agree.
export function planEngineeredTunnels({
    tunnelEntries,
    surfaceEndpoints,
    sampleRawElevation,
    frame,
    localCustomModels = [],
    externalPortalElevations = [],
    querySolvedTunnelY = null,
}) {
    const stitched = stitchTunnelSegments(tunnelEntries);
    if (!stitched.length) {
        return {
            portals: [],
            bores: [],
            approachGradingCorridors: [],
            excludePortalMouth: null,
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
            let matchedSurface = false;
            for (const sp of surfaceEndpoints || []) {
                if (sp.category !== tun.category) continue;
                if (Math.hypot(sp.x - px, sp.z - pz) <= 9.0) {
                    matchedSurface = true;
                    break;
                }
            }
            if (!matchedSurface) continue;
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

    // Deterministic canonical portal elevation: returns the minimum elevation across
    // all external portal samples sharing a portal mouth (within 15 m), so whether a
    // tile queries track 1, track 2, or a merged double-track portal midpoint, every
    // tile sharing the tunnel computes the exact same yStart/yEnd to 0.00 m.
    const resolveCanonicalPortalY = (x, z, radiusM = 15.0) => {
        let best = Infinity;
        for (const ep of externalPortalElevations || []) {
            if (!Number.isFinite(ep.y)) continue;
            if (Math.hypot(ep.x - x, ep.z - z) <= radiusM && ep.y < best) {
                best = ep.y;
            }
        }
        return best < Infinity ? best : null;
    };

    const portals = [];
    for (const p of mergedRaw) {
        let coveredByCustomModel = false;
        for (const cm of localCustomModels) {
            if (Math.hypot(cm.x - p.x, cm.z - p.z) <= Math.max(10, Math.min(22, cm.radiusM * 0.7))) {
                coveredByCustomModel = true;
                break;
            }
        }
        if (coveredByCustomModel) continue;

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

        // Prefer unified regional solver elevation first, then shared canonical portal elevation,
        // so adjacent tiles sharing a multi-tile tunnel match floorY to 0.00 m across seams.
        const solvedPortalY = typeof querySolvedTunnelY === 'function'
            ? querySolvedTunnelY(px, pz, p.category)
            : null;
        const extPortalY = Number.isFinite(solvedPortalY)
            ? solvedPortalY
            : resolveCanonicalPortalY(px, pz, 15.0);
        // Sample open-air cutting approach cleanly OUTSIDE the rising hillside slope,
        // applying a realistic civil grade cap (2.5% rail, 8% road) so coarse DTMs bridging
        // narrow hillside cuttings never inflate portal elevation above the approach track.
        const maxApproachGrade = p.category === 'rail' ? 0.025 : 0.08;
        const appSamples = [6.0, 12.0, 20.0, 32.0, 48.0]
            .map((d) => {
                const h = sampleRawElevation(px - ux * d, pz - uz * d);
                if (!Number.isFinite(h)) return NaN;
                return d <= 16.0 ? h : (h + maxApproachGrade * d);
            })
            .filter(Number.isFinite);
        const floorY = Number.isFinite(extPortalY)
            ? extPortalY
            : (appSamples.length ? Math.min(...appSamples) : sampleRawElevation(px, pz));

        const hillY = Math.max(
            sampleRawElevation(px + ux * 2.5, pz + uz * 2.5),
            sampleRawElevation(px + ux * 6.5, pz + uz * 6.5),
            sampleRawElevation(px + ux * 11.0, pz + uz * 11.0),
            sampleRawElevation(px + ux * 16.0, pz + uz * 16.0),
        );
        // Find where the hillside achieves full cover over the tunnel roof so the cut-and-cover hood seals cleanly
        let hoodEndU = 5.5;
        for (let u = 3.0; u <= 18.0; u += 1.5) {
            const cY = Math.min(
                sampleRawElevation(px + ux * u, pz + uz * u),
                sampleRawElevation(px + ux * u - rx * (clearHalfW * 0.7), pz + uz * u - rz * (clearHalfW * 0.7)),
                sampleRawElevation(px + ux * u + rx * (clearHalfW * 0.7), pz + uz * u + rz * (clearHalfW * 0.7)),
            );
            hoodEndU = u;
            if (cY >= floorY + clearH + 0.65) break;
        }
        const parapetTopY = Math.max(floorY + clearH + 1.35, Math.min(floorY + clearH + 3.4, hillY + 0.65));

        portals.push({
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
            hoodEndU: Math.max(4.5, Math.min(18.0, hoodEndU + 1.5)),
            parapetTopY,
            category: p.category,
        });
    }

    // 2. Build open-air approach grading corridors so terrain conditioning flattens the cutting
    //    smoothly at `portal.floorY` up to the headwall (u = 0.0) without disturbing streets behind uBack.
    const approachGradingCorridors = portals.map(p => ({
        line: [
            [p.x - p.ux * 24.0, p.z - p.uz * 24.0],
            [p.x, p.z],
        ],
        halfW: p.clearHalfW + 0.85,
        shoulderM: 1.45,
        fixedY: p.floorY,
        isRail: p.category === 'rail',
    }));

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
        let group = null;
        if (startPortal || endPortal) {
            group = boreGroups.find(g => (
                g.category === tun.category
                && ((startPortal && (g.startPortal === startPortal || g.endPortal === startPortal))
                    || (endPortal && (g.startPortal === endPortal || g.endPortal === endPortal)))
            ));
        }
        if (!group) {
            const p0 = tun.line[0];
            const mid = tun.line[Math.floor(tun.line.length / 2)];
            const p1 = tun.line[tun.line.length - 1];
            group = boreGroups.find(g => (
                g.category === tun.category
                && (pointToPolylineDistM(mid[0], mid[1], g.primary.line) <= 14.0
                    || pointToPolylineDistM(p0[0], p0[1], g.primary.line) <= 14.0
                    || pointToPolylineDistM(p1[0], p1[1], g.primary.line) <= 14.0)
            ));
        }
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
                    minR = minR * (1 - portalW) + (pLat - startPortal.clearHalfW) * portalW;
                    maxR = maxR * (1 - portalW) + (pLat + startPortal.clearHalfW) * portalW;
                } else if (nearEnd) {
                    const dInto = Math.max(0, (totalLen - cumDist[i]) - (PORTAL_FLOOR_SKIRT_M + 1.6));
                    portalW = Math.max(0, 1 - dInto / 24.0);
                    portalW = portalW * portalW * (3 - 2 * portalW);
                    const pLat = (endPortal.x - pts[i][0]) * rx + (endPortal.z - pts[i][1]) * rz;
                    minR = minR * (1 - portalW) + (pLat - endPortal.clearHalfW) * portalW;
                    maxR = maxR * (1 - portalW) + (pLat + endPortal.clearHalfW) * portalW;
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

            // Compute a straight, deterministic civil longitudinal grade from portal to portal
            // using the exact portal coordinates so adjacent tiles crossing a multi-tile tunnel
            // produce identical floor elevations (0.00 m seam step across tile boundaries!).
            const lookupExternalY = (pt) => resolveCanonicalPortalY(pt[0], pt[1], 15.0)
                ?? resolveCanonicalPortalY(pt[0], pt[1], 45.0);
            const yStart = startPortal ? startPortal.floorY : lookupExternalY(pts[0]);
            const yEnd = endPortal ? endPortal.floorY : lookupExternalY(pts[pts.length - 1]);
            // Measure portal-to-portal chainage strictly between the true portal mouths
            // (index 1 when startPortal prepended its 8 m skirt; index pts.length - 2 at endPortal)
            // so tiles with vs. without a portal inside their bbox share the exact same fraction!
            const sStart = startPortal ? cumDist[Math.min(1, pts.length - 1)] : 0;
            const sEnd = endPortal ? cumDist[Math.max(0, pts.length - 2)] : updatedTotalLen;
            const innerSpan = Math.max(1e-3, sEnd - sStart);

            const floorYs = new Float64Array(pts.length);
            for (let i = 0; i < pts.length; i += 1) {
                const [px, pz] = pts[i];
                const hw = halfWidths[i];
                const s = cumDist[i];
                const frac = Math.max(0, Math.min(1, (s - sStart) / innerSpan));
                const inPortalZone = (startPortal && s <= sStart + 26.0)
                    || (endPortal && (sEnd - s) <= 26.0);
                const solvedY = typeof querySolvedTunnelY === 'function'
                    ? querySolvedTunnelY(px, pz, grp.category)
                    : null;

                if (Number.isFinite(solvedY)) {
                    // Continuous regional DP tunnel solve (exact across multi-tile spiral bores!),
                    // clamped safely below surface terrain deep inside the mountain so shallow DEM dips
                    // mid-hillside can never poke a tunnel crown through a park or street above.
                    if (startPortal && s <= sStart + 0.05) {
                        floorYs[i] = startPortal.floorY;
                    } else if (endPortal && s >= sEnd - 0.05) {
                        floorYs[i] = endPortal.floorY;
                    } else {
                        const dS = startPortal ? (s - sStart) : 999;
                        const dE = endPortal ? (sEnd - s) : 999;
                        const minPortalD = Math.min(dS, dE);
                        if (minPortalD > 18.0) {
                            const safeCeilFloorY = sampleLocal(px, pz) - clearH - 0.55;
                            const blend = Math.min(1.0, (minPortalD - 18.0) / 18.0);
                            const clamped = Math.min(solvedY, safeCeilFloorY);
                            floorYs[i] = solvedY * (1 - blend) + clamped * blend;
                        } else {
                            floorYs[i] = solvedY;
                        }
                    }
                } else if (Number.isFinite(yStart) && Number.isFinite(yEnd)) {
                    // Canonical straight portal-to-portal rail/road grade: identical across
                    // every tile the tunnel traverses (never warped by tile-border DTM clamping!).
                    floorYs[i] = yStart + (yEnd - yStart) * frac;
                } else {
                    const crownCoverY = sampleLocal(px, pz) - clearH - 0.15;
                    const haunchH = clearH * 0.82 + 0.15;
                    const sideCoverY = Math.min(
                        sampleLocal(px - hw * 0.65, pz) - haunchH,
                        sampleLocal(px + hw * 0.65, pz) - haunchH,
                        sampleLocal(px, pz - hw * 0.65) - haunchH,
                        sampleLocal(px, pz + hw * 0.65) - haunchH,
                    );
                    const maxSafeFloorY = Math.min(crownCoverY, sideCoverY);
                    if (Number.isFinite(yStart)) {
                        floorYs[i] = inPortalZone ? yStart : Math.min(yStart, maxSafeFloorY);
                    } else if (Number.isFinite(yEnd)) {
                        floorYs[i] = inPortalZone ? yEnd : Math.min(yEnd, maxSafeFloorY);
                    } else {
                        floorYs[i] = maxSafeFloorY;
                    }
                }
            }
            // Enforce strict civil longitudinal grade limit (2.5% rail, 8% road) when endpoints
            // were not both anchored to known portals.
            const maxTunnelGrade = grp.category === 'rail' ? 0.025 : 0.08;
            if (!(Number.isFinite(yStart) && Number.isFinite(yEnd))) {
                for (let iter = 0; iter < 12; iter += 1) {
                    let changed = false;
                    for (let i = 1; i < pts.length; i += 1) {
                        const ds = Math.max(0.1, cumDist[i] - cumDist[i - 1]);
                        const maxDy = ds * maxTunnelGrade;
                        const diff = floorYs[i] - floorYs[i - 1];
                        if (Math.abs(diff) > maxDy) {
                            const excess = (Math.abs(diff) - maxDy) * Math.sign(diff);
                            const pin0 = (startPortal && cumDist[i - 1] <= sStart + 2.5)
                                || (endPortal && (sEnd - cumDist[i - 1]) <= 2.5);
                            const pin1 = (startPortal && cumDist[i] <= sStart + 2.5)
                                || (endPortal && (sEnd - cumDist[i]) <= 2.5);
                            if (pin0 && !pin1) floorYs[i] -= excess;
                            else if (!pin0 && pin1) floorYs[i - 1] += excess;
                            else if (!pin0 && !pin1) { floorYs[i - 1] += excess * 0.5; floorYs[i] -= excess * 0.5; }
                            changed = true;
                        }
                    }
                    if (!changed) break;
                }
                for (let pass = 0; pass < 3; pass += 1) {
                    const copy = Float64Array.from(floorYs);
                    for (let i = 1; i < pts.length - 1; i += 1) {
                        if (startPortal && cumDist[i] <= sStart + 2.5) continue;
                        if (endPortal && (sEnd - cumDist[i]) <= 2.5) continue;
                        floorYs[i] = copy[i - 1] * 0.25 + copy[i] * 0.5 + copy[i + 1] * 0.25;
                    }
                }
            }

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
    // and strictly between the concrete piers (`|r| < clearHalfW - 0.15`) and strictly
    // below the tunnel crown (`cy < floorY + clearH + 0.15`), NEVER carving open-air ground
    // outside the portal mouth (u < 0) so ballast, grass, and sidewalks seat 100% snugly!
    const excludePortalMouth = portals.length
        ? (cx, cy, cz) => {
            for (const p of portals) {
                const dx = cx - p.x;
                const dz = cz - p.z;
                const u = dx * p.ux + dz * p.uz;
                if (u < 0.0 || u > p.hoodEndU + 1.2) continue;
                const r = Math.abs(dx * p.rx + dz * p.rz);
                if (r > p.clearHalfW - 0.15) continue;
                if (cy < p.floorY + p.clearH + 0.15) return true;
            }
            return false;
        }
        : null;

    function createGroundExcluder(sampleLocal) {
        const bores = finalizeBores(sampleLocal);
        if (!portals.length && !bores.length) return null;
        return (cx, cy, cz) => {
            if (excludePortalMouth && excludePortalMouth(cx, cy, cz)) return true;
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
                    const t = Math.max(0, Math.min(1, ((cx - ax) * dx + (cz - az) * dz) / lenSq));
                    const px = ax + dx * t; const pz = az + dz * t;
                    const hw = b.halfWidths[i] + (b.halfWidths[i + 1] - b.halfWidths[i]) * t;
                    if ((cx - px) ** 2 + (cz - pz) ** 2 > Math.max(0.5, hw - 0.15) ** 2) continue;
                    const fy = b.floorYs[i] + (b.floorYs[i + 1] - b.floorYs[i]) * t;
                    if (cy > fy + 0.25 && cy < fy + b.clearH - 0.10) return true;
                }
            }
            return false;
        };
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
    }) {
        const bores = finalizeBores(sampleLocal);

        // 1. Monumental arched concrete portal headwalls, cut-and-cover hoods, & sloped wing walls
        //    (owned strictly by the single tile [0..spanX, 0..spanZ) containing the portal mouth)
        for (const p of portals) {
            if (p.x >= 0 && p.x < frame.spanX && p.z >= 0 && p.z < frame.spanZ) {
                emitArchedPortalHeadwall(structCollector, p, sampleLocal);
            }
        }

        // 2. Full-length lined vaulted bores with safety walkways, arch ribs, lights, rails & catenary
        for (const b of bores) {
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

                // Walkable/drivable tunnel floor slab (+Y upward normal)
                pushOrientedQuad(floorCollector, f0L, f1L, f1R, f0R, 0, 1, 0);

                // Strictly start the interior arch vault & ribs at the portal headwall using
                // arc-length chainage (100% invariant on 270° spiral and loop tunnels!).
                if (dFromStart < -0.05 || dFromEnd < -0.05) continue;

                // Continuous raised concrete safety walkways (banquettes) along both tunnel walls
                const ww = Math.min(WALKWAY_WIDTH_M, Math.min(hw0, hw1) * 0.25);
                for (const side of [-1, 1]) {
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
                        if (lLen >= 0.4 && Math.abs(((l1x - l0x) * uxSeg + (l1z - l0z) * uzSeg) / lLen) >= 0.55) {
                            outWalls.push(l0x, l0z, l1x, l1z, wBaseY, wTopY, nxL, nzL);
                        }
                        const rWallLen = Math.hypot(r1x - r0x, r1z - r0z);
                        if (rWallLen >= 0.4 && Math.abs(((r1x - r0x) * uxSeg + (r1z - r0z) * uzSeg) / rWallLen) >= 0.55) {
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
            }

            // Emit bidirectional classic tunnel exit-distance wall markings (every 50 m along bore)
            // measured from sStart = 0 so adjacent tiles stay 100% phase-locked across tile borders.
            const tunnelSpanM = Number.isFinite(b.sStart) && Number.isFinite(b.sEnd) ? (b.sEnd - b.sStart) : 0;
            if (outMarkers && tunnelSpanM >= 50) {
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
                    const st = sampleAtChainage(b.sStart + m.chainageM);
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
                    }
                }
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
                const resampledTracks = b.tracks.map(track => ({
                    track,
                    tPts: resampleLine(
                        smoothRailPolyline(track.line, { maxFilletM: 14.0, minTurnDeg: 2.0, sampleSpacingM: 2.0 }).pts,
                        4.5,
                    ),
                }));
                const sleeperLayers = typeof assignSleeperLayersFn === 'function'
                    ? assignSleeperLayersFn(resampledTracks.map(r => r.tPts))
                    : resampledTracks.map(() => 0);
                for (let ti = 0; ti < resampledTracks.length; ti += 1) {
                    const { track, tPts } = resampledTracks[ti];
                    const layer = sleeperLayers[ti] || 0;
                    const sleeperLiftM = 0.04 + layer * 0.02;
                    const railLiftM = Math.max(0.06, sleeperLiftM + 0.018);
                    if (sleeperCollector && addRailSleeperStripFn) {
                        addRailSleeperStripFn(sleeperCollector, tPts, track.gaugeM || 1.435, boreFloorAt, frame, sleeperLiftM);
                    }
                    if (railCollector && addSteelRailsFn) {
                        addSteelRailsFn(railCollector, tPts, track.gaugeM || 1.435, boreFloorAt, frame, railLiftM, 0.045);
                    }
                    if (catenaryCollector && tPts.length >= 2) {
                        const wireH = clearH - 0.62;
                        const wireR = 0.032;
                        for (let k = 0; k < tPts.length - 1; k += 1) {
                            const a = tPts[k]; const c = tPts[k + 1];
                            if (!insideBounds((a[0] + c[0]) * 0.5, (a[1] + c[1]) * 0.5, frame, 6.0)) continue;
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
                        }
                    }
                }
            }
        }

        return portals.length;
    }

    return {
        portals,
        approachGradingCorridors,
        excludePortalMouth,
        createGroundExcluder,
        isInPortalCutout2D,
        ceilingAt,
        getClearanceCorridors,
        isInsideTunnelClearance,
        emit,
    };
}
