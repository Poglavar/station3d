// Heights of everything that lies on the ground of a baked tile. Pure JS, no DOM.
//
// Corridors come from the regional solver: at-grade ways with a height at every
// vertex. This module turns them into continuous height fields:
//   - railAt / roadAt: the trackbed and carriageway, level across their width;
//   - gradeGround: the natural surface cut or filled so that it meets every
//     formation exactly at its edge and leaves it at a natural slope.
// All unpaved and pedestrian ground uses gradeGround, so terrain, grass, pavements
// and paths cannot disagree where they touch.

const CELL_M = 12.0;
const REACH_M = 18.0;
// Corridors whose edges are this much further away than the nearest one no longer count.
const BLEND_M = 2.0;
const RAIL_BLEND_M = 1.6;
// Level strip beside a formation before the slope starts.
const VERGE_M = { rail: 0.9, tram: 0.6, road: 2.2, ped: 0.4 };
const CUT_SLOPE = 1.0;
const FILL_SLOPE = 0.62;

export const PORTAL_CLEAR_H_M = Object.freeze({ rail: 5.6, road: 4.9 });

function smoothstep(a, b, v) {
    const t = Math.max(0, Math.min(1, (v - a) / (b - a)));
    return t * t * (3 - 2 * t);
}

// Height range the ground may take at distance d from a formation. It opens fast
// beyond 9 m so the limit has faded out completely before REACH_M.
function slopeBand(d, k) {
    const far = Math.max(0, d - 9);
    return k * d + far * far * 0.5;
}

// Nearest points of a set of corridors, found through a plan grid.
function createCorridorIndex(corridors, frame, endMarginM = 0.3) {
    const cells = new Map();
    const segs = [];
    corridors.forEach((c, ci) => {
        const n = c.pts.length;
        for (let i = 0; i + 1 < n; i += 1) {
            const [ax, az] = c.pts[i];
            const [bx, bz] = c.pts[i + 1];
            const dx = bx - ax;
            const dz = bz - az;
            const len = Math.hypot(dx, dz);
            if (len < 1e-3) continue;
            const seg = {
                ci, c, ax, az, dx, dz, len, len2: len * len, ay: c.ys[i], dy: c.ys[i + 1] - c.ys[i],
                // The way ends here at a deck or a bore: its ground stops at that line.
                cutStart: i === 0 && Boolean(c.startsAt),
                cutEnd: i + 2 === n && Boolean(c.endsAt),
            };
            const r = c.halfW + REACH_M;
            const c0 = Math.floor((Math.min(ax, bx) - r) / CELL_M);
            const c1 = Math.floor((Math.max(ax, bx) + r) / CELL_M);
            const r0 = Math.floor((Math.min(az, bz) - r) / CELL_M);
            const r1 = Math.floor((Math.max(az, bz) + r) / CELL_M);
            segs.push(seg);
            for (let row = r0; row <= r1; row += 1) {
                for (let col = c0; col <= c1; col += 1) {
                    if (col < -4 || row < -4 || col * CELL_M > frame.spanX + 48 || row * CELL_M > frame.spanZ + 48) continue;
                    const k = col * 4096 + row;
                    const list = cells.get(k);
                    if (list) list.push(seg);
                    else cells.set(k, [seg]);
                }
            }
        }
    });

    // Nearest point of every corridor in reach: signed distance to its edge, height, slope.
    const hitE = new Float64Array(corridors.length);
    const hitY = new Float64Array(corridors.length);
    const hitSeg = new Array(corridors.length);
    const hitList = [];
    const hitMark = new Int32Array(corridors.length);
    let stamp = 0;
    function gather(x, z, accept, everything = false) {
        hitList.length = 0;
        stamp += 1;
        const list = cells.get(Math.floor(x / CELL_M) * 4096 + Math.floor(z / CELL_M));
        if (!list) return Infinity;
        let nearest = Infinity;
        for (let k = 0; k < list.length; k += 1) {
            const s = list[k];
            if (accept && !accept(s.c)) continue;
            const raw = ((x - s.ax) * s.dx + (z - s.az) * s.dz) / s.len2;
            if ((s.cutStart && raw * s.len < -endMarginM) || (s.cutEnd && (raw - 1) * s.len > endMarginM)) continue;
            const t = raw < 0 ? 0 : (raw > 1 ? 1 : raw);
            const ex = x - s.ax - s.dx * t;
            const ez = z - s.az - s.dz * t;
            const d2 = ex * ex + ez * ez;
            // Too far to matter beside what was already found.
            const far = s.c.halfW + (everything ? REACH_M : Math.min(REACH_M, nearest + BLEND_M));
            if (d2 > far * far) continue;
            const e = Math.sqrt(d2) - s.c.halfW;
            const known = hitMark[s.ci] === stamp;
            if (known && e >= hitE[s.ci]) continue;
            if (!known) { hitList.push(s.ci); hitMark[s.ci] = stamp; }
            hitE[s.ci] = e;
            hitY[s.ci] = s.ay + s.dy * t;
            hitSeg[s.ci] = s;
            if (e < nearest) nearest = e;
        }
        return nearest;
    }

    return { segs, gather, hitList, hitE, hitY, hitSeg };
}

