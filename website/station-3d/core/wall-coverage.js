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

    function projectTriangle(m, p, i) {
        const ax = p[i], ay = p[i + 1], az = p[i + 2];
        const bx = p[i + 3], by = p[i + 4], bz = p[i + 5];
        const cx = p[i + 6], cy = p[i + 7], cz = p[i + 8];
        const a = m[3] * ax + m[7] * ay + m[11] * az + m[15];
        const b = m[3] * bx + m[7] * by + m[11] * bz + m[15];
        const c = m[3] * cx + m[7] * cy + m[11] * cz + m[15];
        if (!(Math.min(a, b, c) > near && Math.max(a, b, c) < WALL_LIMIT_M)) return;
        let x0 = (m[0] * ax + m[4] * ay + m[8] * az + m[12]) / a;
        let x1 = (m[0] * bx + m[4] * by + m[8] * bz + m[12]) / b;
        let x2 = (m[0] * cx + m[4] * cy + m[8] * cz + m[12]) / c;
        if (Math.max(x0, x1, x2) < -1 || Math.min(x0, x1, x2) > 1) return;
        let y0 = (m[1] * ax + m[5] * ay + m[9] * az + m[13]) / a;
        let y1 = (m[1] * bx + m[5] * by + m[9] * bz + m[13]) / b;
        let y2 = (m[1] * cx + m[5] * cy + m[9] * cz + m[13]) / c;
        if (x1 < x0) { let t = x0; x0 = x1; x1 = t; t = y0; y0 = y1; y1 = t; }
        if (x2 < x1) { let t = x1; x1 = x2; x2 = t; t = y1; y1 = y2; y2 = t; }
        if (x1 < x0) { let t = x0; x0 = x1; x1 = t; t = y0; y0 = y1; y1 = t; }
        const first = Math.max(0, Math.ceil((x0 + padX + 1) / STEP));
        const last = Math.min(COLUMNS, Math.floor((x2 - padX + 1) / STEP));
        if (!(first < last)) return;
        const long = (y2 - y0) / (x2 - x0);
        const left = (y1 - y0) / (x1 - x0);
        const right = (y2 - y1) / (x2 - x1);
        for (let col = first; col < last; col++) {
            const x = col * STEP - 1 - padX, X = (col + 1) * STEP - 1 + padX;
            const l = y0 + long * (x - x0), L = y0 + long * (X - x0);
            const s = x < x1 ? y0 + left * (x - x0) : y2 + right * (x - x2);
            const S = X < x1 ? y0 + left * (X - x0) : y2 + right * (X - x2);
            // A projected triangle is convex. A rectangle with all four
            // corners inside it is covered along the entire column width.
            const bottom = Math.max(Math.min(l, s), Math.min(L, S)) + padY;
            const top = Math.min(Math.max(l, s), Math.max(L, S)) - padY;
            if (bottom < top && top > -1 && bottom < 1) addSpan(col, bottom, top);
        }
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
