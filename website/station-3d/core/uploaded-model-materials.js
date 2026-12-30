// How an uploaded building model without textures looks from the street. Modelling programs give parts
// automatic working colours (yellow glazing, purple floors), so each part takes the material its name
// states instead: glass, plaster, concrete. A part with a texture keeps what its author gave it.

import * as THREE from 'three';

// A part's material by the names its author gave it and its parents ("lvl_p3_wal", "Glazing",
// "IfcStairFlight"), nearest first: words, or the short forms architects' layers use. Urban Game
// Theory reads the same names (model-section.js partOf).
const PARTS = Object.entries({
    door: /door|(^|[^a-z])dr(?![a-z])/,
    glass: /glaz|glass|window|(^|[^a-z])(gls|win)(?![a-z])/,
    concrete: /stair|escalator|(^|[^a-z])(strs?|steps?|ramp)(?![a-z])|column|pillar|(^|[^a-z])cols?(?![a-z])/,
    metal: /railing|balustrade/,
    wall: /wall|partition|(^|[^a-z])wal(?![a-z])/,
    roof: /roof/,
    floor: /floor|slab|ceiling|(^|[^a-z])flo(?![a-z])/,
});

const FINISHES = {
    wall: { color: 0xe9e5dc, roughness: 0.9 },
    floor: { color: 0xc9c6bf, roughness: 0.88 },
    concrete: { color: 0xb9b6af, roughness: 0.85 },
    roof: { color: 0x8c8f91, roughness: 0.9 },
    door: { color: 0x4a4f54, roughness: 0.55 },
    metal: { color: 0x6d7378, roughness: 0.4, metalness: 0.6 },
    glass: { color: 0x7fa3b3, roughness: 0.06, metalness: 0.2, envMapIntensity: 1.2, transparent: true, opacity: 0.42, depthWrite: false },
};

export function uploadedPartOf(names) {
    for (const name of names) {
        const text = String(name || '').toLowerCase();
        const part = PARTS.find(([, pattern]) => pattern.test(text));
        if (part) return part[0];
    }
    return null;
}

// Gives every untextured mesh under `model` its part's material, plaster where no name says. One
// material per part, returned so that whoever owns the model can dispose them.
export function applyUploadedModelMaterials(model) {
    const materials = new Map();
    const replaced = new Set();
    model.traverse((mesh) => {
        if (!mesh.isMesh) return;
        const own = [mesh.material].flat().filter(Boolean);
        if (own.some(material => material.map)) return;
        const names = [];
        for (let node = mesh; node; node = node === model ? null : node.parent) names.push(node.name);
        const part = uploadedPartOf(names) || 'wall';
        if (!materials.has(part)) {
            const material = new THREE.MeshStandardMaterial({ side: THREE.DoubleSide, ...FINISHES[part] });
            material.name = `UploadedModel:${part}`;
            materials.set(part, material);
        }
        own.forEach(material => replaced.add(material));
        mesh.material = materials.get(part);
        mesh.castShadow = part !== 'glass';
    });
    // A material one mesh gave up may still be on a mesh that kept its own.
    model.traverse(mesh => { if (mesh.isMesh) [mesh.material].flat().forEach(material => replaced.delete(material)); });
    replaced.forEach(material => material.dispose());
    return [...materials.values()];
}