export function createFormationField({ corridors = [], bores = [], frame }) {
    const { segs, gather, hitList, hitE, hitY, hitSeg } = createCorridorIndex(corridors, frame, 0.3);
    // Keep bore earth-cover strictly inside the portal mouth (never leaking out onto approach tracks).
    const boreIndex = bores.length ? createCorridorIndex(bores, frame, -0.25) : null;

    // Share of a corridor in the height at the gathered point. Ways at one level merge
    // softly; one at another level only counts in the gap between them, so a street
    // never tilts towards a neighbour that runs well above or below it.
    function shareOf(ci, nearest, nearestY, blendM) {
        const d = 1 - (hitE[ci] - nearest) / blendM;
        if (d <= 0) return 0;
        const apart = smoothstep(0.4, 1.2, Math.abs(hitY[ci] - nearestY));
        if (apart === 0) return d * d;
        const gap = nearest <= 0 ? (hitE[ci] <= nearest ? 1 : 0) : nearest / hitE[ci];
        return d * d * (1 - apart + apart * gap * gap);
    }

    function nearestHeight(nearest) {
        for (const ci of hitList) if (hitE[ci] === nearest) return hitY[ci];
        return 0;
    }

    function blend(nearest, blendM) {
        const nearestY = nearestHeight(nearest);
        let sw = 0;
        let sy = 0;
        let nx = 0;
        let nz = 0;
        for (const ci of hitList) {
            const w = shareOf(ci, nearest, nearestY, blendM);
            if (w <= 0) continue;
            const s = hitSeg[ci];
            const g = s.dy / s.len2;
            sw += w;
            sy += w * hitY[ci];
            nx -= w * s.dx * g;
            nz -= w * s.dz * g;
        }
        const l = Math.hypot(nx / sw, 1, nz / sw);
        return { y: sy / sw, normal: [nx / sw / l, 1 / l, nz / sw / l], edgeDist: nearest };
    }

    const sampler = (accept, blendM) => (x, z) => {
        const nearest = gather(x, z, accept);
        return nearest === Infinity ? null : blend(nearest, blendM);
    };
    const railAt = sampler(c => c.category === 'rail', RAIL_BLEND_M);
    const roadAt = sampler(c => c.category === 'road', BLEND_M);

    // Natural height -> graded height at the same point.
    function gradeGround(x, z, natural) {
        const nearest = gather(x, z, null);
        let verge = 0;
        let vergeW = 0;
        const nearestY = nearestHeight(nearest);
        for (const ci of hitList) {
            const w = shareOf(ci, nearest, nearestY, BLEND_M);
            verge += w * VERGE_M[corridors[ci].category];
            vergeW += w;
        }
        let y = natural;
        if (nearest !== Infinity) {
            const f = blend(nearest, BLEND_M).y;
            const d = Math.max(0, nearest - verge / vergeW);
            const lo = f - slopeBand(d, FILL_SLOPE);
            const hi = f + slopeBand(d, CUT_SLOPE);
            y = natural < lo ? lo : (natural > hi ? hi : natural);
        }
        return y;
    }

    const portalEnds = [];
    const bridgeEnds = [];
    for (const c of corridors) {
        const n = c.pts.length;
        for (const [at, i, j] of [[c.startsAt, 0, 1], [c.endsAt, n - 1, n - 2]]) {
            if (!at) continue;
            const l = Math.hypot(c.pts[i][0] - c.pts[j][0], c.pts[i][1] - c.pts[j][1]) || 1;
            (at === 'tunnel' ? portalEnds : bridgeEnds).push({
                key: c.key, category: c.category, halfW: c.halfW, x: c.pts[i][0], z: c.pts[i][1], y: c.ys[i],
                ux: (c.pts[i][0] - c.pts[j][0]) / l, uz: (c.pts[i][1] - c.pts[j][1]) / l,
            });
        }
    }

    // The hill behind a portal covers the crown and starts strictly behind the mouth threshold
    // so approach ground in front of the headwall is never lifted into a vertical fin.
    function shapePortalHill(x, z, natural) {
        let y = natural;
        for (const p of portalEnds) {
            if (p.category === 'ped') continue;
            const u = (x - p.x) * p.ux + (z - p.z) * p.uz;
            if (u <= 0.25 || u > 26) continue;
            const side = Math.max(0, Math.abs((x - p.x) * p.uz - (z - p.z) * p.ux) - p.halfW - 4.5);
            if (side > 10) continue;
            const crown = p.y + PORTAL_CLEAR_H_M[p.category === 'road' ? 'road' : 'rail'];
            const hi = crown + 2.2 + u + side * 1.2;
            const lo = crown + 0.75 - side * 1.6 - Math.max(0, u - 18) * 1.5;
            y = Math.max(lo, Math.min(hi, y));
        }
        return y;
    }

    // Where the survey dips below the crown of a bore the ground is lifted over it.
    function coverBores(x, z, natural) {
        if (!boreIndex || boreIndex.gather(x, z, null) === Infinity) return natural;
        let y = natural;
        for (const ci of boreIndex.hitList) {
            const crown = boreIndex.hitY[ci] + PORTAL_CLEAR_H_M[bores[ci].category === 'road' ? 'road' : 'rail'];
            y = Math.max(y, crown + 0.6 - Math.max(0, boreIndex.hitE[ci] - 1.6) * 0.7);
        }
        return y;
    }

    return {
        corridors,
        portalEnds,
        bridgeEnds,
        railAt,
        roadAt,
        gradeGround(x, z, natural) {
            const covered = coverBores(x, z, natural);
            return gradeGround(x, z, portalEnds.length ? shapePortalHill(x, z, covered) : covered);
        },
        // Distance to the nearest way whose surface lies between y - 1 and y + height.
        edgeDistAt(x, z, y, height) {
            gather(x, z, null, true);
            let best = Infinity;
            for (const ci of hitList) {
                if (hitY[ci] > y - 1 && hitY[ci] < y + height) best = Math.min(best, hitE[ci]);
            }
            return best;
        },
        // Height of the lowest way lying over a point and above y.
        lowestAbove(x, z, y) {
            gather(x, z, null, true);
            let best = Infinity;
            for (const ci of hitList) if (hitE[ci] < 0.3 && hitY[ci] > y) best = Math.min(best, hitY[ci]);
            return best;
        },
        // Parts of the ground beside formations where it breaks into a bank: strips as
        // wide as the formation and its verge, for ground meshes to be split along.
        bankStrips(naturalAt) {
            const strips = [];
            for (const s of segs) {
                const { c } = s;
                const w = c.halfW + VERGE_M[c.category];
                const nx = -s.dz / s.len;
                const nz = s.dx / s.len;
                const y = s.ay + s.dy * 0.5;
                const mx = s.ax + s.dx * 0.5;
                const mz = s.az + s.dz * 0.5;
                if (mx < -8 || mz < -8 || mx > frame.spanX + 8 || mz > frame.spanZ + 8) continue;
                const steep = [-1, 1].some(d => Math.abs(naturalAt(mx + nx * d * (w + 2.5), mz + nz * d * (w + 2.5)) - y) > 0.9);
                if (steep) strips.push({ line: [[s.ax, s.az], [s.ax + s.dx, s.az + s.dz]], halfW: w });
            }
            return strips;
        },
        // Kerb drop of the carriageway: flush where it crosses a railway.
        kerbDropAt(x, z, dropM) {
            const nearest = gather(x, z, c => c.category === 'rail');
            return nearest === Infinity ? dropM : dropM * smoothstep(-0.2, 2.6, nearest);
        },
    };
}
