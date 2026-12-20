import { InstancedBufferAttribute, Matrix4 } from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';

// The chord compiler yields after small groups of segments. Those CPU
// boundaries need not become draw calls. Join only its freshly built,
// untransformed siblings, after rail-head smoothing and before inspection
// tags, upload or publication. Keep the 600 m cell as the eviction unit.
const identity = new Matrix4();
const batchName = /^(TramRailBars|TramTrackbed\w*?|HeavyRailBallast\w*?|HeavyRailSleepers|RailSameLevelPriority)Batch\d+$/;

function drawKey(mesh) {
    const name = batchName.exec(mesh.name)?.[1];
    if (!name || !mesh.isMesh || mesh.children.length || Array.isArray(mesh.material)
        || !mesh.visible || mesh.material.transparent || mesh.instanceColor || mesh.morphTexture) return;
    if (mesh.matrixAutoUpdate) mesh.updateMatrix();
    if (!mesh.matrix.equals(identity)) return;
    const geometry = mesh.geometry;
    if (!mesh.isInstancedMesh && (!geometry.index || geometry.groups.length
        || geometry.drawRange.start || geometry.drawRange.count !== Infinity)) return;
    return JSON.stringify([name, mesh.material.id, mesh.renderOrder, mesh.layers.mask,
        mesh.castShadow, mesh.receiveShadow, mesh.frustumCulled, mesh.userData,
        mesh.isInstancedMesh ? geometry.id : null]);
}

function combine(root, { meshes, instances }) {
    const first = meshes[0];
    if (first.isInstancedMesh) {
        const matrices = new Float32Array(instances * 16);
        let at = 0;
        for (const mesh of meshes) {
            matrices.set(mesh.instanceMatrix.array.subarray(0, mesh.count * 16), at);
            at += mesh.count * 16;
        }
        first.instanceMatrix = new InstancedBufferAttribute(matrices, 16);
        first.count = instances;
        first.computeBoundingSphere();
        // All sleepers share the same box. Only their instance arrays retire.
        for (let i = 1; i < meshes.length; i++) meshes[i].dispose();
    } else {
        const geometry = mergeGeometries(meshes.map(mesh => mesh.geometry));
        if (!geometry) return;
        geometry.computeBoundingSphere();
        for (const mesh of meshes) mesh.geometry.dispose();
        first.geometry = geometry;
    }
    for (let i = 1; i < meshes.length; i++) root.remove(meshes[i]);
}

export function* combineRailCellDraws(root) {
    const buckets = new Map(), batches = [];
    for (let i = 0; i < root.children.length; i++) {
        if (i && i % 48 === 0) yield { phase: 'rail-cell-draw-scan' };
        const mesh = root.children[i];
        const key = drawKey(mesh);
        if (!key) continue;
        const instances = mesh.isInstancedMesh ? mesh.count : 0;
        const vertices = mesh.isInstancedMesh ? 0 : mesh.geometry.attributes.position.count;
        const indices = mesh.isInstancedMesh ? 0 : mesh.geometry.index.count;
        let batch = buckets.get(key);
        // A joined rail/bed still fits in one 256 KiB interactive upload.
        // Limit the number of source batches too, to retain local culling.
        if (!batch || batch.meshes.length >= 12 || batch.vertices + vertices > 4096
            || batch.indices + indices > 24576 || batch.instances + instances > 1024) {
            batch = { meshes: [], vertices: 0, indices: 0, instances: 0 };
            buckets.set(key, batch);
            batches.push(batch);
        }
        batch.meshes.push(mesh);
        batch.vertices += vertices;
        batch.indices += indices;
        batch.instances += instances;
    }
    for (const batch of batches) {
        if (batch.meshes.length < 2) continue;
        combine(root, batch);
        yield { phase: 'rail-cell-draws' };
    }
}
