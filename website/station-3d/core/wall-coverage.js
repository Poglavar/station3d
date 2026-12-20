// A conservative screen-space test for large, opaque walls. Only the near
// band can contribute coverage, only the far band can be rejected. This
// separation lets several walls prove coverage together without building a
// per-pixel depth image. Uncertain cases always keep the original draw.
export const WALL_LIMIT_M = 100;
const BEHIND_M = WALL_LIMIT_M + 8;
const COLUMNS = 160;
const SPANS = 6;
const STEP = 2 / COLUMNS;

export function createWallCoverage() {
    const sizes = new Uint8Array(COLUMNS);
    const lower = new Float64Array(COLUMNS * SPANS);
    const upper = new Float64Array(COLUMNS * SPANS);
    let padX, padY, near, filled;

    function reset(width, height, nearPlane) {
        sizes.fill(0);
        filled = 0;
        // Keep a full pixel on every side for coverage, quantization and a
        // one-slope-unit wall offset. All points here use normalized device
        // coordinates (the viewport spans two units).
        padX = 2.5 / width + 0.0005;
        padY = 2.5 / height + 0.0005;
        near = Math.max(2, nearPlane + 0.5);
    }

    function addSpan(column, bottom, top) {
        const start = column * SPANS;
        let end = start + sizes[column];
        for (let k = start; k < end; k++) {
            if (top < lower[k] || bottom > upper[k]) continue;
            if (bottom >= lower[k] && top <= upper[k]) return;
            bottom = Math.min(bottom, lower[k]);
            top = Math.max(top, upper[k]);
            lower[k] = lower[--end];
            upper[k--] = upper[end];
        }
        // Never bridge a gap to stay within the storage budget.
        if (end === start + SPANS) return;
        if (sizes[column] === 0) filled++;
        sizes[column] = end - start + 1;
        lower[end] = bottom;
        upper[end] = top;
    }

    // Edge equations for a projected convex face. For each column the
    // bottom is the largest lower bound at either padded edge. Likewise
    // the top is the smallest upper bound. Do not bridge a diagonal unless
    // the two triangles have the very same endpoints and form a convex face.
    const bottomM = new Float64Array(4), bottomB = new Float64Array(4);
    const topM = new Float64Array(4), topB = new Float64Array(4);
    let above = 0, below = 0, unstable = false;

    function edge(x, y, X, Y, sign) {
        const dx = X - x;
        if (dx === 0) return; // the x limits already enclose vertical edges
        const m = (Y - y) / dx;
        // Near-vertical lines could suffer cancellation at a column edge.
        if (!(Math.abs(m) < 1e8)) { unstable = true; return; }
        const b = y - x * m;
        if (sign * dx > 0) {
            bottomM[above] = m;
            bottomB[above++] = b + Math.max(m * (STEP + padX), -m * padX);
        } else {
            topM[below] = m;
            topB[below++] = b + Math.min(m * (STEP + padX), -m * padX);
        }
    }

    function rasterize(sign, x0, y0, x1, y1, x2, y2, x3 = x2, y3 = y2) {
        const first = Math.max(0, Math.ceil((Math.min(x0, x1, x2, x3) + padX + 1) / STEP));
        const last = Math.min(COLUMNS, Math.floor((Math.max(x0, x1, x2, x3) - padX + 1) / STEP));
        if (!(first < last)) return;
        above = below = 0;
        unstable = false;
        edge(x0, y0, x1, y1, sign);
        edge(x1, y1, x2, y2, sign);
        edge(x2, y2, x3, y3, sign);
        edge(x3, y3, x0, y0, sign);
        if (!above || !below || unstable) return;
        for (let col = first; col < last; col++) {
            const x = col * STEP - 1;
            let bottom = -Infinity, top = Infinity;
            for (let j = 0; j < above; j++) bottom = Math.max(bottom, bottomM[j] * x + bottomB[j]);
            for (let j = 0; j < below; j++) top = Math.min(top, topM[j] * x + topB[j]);
            bottom += padY;
            top -= padY;
            if (bottom < top && top > -1 && bottom < 1) addSpan(col, bottom, top);
        }
    }

    function turn(x, y, X, Y, u, v) {
        return (X - x) * (v - y) - (Y - y) * (u - x);
    }

    function hasVertex(p, i, j) {
        for (let k = i; k < i + 9; k += 3) {
            if (p[k] === p[j] && p[k + 1] === p[j + 1] && p[k + 2] === p[j + 2]) return true;
        }
        return false;
    }

    // The first three vertices have already passed the area test. Require
    // strictly consistent turns around the shared diagonal, including when
    // the two surfaces fold away from each other in 3D.
    function tryQuad(sign, x0, y0, x1, y1, x2, y2, x3, y3) {
        const facing = Math.sign(sign);
        if (!(facing * turn(x1, y1, x2, y2, x3, y3) > 1e-8
            && facing * turn(x2, y2, x3, y3, x0, y0) > 1e-8
            && facing * turn(x3, y3, x0, y0, x1, y1) > 1e-8)) return false;
        rasterize(sign, x0, y0, x1, y1, x2, y2, x3, y3);
        return true;
    }

    // A true result consumes the following triangle too. Never reach past
    // the per-frame budget or join points that only coincide on screen.
    function projectTriangle(m, p, i, end = p.length) {
        const ax = p[i], ay = p[i + 1], az = p[i + 2];
        const bx = p[i + 3], by = p[i + 4], bz = p[i + 5];
        const cx = p[i + 6], cy = p[i + 7], cz = p[i + 8];
        const a = m[3] * ax + m[7] * ay + m[11] * az + m[15];
        const b = m[3] * bx + m[7] * by + m[11] * bz + m[15];
        const c = m[3] * cx + m[7] * cy + m[11] * cz + m[15];
        if (!(Math.min(a, b, c) > near && Math.max(a, b, c) < WALL_LIMIT_M)) return;
        const x0 = (m[0] * ax + m[4] * ay + m[8] * az + m[12]) / a;
        const x1 = (m[0] * bx + m[4] * by + m[8] * bz + m[12]) / b;
        const x2 = (m[0] * cx + m[4] * cy + m[8] * cz + m[12]) / c;
        if (Math.max(x0, x1, x2) < -1 || Math.min(x0, x1, x2) > 1) return;
        const y0 = (m[1] * ax + m[5] * ay + m[9] * az + m[13]) / a;
        const y1 = (m[1] * bx + m[5] * by + m[9] * bz + m[13]) / b;
        const y2 = (m[1] * cx + m[5] * cy + m[9] * cz + m[13]) / c;
        const sign = turn(x0, y0, x1, y1, x2, y2);
        if (!(Math.abs(sign) > 1e-8)) return;
        if (i + 18 <= end) {
            const aShared = hasVertex(p, i + 9, i);
            const bShared = hasVertex(p, i + 9, i + 3);
            const cShared = hasVertex(p, i + 9, i + 6);
            if (aShared + bShared + cShared === 2) {
                let j = i + 9;
                while (j < i + 15 && hasVertex(p, i, j)) j += 3;
                const dx = p[j], dy = p[j + 1], dz = p[j + 2];
                const d = m[3] * dx + m[7] * dy + m[11] * dz + m[15];
                if (d > near && d < WALL_LIMIT_M) {
                    const x = (m[0] * dx + m[4] * dy + m[8] * dz + m[12]) / d;
                    const y = (m[1] * dx + m[5] * dy + m[9] * dz + m[13]) / d;
                    // Rotate the triangle so vertices 0 and 2 are the diagonal.
                    if (!aShared && tryQuad(sign, x2, y2, x0, y0, x1, y1, x, y)) return true;
                    if (!bShared && tryQuad(sign, x0, y0, x1, y1, x2, y2, x, y)) return true;
                    if (!cShared && tryQuad(sign, x1, y1, x2, y2, x0, y0, x, y)) return true;
                }
            }
        }
        rasterize(sign, x0, y0, x1, y1, x2, y2);
        return false;
    }

    function coversBox(m, min, max) {
        if (!filled) return false;
        let left = Infinity, bottom = Infinity, right = -Infinity, top = -Infinity;
        for (let i = 0; i < 8; i++) {
            const x = i & 1 ? min.x : max.x;
            const y = i & 2 ? min.y : max.y;
            const z = i & 4 ? min.z : max.z;
            const w = m[3] * x + m[7] * y + m[11] * z + m[15];
            if (!(w > BEHIND_M)) return false;
            const u = (m[0] * x + m[4] * y + m[8] * z + m[12]) / w;
            const v = (m[1] * x + m[5] * y + m[9] * z + m[13]) / w;
            left = Math.min(left, u); right = Math.max(right, u);
            bottom = Math.min(bottom, v); top = Math.max(top, v);
        }
        const first = Math.max(0, Math.floor((left - padX + 1) / STEP));
        const last = Math.min(COLUMNS, Math.ceil((right + padX + 1) / STEP));
        bottom = Math.max(-1, bottom - padY);
        top = Math.min(1, top + padY);
        if (!(first < last && bottom < top)) return false;
        for (let col = first; col < last; col++) {
            let k = col * SPANS;
            const end = k + sizes[col];
            while (k < end && (bottom < lower[k] || top > upper[k])) k++;
            if (k === end) return false;
        }
        return true;
    }

    return { reset, projectTriangle, coversBox, hasCoverage: () => filled > 0 };
}
