// A tree as a description: where it stands, its kind and its height. Plans (Urban Game Theory) send these and
// nothing about shape; world/trees.js draws them the way it draws the city's own trees.

export const TREE_STRIDE = 6; // x, y, z, height, crown radius, tone (0-3 leafy, 4-7 conifer)

// How each kind is drawn with the trees there are today: a poplar or cypress is a narrow conifer crown.
// A kind missing here is drawn as an ordinary leafy tree.
const KINDS = {
    broadleaf: { crown: 0.34 },
    conifer: { crown: 0.26, conifer: true },
    columnar: { crown: 0.12, conifer: true },
    ornamental: { crown: 0.45 },
};

function unit(a, b) {
    const s = Math.sin(a * 12.9898 + b * 78.233) * 43758.5453;
    return s - Math.floor(s);
}

/**
 * Reads one tree: { coordinate: [lng, lat], kind, heightM }, or a bare [lng, lat] or { lat, lng }.
 * What is not said is decided by the position, so a tree is the same on every visit. Null when it has no position.
 */
export function readTree(entry) {
    const point = Array.isArray(entry) ? entry : entry?.coordinate ?? entry;
    const lng = Number(point?.[0] ?? point?.lng ?? point?.lon);
    const lat = Number(point?.[1] ?? point?.lat);
    if (!Number.isFinite(lng) || !Number.isFinite(lat)) return null;
    const kind = KINDS[entry.kind] || KINDS.broadleaf;
    const said = typeof entry.heightM === 'number' && entry.heightM > 0;
    const heightM = said ? Math.max(2, Math.min(35, entry.heightM)) : 6.5 + unit(lng * 1e4, lat * 1e4) * 4.5;
    return { lng, lat, heightM, crownRadiusM: Math.max(0.8, heightM * kind.crown), conifer: kind.conifer === true };
}

/** Packs read trees for buildTreeInstances(); placeOf(tree) gives its { x, y, z }. */
export function packTrees(trees, placeOf) {
    const out = new Float32Array(trees.length * TREE_STRIDE);
    trees.forEach((tree, i) => {
        const { x, y, z } = placeOf(tree);
        const tone = Math.floor(unit(x, z) * 4) + (tree.conifer ? 4 : 0);
        out.set([x, y, z, tree.heightM, tree.crownRadiusM, tone], i * TREE_STRIDE);
    });
    return out;
}
