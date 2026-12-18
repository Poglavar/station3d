// Point-and-ring questions on plan outlines in scene XZ ([x, z] points): is a
// point inside, and how far is it from the outline. Shared by the entered
// building's plans and the planned buildings a walker can enter, both pure.

export function insideRing(ring, x, z) {
    let hit = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
        const [xi, zi] = ring[i];
        const [xj, zj] = ring[j];
        if ((zi > z) !== (zj > z) && x < ((xj - xi) * (z - zi)) / (zj - zi) + xi) hit = !hit;
    }
    return hit;
}

export function distanceToRing(ring, x, z) {
    let best = Infinity;
    for (let i = 0; i < ring.length; i++) {
        const [ax, az] = ring[i];
        const [bx, bz] = ring[(i + 1) % ring.length];
        const length2 = (bx - ax) ** 2 + (bz - az) ** 2;
        const t = length2 > 0 ? Math.max(0, Math.min(1, ((x - ax) * (bx - ax) + (z - az) * (bz - az)) / length2)) : 0;
        best = Math.min(best, Math.hypot(x - (ax + (bx - ax) * t), z - (az + (bz - az) * t)));
    }
    return best;
}
