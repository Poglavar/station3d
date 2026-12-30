// Pure physics & breakup choreography for small, non-car-stopping street
// objects (lamp posts, street trees, traffic lights, road signs, trash bins,
// benches, and transit shelters). Zero DOM or Three.js dependencies.

import { finiteOrNull } from './math.js';

export const GRAVITY_MPS2 = 9.81;

export const BREAKABLE_SPECS = Object.freeze({
    lamp: Object.freeze({
        hitRadiusM: 0.45,
        minSpeedMps: 2.0,
        speedRetention: 0.90,
        soundMaterial: 'lamp',
    }),
    tree: Object.freeze({
        hitRadiusM: 0.55,
        minSpeedMps: 3.0,
        speedRetention: 0.82,
        soundMaterial: 'tree',
    }),
    'traffic-light': Object.freeze({
        hitRadiusM: 0.45,
        minSpeedMps: 2.2,
        speedRetention: 0.89,
        soundMaterial: 'traffic-light',
    }),
    'road-sign': Object.freeze({
        hitRadiusM: 0.38,
        minSpeedMps: 1.3,
        speedRetention: 0.96,
        soundMaterial: 'sign',
    }),
    'trash-bin': Object.freeze({
        hitRadiusM: 0.48,
        minSpeedMps: 1.1,
        speedRetention: 0.97,
        soundMaterial: 'bin',
    }),
    bench: Object.freeze({
        hitRadiusM: 0.82,
        minSpeedMps: 1.8,
        speedRetention: 0.92,
        soundMaterial: 'bench',
    }),
    shelter: Object.freeze({
        hitRadiusM: 1.55,
        minSpeedMps: 3.5,
        speedRetention: 0.80,
        soundMaterial: 'shelter',
    }),
});

function clamp(v, lo, hi) {
    return v < lo ? lo : (v > hi ? hi : v);
}

// Check oriented vehicle footprint against candidate unbroken street props.
// Ignores objects on different vertical decks (|vehY - propY| > 3.2 m) or when
// moving slower than the object's break threshold.
export function checkVehicleBreakableHits(vehicle, candidates) {
    if (!vehicle || !Array.isArray(candidates) || candidates.length === 0) {
        return { hits: [], speedRetention: 1.0 };
    }
    const vx = finiteOrNull(vehicle.x);
    const vz = finiteOrNull(vehicle.z);
    if (vx == null || vz == null) return { hits: [], speedRetention: 1.0 };
    const vy = finiteOrNull(vehicle.y);
    const rawSpeed = finiteOrNull(vehicle.speedMps) ?? 0;
    const speedMps = Math.abs(rawSpeed);
    if (speedMps < 1.0) return { hits: [], speedRetention: 1.0 };

    const rawFwdX = finiteOrNull(vehicle.fwdX) ?? 0;
    const rawFwdZ = finiteOrNull(vehicle.fwdZ) ?? 1;
    const fLen = Math.hypot(rawFwdX, rawFwdZ) || 1;
    const sign = rawSpeed < 0 ? -1 : 1;
    const impDirX = (rawFwdX / fLen) * sign;
    const impDirZ = (rawFwdZ / fLen) * sign;
    const fwdX = rawFwdX / fLen;
    const fwdZ = rawFwdZ / fLen;
    const rightX = -fwdZ;
    const rightZ = fwdX;
    const halfW = Math.max(0.65, finiteOrNull(vehicle.halfWidthM) ?? 0.95);
    const halfL = Math.max(1.2, finiteOrNull(vehicle.halfLengthM) ?? 2.35);
    const broadR = Math.hypot(halfW, halfL) + 2.2;
    const broadRSq = broadR * broadR;

    const hits = [];
    let combinedRetention = 1.0;

    for (let i = 0; i < candidates.length; i += 1) {
        const prop = candidates[i];
        if (!prop || prop.broken) continue;
        const spec = BREAKABLE_SPECS[prop.kind];
        if (!spec || speedMps < spec.minSpeedMps) continue;

        const dx = prop.x - vx;
        const dz = prop.z - vz;
        if (dx * dx + dz * dz > broadRSq) continue;

        if (vy != null && finiteOrNull(prop.y) != null && Math.abs(vy - prop.y) > 3.2) {
            continue;
        }

        // Oriented vehicle box vs prop circle in local vehicle frame.
        const localFwd = dx * fwdX + dz * fwdZ;
        const localRight = dx * rightX + dz * rightZ;
        const nearestFwd = clamp(localFwd, -halfL, halfL);
        const nearestRight = clamp(localRight, -halfW, halfW);
        const df = localFwd - nearestFwd;
        const dr = localRight - nearestRight;
        const r = Math.max(0.25, finiteOrNull(prop.hitRadiusM) ?? spec.hitRadiusM);
        if (df * df + dr * dr <= r * r) {
            hits.push({
                prop,
                spec,
                impDirX,
                impDirZ,
                impactSpeedMps: speedMps,
                lateralOffset: localRight,
            });
            combinedRetention *= spec.speedRetention;
        }
    }

    return {
        hits,
        speedRetention: hits.length > 0 ? clamp(combinedRetention, 0.58, 0.98) : 1.0,
    };
}

