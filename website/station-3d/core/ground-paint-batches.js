// Scissors are disjoint. Replay the original triangles in order within each
// block, sharing vertices across blocks. The source ranges in packet.draws
// remain intact for inspection. Only the GPU copy uses Z for the R8 style ID.
export function* groundPaintBatchSteps(draws, { verticesPerPolygon, geometryBytes }) {
    const vertexLimit = Math.min(8192, verticesPerPolygon);
    const indexLimit = 49152;
    const batches = [];
    let remaining = geometryBytes;
    for (let first = 0; first < draws.length;) {
        let end = first, vertices = 0, indices = 0, submissions = 0;
        const blocks = new Map();
        while (end < draws.length) {
            const draw = draws[end];
            const nextVertices = vertices + draw.positions.length / 3;
            const nextIndices = indices + draw.indices.length * draw.regions.length;
            if (nextVertices > vertexLimit || nextIndices > indexLimit
                || (nextVertices * 3 + nextIndices) * 4 > remaining) break;
            for (const rect of draw.regions) {
                let block = blocks.get(rect);
                if (!block) {
                    block = { rect, spans: [] };
                    blocks.set(rect, block);
                }
                block.spans.push({ offset: vertices, indices: draw.indices });
                submissions++;
            }
            vertices = nextVertices;
            indices = nextIndices;
            end++;
            yield { phase: 'paint-batch-plan' };
        }
        // A large polygon spanning many scissors is cheaper uploaded once.
        // Keep the original draws whenever packing saves no submissions or
        // would exceed the page's remaining staging budget.
        if (submissions === blocks.size) {
            do { batches.push(draws[first++]); } while (first < end);
            yield { phase: 'paint-batch-single' };
            continue;
        }
        const positions = new Float32Array(vertices * 3);
        const packed = new Uint32Array(indices);
        remaining -= positions.byteLength + packed.byteLength;
        let vertex = 0, cursor = 0;
        for (; first < end; first++) {
            const draw = draws[first];
            positions.set(draw.positions, vertex * 3);
            for (let i = 0; i < draw.positions.length; i += 3) {
                positions[vertex++ * 3 + 2] = draw.styleId;
                if (vertex % 256 === 0) yield { phase: 'paint-batch-vertices' };
            }
        }
        const regions = [];
        for (const { rect, spans } of blocks.values()) {
            const start = cursor;
            for (const span of spans) {
                for (let i = 0; i < span.indices.length; i++) {
                    packed[cursor++] = span.offset + span.indices[i];
                    if (cursor % 768 === 0) yield { phase: 'paint-batch-indices' };
                }
            }
            regions.push(Object.freeze({ ...rect, start, count: cursor - start }));
        }
        batches.push(Object.freeze({ positions, indices: packed, regions: Object.freeze(regions), styleId: 0 }));
    }
    return Object.freeze(batches);
}
