// Which baked tiles to ask for next. Pure: no THREE, no DOM.
//
// A tile that was never baked takes the server several seconds, so the order decides whether the road
// ahead is there when the player reaches it. Tiles come in the order the player can reach them along
// their direction of travel; those beside and behind follow by distance.

// Along the way ahead a tile width counts as this much of a tile width to the side or behind.
const AHEAD_COST = 0.3;
const PATH_STEP = 0.25;
// What lies behind has been passed: it waits for the tiles diagonally ahead.
const BEHIND_COST = 0.5;

// A server that takes longer than this for a tile is baking it, not reading it from disk.
export const SLOW_TILE_MS = 1500;
// Requests already sent cannot be reordered, so while the server bakes only as many go out as it works on.
export const MAX_TILE_FETCHES = 6;
export const MAX_TILE_FETCHES_WHILE_BAKING = 2;

// Ground before buildings: the same server process bakes both.
export function modelFetchLimit(lastTileMs, tilesWaiting, usual) {
    return tilesWaiting && lastTileMs > SLOW_TILE_MS ? Math.min(usual, MAX_TILE_FETCHES_WHILE_BAKING) : usual;
}

export function tileFetchLimit(lastTileMs) {
    return lastTileMs > SLOW_TILE_MS ? MAX_TILE_FETCHES_WHILE_BAKING : MAX_TILE_FETCHES;
}

// Position in tile widths, fraction included; the whole part is the tile's own number.
export function fractionalTile(lon, lat, zoom) {
    const n = 2 ** zoom;
    const rad = Math.max(-85.05112878, Math.min(85.05112878, lat)) * Math.PI / 180;
    return {
        x: (lon + 180) / 360 * n,
        y: (1 - Math.asinh(Math.tan(rad)) / Math.PI) / 2 * n,
    };
}

function distanceToTile(px, py, x, y) {
    return Math.hypot(Math.max(x - px, 0, px - x - 1), Math.max(y - py, 0, py - y - 1));
}

// at: fractionalTile(); heading: { x: east, y: south } of any length, or null when unknown.
// Returns every tile of the square around the player, the most urgent first.
export function orderBakedTiles(at, heading, radius) {
    const cx = Math.floor(at.x);
    const cy = Math.floor(at.y);
    const length = heading ? Math.hypot(heading.x, heading.y) : 0;
    const ux = length > 1e-6 ? heading.x / length : 0;
    const uy = length > 1e-6 ? heading.y / length : 0;
    const reach = length > 1e-6 ? radius + 1 : 0;
    const tiles = [];
    for (let y = cy - radius; y <= cy + radius; y += 1) {
        for (let x = cx - radius; x <= cx + radius; x += 1) {
            let cost = distanceToTile(at.x, at.y, x, y);
            for (let s = PATH_STEP; s <= reach; s += PATH_STEP) {
                cost = Math.min(cost, s * AHEAD_COST + distanceToTile(at.x + ux * s, at.y + uy * s, x, y));
            }
            if ((x + 0.5 - at.x) * ux + (y + 0.5 - at.y) * uy < -0.5) cost += BEHIND_COST;
            tiles.push({ x, y, cost });
        }
    }
    return tiles.sort((a, b) => a.cost - b.cost);
}
