// Small vertex-coloured meshes merged into one geometry: street props and trees.

import * as THREE from 'three';

export function createColoredBox(w, h, d, tx, ty, tz, hexColor) {
    const g = new THREE.BoxGeometry(w, h, d);
    g.translate(tx, ty, tz);
    return [g, hexColor];
}

export function createColoredCyl(rt, rb, h, segs, tx, ty, tz, hexColor) {
    const g = new THREE.CylinderGeometry(rt, rb, h, segs);
    g.translate(tx, ty, tz);
    return [g, hexColor];
}

export function mergeColoredGeometries(parts) {
    let totalVerts = 0;
    let totalIdx = 0;
    for (const [g] of parts) {
        totalVerts += g.attributes.position.count;
        totalIdx += g.index ? g.index.count : g.attributes.position.count;
    }
    const pos = new Float32Array(totalVerts * 3);
    const norm = new Float32Array(totalVerts * 3);
    const col = new Float32Array(totalVerts * 3);
    const idx = new Uint16Array(totalIdx);
    const tmpColor = new THREE.Color();
    let vOff = 0;
    let iOff = 0;
    for (const [g, hex] of parts) {
        const count = g.attributes.position.count;
        pos.set(g.attributes.position.array, vOff * 3);
        norm.set(g.attributes.normal.array, vOff * 3);
        tmpColor.setHex(hex);
        for (let i = 0; i < count; i += 1) {
            const c = (vOff + i) * 3;
            col[c] = tmpColor.r;
            col[c + 1] = tmpColor.g;
            col[c + 2] = tmpColor.b;
        }
        if (g.index) {
            const gi = g.index.array;
            for (let i = 0; i < gi.length; i += 1) idx[iOff + i] = gi[i] + vOff;
            iOff += gi.length;
        } else {
            for (let i = 0; i < count; i += 1) idx[iOff + i] = i + vOff;
            iOff += count;
        }
        vOff += count;
        g.dispose();
    }
    const merged = new THREE.BufferGeometry();
    merged.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    merged.setAttribute('normal', new THREE.BufferAttribute(norm, 3));
    merged.setAttribute('color', new THREE.BufferAttribute(col, 3));
    merged.setIndex(new THREE.BufferAttribute(idx, 1));
    return merged;
}
