// Partition during placement. The grid only selects a batch. Three derives
// each batch's bounds from the actual transforms, including parts that cross
// a cell edge, and tests it separately for the eye and the shadow camera.
export function instanceCell(cells, x, z, sizeM) {
    const key = `${Math.floor(x / sizeM)}:${Math.floor(z / sizeM)}`;
    let cell = cells.get(key);
    if (!cell) {
        cell = { key, entries: [] };
        cells.set(key, cell);
    }
    return cell;
}