// Spawn physically distinct 3D rigid debris pieces for each street-object kind.
// Every piece carries shape ('box' | 'cyl' | 'foliage'), dimensions (sx, sy, sz),
// initial world pose, ballistic + angular velocity, material bounce properties,
// and an optional `staticStump` flag for grounded snapped stubs.
export function createDebrisPiecesForBreak(prop, impact, rng = Math.random) {
    if (!prop || !impact) return [];
    const rand = () => (typeof rng === 'function' ? rng() : Math.random());
    const jitter = (amp) => (rand() * 2 - 1) * amp;

    const dirX = impact.impDirX || 0;
    const dirZ = impact.impDirZ || 1;
    const sideX = -dirZ;
    const sideZ = dirX;
    const spd = clamp(impact.impactSpeedMps || 8, 2, 34);
    const yaw = finiteOrNull(prop.yaw) ?? 0;
    const baseX = prop.x;
    const baseY = prop.y;
    const baseZ = prop.z;
    const pieces = [];

    // Helper to build a piece launched forward along the impact direction with scatter.
    const pushPiece = ({
        shape = 'box',
        sx = 0.3,
        sy = 0.3,
        sz = 0.3,
        color = 0x888888,
        ox = 0,
        oy = 0.5,
        oz = 0,
        fwdScale = 0.7,
        sideVel = 0,
        upVel = 2.0,
        rx = 0,
        ry = yaw,
        rz = 0,
        vrx = 0,
        vry = 0,
        vrz = 0,
        restitution = 0.28,
        friction = 0.65,
        restHalfY = null,
        staticStump = false,
        bounceSound = null,
    }) => {
        const computedRestY = restHalfY != null
            ? restHalfY
            : Math.max(0.03, Math.min(sx, sy, sz) * 0.5);
        pieces.push({
            shape,
            sx,
            sy,
            sz,
            color,
            x: baseX + ox,
            y: baseY + oy,
            z: baseZ + oz,
            vx: staticStump ? 0 : (dirX * spd * fwdScale + sideX * sideVel),
            vy: staticStump ? 0 : upVel,
            vz: staticStump ? 0 : (dirZ * spd * fwdScale + sideZ * sideVel),
            rx,
            ry,
            rz,
            vrx: staticStump ? 0 : vrx,
            vry: staticStump ? 0 : vry,
            vrz: staticStump ? 0 : vrz,
            restitution,
            friction,
            restHalfY: computedRestY,
            resting: staticStump,
            staticStump,
            bounceCount: 0,
            bounceSound,
            ageS: 0,
        });
    };

    // Pitch axis perpendicular to impact direction so poles/trees fall away from bumper.
    const fallPitchRate = (mag) => ({
        vrx: dirZ * mag,
        vrz: -dirX * mag,
    });

    if (prop.kind === 'lamp') {
        // Bent snapped stub rooted in pavement
        pushPiece({
            shape: 'cyl', sx: 0.22, sy: 0.42, sz: 0.22, color: 0x3b424a,
            oy: 0.18, rx: dirZ * 0.28, rz: -dirX * 0.28, staticStump: true,
        });
        // Main 5.8 m lamp post pitching forward and clanging onto asphalt
        const pr = fallPitchRate(2.2 + spd * 0.12);
        pushPiece({
            shape: 'cyl', sx: 0.17, sy: 5.8, sz: 0.17, color: 0x4b535c,
            oy: 3.1, fwdScale: 0.45, sideVel: jitter(1.1), upVel: 1.6 + spd * 0.08,
            vrx: pr.vrx, vry: jitter(1.2), vrz: pr.vrz,
            restitution: 0.26, friction: 0.58, restHalfY: 0.09, bounceSound: 'metal-clang',
        });
        // Detached luminaire head skittering ahead
        pushPiece({
            shape: 'box', sx: 0.46, sy: 0.14, sz: 0.24, color: 0xcbd5e1,
            ox: dirX * 0.6, oy: 5.9, oz: dirZ * 0.6,
            fwdScale: 0.85, sideVel: jitter(2.4), upVel: 2.2 + spd * 0.12,
            vrx: jitter(7), vry: jitter(7), vrz: jitter(7),
            restitution: 0.32, friction: 0.55, bounceSound: 'glass-tinkle',
        });
        // 6 glass bulb shards scattering
        for (let k = 0; k < 6; k += 1) {
            pushPiece({
                shape: 'box', sx: 0.10 + rand() * 0.08, sy: 0.03, sz: 0.09 + rand() * 0.08,
                color: k % 2 === 0 ? 0xfff3c4 : 0xe2e8f0,
                ox: dirX * 0.5 + jitter(0.4), oy: 5.2 + jitter(0.4), oz: dirZ * 0.5 + jitter(0.4),
                fwdScale: 0.65 + rand() * 0.45, sideVel: jitter(3.4), upVel: 1.5 + rand() * 2.5,
                vrx: jitter(12), vry: jitter(12), vrz: jitter(12),
                restitution: 0.22, friction: 0.72,
            });
        }
        return pieces;
    }

    if (prop.kind === 'tree') {
        const treeH = clamp(finiteOrNull(prop.height) ?? 7.5, 4.0, 12.0);
        const crownR = clamp(finiteOrNull(prop.radius) ?? 2.6, 1.4, 4.2);
        const crownColor = prop.color ?? 0x3f6b32;
        // Splintered wood stump staying in ground
        pushPiece({
            shape: 'cyl', sx: 0.34, sy: 0.58, sz: 0.34, color: 0x5c432c,
            oy: 0.26, rx: dirZ * 0.14, rz: -dirX * 0.14, staticStump: true,
        });
        // Heavy snapped trunk toppling forward
        const pr = fallPitchRate(1.6 + spd * 0.07);
        pushPiece({
            shape: 'cyl', sx: 0.28, sy: treeH * 0.52, sz: 0.28, color: 0x6a4c32,
            oy: treeH * 0.30, fwdScale: 0.32, sideVel: jitter(0.8), upVel: 1.1 + spd * 0.06,
            vrx: pr.vrx, vry: jitter(0.6), vrz: pr.vrz,
            restitution: 0.14, friction: 0.78, restHalfY: 0.15, bounceSound: 'wood-thud',
        });
        // Toppled main leafy crown mass rolling alongside trunk
        pushPiece({
            shape: 'foliage', sx: crownR * 1.15, sy: crownR * 0.85, sz: crownR * 1.15,
            color: crownColor,
            ox: dirX * 1.1, oy: treeH * 0.62, oz: dirZ * 1.1,
            fwdScale: 0.42, sideVel: jitter(1.4), upVel: 1.4 + spd * 0.07,
            vrx: pr.vrx * 0.8, vry: jitter(2.0), vrz: pr.vrz * 0.8,
            restitution: 0.12, friction: 0.82, restHalfY: crownR * 0.42,
        });
        // 6 scattered branch/leaf clumps + 4 wooden splinters
        for (let k = 0; k < 6; k += 1) {
            const s = 0.45 + rand() * 0.55;
            pushPiece({
                shape: 'foliage', sx: s, sy: s * 0.65, sz: s,
                color: k % 2 === 0 ? crownColor : 0x527d3c,
                ox: jitter(1.2), oy: treeH * 0.5 + jitter(1.0), oz: jitter(1.2),
                fwdScale: 0.5 + rand() * 0.45, sideVel: jitter(3.6), upVel: 2.0 + rand() * 2.8,
                vrx: jitter(6), vry: jitter(6), vrz: jitter(6),
                restitution: 0.15, friction: 0.82, restHalfY: s * 0.3,
            });
        }
        for (let k = 0; k < 4; k += 1) {
            pushPiece({
                shape: 'box', sx: 0.09, sy: 0.07, sz: 0.55 + rand() * 0.45,
                color: 0x7c5b3b,
                ox: jitter(0.3), oy: 0.8 + rand() * 1.2, oz: jitter(0.3),
                fwdScale: 0.65 + rand() * 0.4, sideVel: jitter(3.2), upVel: 2.2 + rand() * 2.4,
                vrx: jitter(10), vry: jitter(10), vrz: jitter(10),
                restitution: 0.24, friction: 0.72,
            });
        }
        return pieces;
    }

    if (prop.kind === 'traffic-light') {
        pushPiece({
            shape: 'cyl', sx: 0.18, sy: 0.36, sz: 0.18, color: 0x454c54,
            oy: 0.16, rx: dirZ * 0.25, rz: -dirX * 0.25, staticStump: true,
        });
        const pr = fallPitchRate(2.4 + spd * 0.12);
        pushPiece({
            shape: 'cyl', sx: 0.15, sy: 4.1, sz: 0.15, color: 0x454c54,
            oy: 2.2, fwdScale: 0.5, sideVel: jitter(1.0), upVel: 1.5 + spd * 0.08,
            vrx: pr.vrx, vry: jitter(1.4), vrz: pr.vrz,
            restitution: 0.25, friction: 0.60, restHalfY: 0.08, bounceSound: 'metal-clang',
        });
        // Detached signal head box
        pushPiece({
            shape: 'box', sx: 0.30, sy: 0.90, sz: 0.32, color: 0x1e2226,
            ox: dirX * 0.2, oy: 3.6, oz: dirZ * 0.2,
            fwdScale: 0.8, sideVel: jitter(2.2), upVel: 2.4 + spd * 0.12,
            vrx: jitter(8), vry: jitter(8), vrz: jitter(8),
            restitution: 0.28, friction: 0.62, bounceSound: 'metal-clang',
        });
        // Red, amber, green plastic lens fragments
        const lensColors = [0xff3b2f, 0xffc820, 0x22e060, 0xff3b2f, 0x22e060];
        for (let k = 0; k < lensColors.length; k += 1) {
            pushPiece({
                shape: 'box', sx: 0.13, sy: 0.04, sz: 0.13, color: lensColors[k],
                ox: jitter(0.25), oy: 3.5 + jitter(0.35), oz: jitter(0.25),
                fwdScale: 0.7 + rand() * 0.5, sideVel: jitter(3.5), upVel: 1.8 + rand() * 2.5,
                vrx: jitter(12), vry: jitter(12), vrz: jitter(12),
                restitution: 0.3, friction: 0.65,
            });
        }
        return pieces;
    }

    if (prop.kind === 'road-sign') {
        const pr = fallPitchRate(3.0 + spd * 0.16);
        // Steel sign pole tumbling end-over-end
        pushPiece({
            shape: 'cyl', sx: 0.08, sy: 2.35, sz: 0.08, color: 0x8c96a0,
            oy: 1.25, fwdScale: 0.78, sideVel: jitter(1.6), upVel: 2.2 + spd * 0.14,
            vrx: pr.vrx, vry: jitter(3.0), vrz: pr.vrz,
            restitution: 0.35, friction: 0.52, restHalfY: 0.045, bounceSound: 'sign-ping',
        });
        // Detached European sign plate spinning away like a disc
        pushPiece({
            shape: 'cyl', sx: 0.68, sy: 0.04, sz: 0.68, color: prop.color ?? 0xdc2626,
            ox: dirX * 0.2, oy: 2.25, oz: dirZ * 0.2,
            fwdScale: 1.05, sideVel: jitter(3.2), upVel: 3.0 + spd * 0.16,
            rx: Math.PI * 0.5, vrx: jitter(6), vry: 9 + jitter(4), vrz: jitter(6),
            restitution: 0.36, friction: 0.48, restHalfY: 0.025, bounceSound: 'sign-ping',
        });
        return pieces;
    }

    if (prop.kind === 'trash-bin') {
        // Lightweight street bin launching and rolling forward
        pushPiece({
            shape: 'cyl', sx: 0.46, sy: 0.82, sz: 0.46, color: 0x2a3139,
            oy: 0.48, fwdScale: 0.95, sideVel: jitter(2.5), upVel: 2.8 + spd * 0.18,
            vrx: jitter(9), vry: jitter(7), vrz: jitter(9),
            restitution: 0.38, friction: 0.50, restHalfY: 0.23, bounceSound: 'bin-clatter',
        });
        // Detached metal top lid
        pushPiece({
            shape: 'cyl', sx: 0.48, sy: 0.10, sz: 0.48, color: 0x7b8591,
            oy: 0.92, fwdScale: 1.1, sideVel: jitter(3.5), upVel: 3.6 + spd * 0.18,
            vrx: jitter(11), vry: jitter(9), vrz: jitter(11),
            restitution: 0.34, friction: 0.55, restHalfY: 0.05,
        });
        // 6 spilled colorful trash pieces (cups, paper, cans)
        const trashColors = [0xf8fafc, 0x38bdf8, 0xfbbf24, 0xef4444, 0xe5e7eb, 0x22c55e];
        for (let k = 0; k < trashColors.length; k += 1) {
            pushPiece({
                shape: 'box', sx: 0.12 + rand() * 0.10, sy: 0.08 + rand() * 0.07, sz: 0.12 + rand() * 0.10,
                color: trashColors[k],
                ox: jitter(0.25), oy: 0.65 + rand() * 0.3, oz: jitter(0.25),
                fwdScale: 0.65 + rand() * 0.6, sideVel: jitter(4.2), upVel: 2.2 + rand() * 3.0,
                vrx: jitter(12), vry: jitter(12), vrz: jitter(12),
                restitution: 0.25, friction: 0.72,
            });
        }
        return pieces;
    }

    if (prop.kind === 'bench') {
        // 4 splintering oak seat/backrest planks
        for (let k = 0; k < 4; k += 1) {
            pushPiece({
                shape: 'box', sx: 0.16, sy: 0.055, sz: 1.25 + rand() * 0.5,
                color: k % 2 === 0 ? 0x9b6b3e : 0x855830,
                ox: jitter(0.3), oy: 0.45 + k * 0.09, oz: jitter(0.5),
                fwdScale: 0.65 + rand() * 0.45, sideVel: jitter(3.4), upVel: 2.2 + spd * 0.14 + rand() * 1.4,
                vrx: jitter(9), vry: jitter(8), vrz: jitter(9),
                restitution: 0.26, friction: 0.65, bounceSound: k === 0 ? 'wood-thud' : null,
            });
        }
        // 2 cast-iron side leg frames tumbling separately
        for (const sideSign of [-1, 1]) {
            pushPiece({
                shape: 'box', sx: 0.44, sy: 0.50, sz: 0.09, color: 0x2d3238,
                ox: sideX * sideSign * 0.72, oy: 0.30, oz: sideZ * sideSign * 0.72,
                fwdScale: 0.55 + rand() * 0.3, sideVel: sideSign * (1.2 + rand() * 1.5), upVel: 1.6 + spd * 0.10,
                vrx: jitter(7), vry: jitter(7), vrz: jitter(7),
                restitution: 0.22, friction: 0.68, bounceSound: sideSign === 1 ? 'metal-clang' : null,
            });
        }
        return pieces;
    }

    if (prop.kind === 'shelter') {
        const pr = fallPitchRate(1.8 + spd * 0.08);
        // Buckling steel roof canopy collapsing forward
        pushPiece({
            shape: 'box', sx: 1.85, sy: 0.14, sz: 4.4, color: 0x2f363e,
            oy: 2.55, fwdScale: 0.42, sideVel: jitter(1.2), upVel: 1.2 + spd * 0.06,
            vrx: pr.vrx * 0.7, vry: jitter(1.2), vrz: pr.vrz * 0.7,
            restitution: 0.18, friction: 0.74, restHalfY: 0.09, bounceSound: 'metal-clang',
        });
        // 3 sheared steel columns
        for (let k = -1; k <= 1; k += 1) {
            pushPiece({
                shape: 'box', sx: 0.11, sy: 2.35, sz: 0.11, color: 0x2b3138,
                ox: sideX * k * 1.8, oy: 1.2, oz: sideZ * k * 1.8,
                fwdScale: 0.55 + rand() * 0.3, sideVel: k * 1.4 + jitter(1.0), upVel: 1.8 + spd * 0.1,
                vrx: jitter(6), vry: jitter(6), vrz: jitter(6),
                restitution: 0.24, friction: 0.65,
            });
        }
        // 12 tempered glass shards exploding outward
        for (let k = 0; k < 12; k += 1) {
            pushPiece({
                shape: 'box', sx: 0.22 + rand() * 0.26, sy: 0.03, sz: 0.18 + rand() * 0.26,
                color: k % 3 === 0 ? 0xdbeafe : 0x93c5fd,
                ox: jitter(1.6), oy: 0.9 + rand() * 1.3, oz: jitter(1.6),
                fwdScale: 0.65 + rand() * 0.65, sideVel: jitter(5.0), upVel: 1.8 + rand() * 3.4,
                vrx: jitter(14), vry: jitter(14), vrz: jitter(14),
                restitution: 0.22, friction: 0.72, bounceSound: k === 0 ? 'glass-tinkle' : null,
            });
        }
        return pieces;
    }

    return pieces;
}

