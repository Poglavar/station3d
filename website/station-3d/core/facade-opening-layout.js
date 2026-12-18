// The procedural facade's storey and window grid, shared by the painter
// (world/buildings.js) and by the empty interior of an entered building
// (core/building-shell.js), so the holes in a shell's walls sit exactly where
// the outside paints its windows. Pure: no THREE, no canvas.

// Tuned for Zagreb's old-town stock: high ceilings → tall storeys → fewer
// floors, and wide window bays → fewer windows per facade.
export const FACADE_FLOOR_M = 4.2;        // upper-storey height (high ceilings)
export const FACADE_GROUND_M = 5.0;       // taller ground-floor band
export const FACADE_FLOORS_CAP = 40;
export const FACADE_BAY_M = 4.6;          // horizontal window-to-window pitch (wide)
// Real-world opening sizes. The facade texture is now generated per wall face at
// its own bay/floor count and mapped 1:1 (UV 0..1), so a window is drawn at a
// fixed metric size instead of a fraction of a stretched bay — no more squished
// or oversized windows, and whole bays/floors mean nothing gets sliced.
export const WINDOW_W_M = 1.35;           // window width
export const WINDOW_H_M = 2.0;            // window height (tall — high-ceiling old-town stock)
// The mask envelope must cover the largest window ANY style can paint, or a
// building drawing small windows would be told a big one overhangs the roof.
export const WINDOW_MAX_W_SCALE = 1.15;
export const WINDOW_MAX_H_SCALE = 1.12;
export const FACADE_PX_PER_M_V = 18;
export const FACADE_PX_PER_BAY = 52;
export const FACADE_SHOPFRONT_BAY_CHANCE = 0.55;

export function createSeededRandom(seed) {
    let state = seed >>> 0;
    return function seededRandom() {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        return state / 0x100000000;
    };
}

export function floorsForHeight(h) {
    if (!(h > 0)) return 1;
    const f = Math.round((h - FACADE_GROUND_M) / FACADE_FLOOR_M) + 1;
    return Math.max(1, Math.min(FACADE_FLOORS_CAP, f));
}

export function facadeTotalM(floors) {
    return FACADE_GROUND_M + Math.max(0, floors - 1) * FACADE_FLOOR_M;
}

// Stable per-facade variation: one entrance, with the other ground-floor bays
// independently split between commercial fronts and ordinary windows. Keeping
// this seeded prevents storefronts from changing whenever a tile is rebuilt.
//
// Only a STREET-FACING facade earns them (world/street-facing.js decides). A
// courtyard wall gets ordinary windows on its ground floor: it has no shop and
// no front door onto a street that isn't there.
export function getGroundFloorBayTypes(variantIdx, bays, storefronts = true) {
    const count = Math.max(1, Math.floor(bays));
    if (!storefronts) return Array.from({ length: count }, () => 'window');
    const rand = createSeededRandom(((variantIdx + 1) * 1597334677) ^ (count * 3812015801));
    const entranceBay = Math.floor(rand() * count);
    return Array.from({ length: count }, (_, bay) => {
        if (bay === entranceBay) return 'entrance';
        return rand() < FACADE_SHOPFRONT_BAY_CHANCE ? 'shopfront' : 'window';
    });
}

export function facadeDimensions(floors, bays) {
    return {
        widthPx: Math.max(1, bays * FACADE_PX_PER_BAY),
        heightPx: Math.max(1, Math.round(facadeTotalM(floors) * FACADE_PX_PER_M_V)),
    };
}

// Returns the complete painted envelope of every desired opening in texture
// coordinates. The mask and the painter consume the same ordering: upper
// storeys bottom-to-top, then the ground-floor bays left-to-right.
export function getFacadeOpeningLayout(floors, bays) {
    const bayPx = FACADE_PX_PER_BAY;
    const { widthPx, heightPx } = facadeDimensions(floors, bays);
    const groundPx = Math.round(FACADE_GROUND_M * FACADE_PX_PER_M_V);
    const upperPx = FACADE_FLOOR_M * FACADE_PX_PER_M_V;
    const winW = (WINDOW_W_M / FACADE_BAY_M) * bayPx;
    const winH = Math.min(WINDOW_H_M * FACADE_PX_PER_M_V, upperPx * 0.82);
    // Envelope of the biggest window on offer, plus room for a sill or an
    // arched head. Painting stays inside it whichever style is drawn.
    const envW = winW * WINDOW_MAX_W_SCALE;
    const envH = Math.min(winH * WINDOW_MAX_H_SCALE, upperPx * 0.82);
    const openings = [];

    for (let floor = 1; floor < floors; floor++) {
        const bandBottom = heightPx - groundPx - (floor - 1) * upperPx;
        const bandTop = bandBottom - upperPx;
        const top = bandTop + (upperPx - envH) / 2;
        for (let bay = 0; bay < bays; bay++) {
            const cx = bay * bayPx + bayPx / 2;
            openings.push({
                minX: cx - envW / 2 - 5,
                maxX: cx + envW / 2 + 5,
                minY: top - 6,
                maxY: top + envH + 5,
            });
        }
    }

    // The shopfront is wider than the entrance that may replace it, so this
    // envelope safely covers either deterministic ground-floor treatment.
    const groundTop = heightPx - groundPx;
    const openTop = groundTop + groundPx * 0.15;
    const openH = groundPx * 0.72;
    const sillH = Math.max(2, Math.round(groundPx * 0.05));
    const doorTop = groundTop + groundPx * 0.11;
    const doorH = groundPx * 0.82;
    for (let bay = 0; bay < bays; bay++) {
        const margin = bayPx * 0.14;
        const gx = bay * bayPx + margin, gw = bayPx - margin * 2;
        openings.push({
            minX: gx - 3,
            maxX: gx + gw + 3,
            minY: Math.min(openTop - 3, doorTop - 3),
            maxY: Math.max(openTop + openH + sillH, doorTop + doorH + 3),
        });
    }
    return { widthPx, heightPx, groundPx, upperPx, winW, winH, openings };
}

