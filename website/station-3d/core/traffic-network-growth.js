// Lets the traffic network grow while the player travels: the paths of a newly loaded area join the
// ones already in use. A path keeps its index for as long as it exists, because vehicles, claims
// and junctions refer to it by index; one that is dropped leaves a null behind.

const targetOf = item => (Array.isArray(item) ? item[0] : item);

// `paths` and `added` are projected paths with a `key` that is the same in every area, each with
// `next` counted in its own list. `keeps(path, index)` decides whether a path outside the added area
// stays, `retires(path)` whether another one has taken its place: nothing is led onto it any more.
export function joinPaths(paths, added, { keeps = () => true, retires = () => false } = {}) {
    const joined = paths.slice();
    const indexByKey = new Map();
    paths.forEach((path, i) => { if (path) indexByKey.set(path.key, i); });
    const indexOfAdded = added.map((path) => {
        if (!path) return -1;
        if (!indexByKey.has(path.key)) indexByKey.set(path.key, joined.push(null) - 1);
        return indexByKey.get(path.key);
    });
    added.forEach((path, k) => {
        if (!path) return;
        const known = joined[indexOfAdded[k]];
        const next = new Map((known?.next || []).map(item => [targetOf(item), item]));
        const nextMeta = { ...known?.nextMeta };
        for (const item of path.next) {
            const to = indexOfAdded[targetOf(item)];
            if (to < 0 || next.has(to)) continue;
            next.set(to, Array.isArray(item) ? [to, ...item.slice(1)] : to);
            const meta = path.nextMeta?.[targetOf(item)];
            if (meta) nextMeta[to] = meta;
        }
        joined[indexOfAdded[k]] = { ...(known || path), next: [...next.values()], nextMeta };
    });
    const current = new Set(indexOfAdded);
    joined.forEach((path, i) => {
        if (!path) return;
        if (!current.has(i) && !keeps(path, i)) joined[i] = null;
        else if (Boolean(path.retired) !== Boolean(retires(path))) joined[i] = { ...path, retired: retires(path) };
    });
    const leadsNowhere = item => !joined[targetOf(item)] || joined[targetOf(item)].retired;
    joined.forEach((path, i) => {
        if (path?.next.some(leadsNowhere)) joined[i] = { ...path, next: path.next.filter(item => !leadsNowhere(item)) };
    });
    return joined;
}