// Integrate dynamic debris pieces under gravity, bounce off groundYAt(x, z),
// and settle permanently on the ground once energy dissipates.
export function stepBreakableDebris(pieces, dt, groundYAt, onBounce = null) {
    if (!Array.isArray(pieces) || pieces.length === 0) return false;
    const stepDt = clamp(finiteOrNull(dt) ?? 0.016, 0.001, 0.05);
    let anyMoved = false;

    for (let i = 0; i < pieces.length; i += 1) {
        const p = pieces[i];
        if (!p || p.resting) continue;
        p.ageS += stepDt;
        p.vy -= GRAVITY_MPS2 * stepDt;
        p.x += p.vx * stepDt;
        p.y += p.vy * stepDt;
        p.z += p.vz * stepDt;
        p.rx += p.vrx * stepDt;
        p.ry += p.vry * stepDt;
        p.rz += p.vrz * stepDt;
        anyMoved = true;

        const rawGroundY = typeof groundYAt === 'function' ? finiteOrNull(groundYAt(p.x, p.z, p.y)) : null;
        const floorY = (rawGroundY ?? (p.y - 10)) + p.restHalfY;
        if (p.y <= floorY) {
            const impactDownSpeed = -p.vy;
            p.y = floorY;
            if (impactDownSpeed > 1.2 && p.bounceCount < 3) {
                p.vy = impactDownSpeed * p.restitution;
                p.vx *= p.friction;
                p.vz *= p.friction;
                p.vrx *= 0.55;
                p.vry *= 0.60;
                p.vrz *= 0.55;
                p.bounceCount += 1;
                if (p.bounceSound && p.bounceCount === 1 && typeof onBounce === 'function') {
                    onBounce(p, impactDownSpeed);
                }
            } else {
                p.vy = 0;
                const drag = Math.max(0, 1 - 7.5 * stepDt);
                p.vx *= drag;
                p.vz *= drag;
                p.vrx *= drag;
                p.vry *= drag;
                p.vrz *= drag;
                // Settle long poles/cylinders flat along ground plane as they come to rest
                if (p.shape === 'cyl' && p.sy > p.sx * 2.5) {
                    const targetFlat = Math.PI * 0.5;
                    const curTilt = Math.hypot(p.rx, p.rz);
                    if (curTilt > 0.05 && curTilt < targetFlat) {
                        const scaleTilt = Math.min(targetFlat, curTilt + 4.5 * stepDt) / curTilt;
                        p.rx *= scaleTilt;
                        p.rz *= scaleTilt;
                    }
                }
                const linSpeed = Math.hypot(p.vx, p.vz);
                const angSpeed = Math.hypot(p.vrx, p.vry, p.vrz);
                if ((linSpeed < 0.12 && angSpeed < 0.25) || p.ageS > 6.5) {
                    p.vx = p.vy = p.vz = 0;
                    p.vrx = p.vry = p.vrz = 0;
                    p.resting = true;
                }
            }
        }
    }

    return anyMoved;
}