// The storey lines a wall's paint implies, in metres above the building base:
// the painted grid (a 5 m ground band, 4.2 m above it) stretched over the wall
// to its head height, exactly as the overlay's UVs stretch the texture.
export function facadeStoreyLevelsM(floors, headM) {
    const count = Math.max(1, Math.floor(floors));
    if (!(headM > 0)) return [];
    const scale = headM / facadeTotalM(count);
    const levels = [0];
    for (let floor = 1; floor <= count; floor++) {
        levels.push(Math.min(headM, (FACADE_GROUND_M + (floor - 1) * FACADE_FLOOR_M) * scale));
    }
    return levels;
}

// Every opening a wall paints, as metric rectangles in the wall's own frame:
// u along the wall (the surface's minU..maxU), y in metres above the building
// base. `kind` is 'window', 'shopfront' or 'entrance'. Uses the same mask
// (`openingMask`, one '0'/'1' per opening in getFacadeOpeningLayout order)
// and the same seeded bay types as the painter. A glazed tower paints a
// curtain wall instead of a grid: each storey band is one glazed strip.
export function facadeOpeningsInMetres({
    floors,
    bays,
    headM,
    minU,
    maxU,
    openingMask = null,
    storefronts = true,
    styleIdx = 0,
    glassTower = false,
} = {}) {
    const widthM = maxU - minU;
    if (!(widthM > 0) || !(headM > 0) || !(floors >= 1) || !(bays >= 1)) return [];
    const layout = getFacadeOpeningLayout(floors, bays);
    const toU = (px) => minU + (px / layout.widthPx) * widthM;
    const toY = (px) => ((layout.heightPx - px) / layout.heightPx) * headM;
    const rect = (kind, minX, maxX, topPx, bottomPx) => ({
        kind,
        u0: toU(minX),
        u1: toU(maxX),
        y0: toY(bottomPx),
        y1: toY(topPx),
    });
    const out = [];
    if (glassTower) {
        const levels = facadeStoreyLevelsM(floors, headM);
        const inset = Math.min(0.3, widthM * 0.1);
        for (let i = 0; i + 1 < levels.length; i++) {
            const band = levels[i + 1] - levels[i];
            out.push({ kind: 'window', u0: minU + inset, u1: maxU - inset,
                y0: levels[i] + band * 0.12, y1: levels[i + 1] - band * 0.1 });
        }
        return out;
    }
    const bayPx = FACADE_PX_PER_BAY;
    const shown = (index) => openingMask == null || openingMask[index] !== '0';
    const window = (cx, bandTop, bandH) => {
        const wh = Math.min(layout.winH, bandH * 0.82);
        const top = bandTop + (bandH - wh) / 2;
        return rect('window', cx - layout.winW / 2, cx + layout.winW / 2, top, top + wh);
    };
    let index = 0;
    for (let floor = 1; floor < floors; floor++) {
        const bandBottom = layout.heightPx - layout.groundPx - (floor - 1) * layout.upperPx;
        const bandTop = bandBottom - layout.upperPx;
        for (let bay = 0; bay < bays; bay++, index++) {
            if (shown(index)) out.push(window(bay * bayPx + bayPx / 2, bandTop, layout.upperPx));
        }
    }
    const groundTop = layout.heightPx - layout.groundPx;
    const types = getGroundFloorBayTypes(styleIdx, bays, storefronts);
    for (let bay = 0; bay < bays; bay++, index++) {
        if (!shown(index)) continue;
        const cx = bay * bayPx + bayPx / 2;
        if (types[bay] === 'window') {
            out.push(window(cx, groundTop, layout.groundPx));
        } else if (types[bay] === 'shopfront') {
            const margin = bayPx * 0.14;
            const top = groundTop + layout.groundPx * 0.15;
            out.push(rect('shopfront', bay * bayPx + margin, (bay + 1) * bayPx - margin, top, top + layout.groundPx * 0.72));
        } else {
            const dw = bayPx * 0.46;
            const top = groundTop + layout.groundPx * 0.11;
            out.push(rect('entrance', cx - dw / 2, cx + dw / 2, top, top + layout.groundPx * 0.82));
        }
    }
    return out;
}
