// A conservative broad phase for the fragment shader. Each passage owns a
// bit in every X, Y and Z slice that its bounds touch. Intersecting three
// masks skips the oriented tests for most pixels in large building batches.
export const PASSAGE_SLICES = 24;

export function createPassageSlabs() {
    return {
        masks: new Int32Array(3 * PASSAGE_SLICES),
        origin: new Float32Array(3),
        scale: new Float32Array(3),
    };
}

export function passageCutBounds(v, margin) {
    // Invert the shader's two dot products. Even slightly skewed axes must
    // enclose every point the exact fragment test could accept.
    const det = Math.abs(v.rightX * v.alongZ - v.rightZ * v.alongX);
    if (!(det > 1e-4)) return null;
    const dx = (Math.abs(v.alongZ) * v.halfWidth + Math.abs(v.rightZ) * v.halfDepth) / det;
    const dz = (Math.abs(v.alongX) * v.halfWidth + Math.abs(v.rightX) * v.halfDepth) / det;
    const box = [
        v.centerX - dx - margin, v.centerY - v.halfHeight - margin, v.centerZ - dz - margin,
        v.centerX + dx + margin, v.centerY + v.halfHeight + margin, v.centerZ + dz + margin,
    ];
    return box.every(Number.isFinite) ? box : null;
}

// Keep the arrays bound to all compiled shaders. Only a change to the set
// of active passages incurs this work. The shader supports up to 31 bits.
export function updatePassageSlabs({ masks, origin, scale }, volumes, margin) {
    const boxes = volumes.map(v => passageCutBounds(v, margin));
    masks.fill(0);
    origin.fill(0);
    scale.fill(0);
    if (!boxes.length) return;
    if (boxes.some(box => !box)) {
        masks.fill(-1); // Degenerate input. Run the exact loop everywhere.
        return;
    }
    for (let axis = 0; axis < 3; axis++) {
        const lo = Math.min(...boxes.map(box => box[axis]));
        const hi = Math.max(...boxes.map(box => box[axis + 3]));
        origin[axis] = lo;
        scale[axis] = (PASSAGE_SLICES - 5) / Math.max(hi - lo, 1);
        // Keep one spare slice on each side for float rounding, and leave
        // the outermost slices empty for points far beyond the active area.
        const cell = x => Math.floor((x - origin[axis]) * scale[axis] + 2);
        for (let i = 0; i < boxes.length; i++) {
            const start = Math.max(0, cell(boxes[i][axis]) - 1);
            const end = Math.min(PASSAGE_SLICES - 1, cell(boxes[i][axis + 3]) + 1);
            for (let j = start; j <= end; j++) masks[3 * j + axis] |= 1 << i;
        }
    }
}
