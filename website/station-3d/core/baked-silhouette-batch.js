// Draws the lightest levels of the hand-made models together. Every model in range stands at one of them, a couple of
// hundred in a city centre, and as single meshes each was a draw call. A batch is one call for all its models, and
// still leaves out those outside the view.
import * as THREE from 'three';

export const BATCHED_MODEL_LEVELS = Object.freeze(['horizon', 'distant']);
const BATCH_TRIANGLES = 40_000;
const BATCH_MODELS = 64;

// materials: { opaque, glazed }, of their own, as a material shared with single meshes changes program at every switch.
export function createSilhouetteBatches({ group, materials, batchTriangles = BATCH_TRIANGLES, batchModels = BATCH_MODELS }) {
    const batches = new Set();

    function startBatch(kind, vertices, indices) {
        const batch = {
            kind,
            mesh: new THREE.BatchedMesh(batchModels, Math.max(vertices, batchTriangles * 2), Math.max(indices, batchTriangles * 3), materials[kind]),
            models: 0,
            added: 0,
            shown: 0,
            freeVertices: Math.max(vertices, batchTriangles * 2),
            freeIndices: Math.max(indices, batchTriangles * 3),
        };
        batch.mesh.name = `BakedModelSilhouettes:${kind}`;
        batch.mesh.sortObjects = false; // one opaque material: the order makes no picture
        batch.mesh.frustumCulled = false; // each model is culled by its own bounds
        // A caster whose members change makes the shadow map redraw in full every frame (core/shadow-repair.js), so none
        // here casts: within the shadows' reach planBakedModels gives a model 'far' at least.
        batch.mesh.castShadow = false;
        batch.mesh.visible = false;
        batch.mesh.receiveShadow = true;
        batch.mesh.matrixAutoUpdate = false;
        batches.add(batch);
        group.add(batch.mesh);
        return batch;
    }

    function drop(batch) {
        batches.delete(batch);
        batch.mesh.parent?.remove(batch.mesh);
        batch.mesh.dispose();
    }

    return {
        get size() { return batches.size; },

        // Takes a model's geometry, which is copied, and answers what stands for its mesh: hidden until made visible.
        add(geometry, { x, z }) {
            const kind = geometry.getAttribute('aBakedGlass') ? 'glazed' : 'opaque';
            const vertices = geometry.getAttribute('position').count;
            const indices = geometry.getIndex().count;
            // The room a model leaves is not used again: models arrive and go by place, so a batch empties as a whole.
            const batch = [...batches].find(b => b.kind === kind && b.added < batchModels && b.freeVertices >= vertices && b.freeIndices >= indices)
                || startBatch(kind, vertices, indices);
            const geometryId = batch.mesh.addGeometry(geometry);
            const instanceId = batch.mesh.addInstance(geometryId);
            batch.mesh.setMatrixAt(instanceId, new THREE.Matrix4().makeTranslation(x, 0, z));
            batch.mesh.setVisibleAt(instanceId, false);
            batch.models += 1;
            batch.added += 1;
            batch.freeVertices -= vertices;
            batch.freeIndices -= indices;
            let visible = false;
            let gone = false;
            return {
                get visible() { return visible; },
                set visible(value) {
                    if (gone || visible === Boolean(value)) return;
                    visible = Boolean(value);
                    batch.mesh.setVisibleAt(instanceId, visible);
                    batch.shown += visible ? 1 : -1;
                    batch.mesh.visible = batch.shown > 0;
                },
                dispose() {
                    if (gone) return;
                    this.visible = false;
                    gone = true;
                    batch.models -= 1;
                    if (batch.models === 0) drop(batch);
                    else batch.mesh.deleteGeometry(geometryId); // and its instance
                },
            };
        },

        dispose() {
            for (const batch of [...batches]) drop(batch);
        },
    };
}
