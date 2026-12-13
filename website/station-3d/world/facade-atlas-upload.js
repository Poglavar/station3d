import * as THREE from 'three';

// Keep one rectangle across paint slices. Sending each slot separately would
// regenerate the entire mip chain for every facade on the page.
export function createFacadeAtlasUpload(texture) {
    const bounds = new THREE.Box2();
    const point = new THREE.Vector2();
    let source = null;
    return {
        include({ x, y, width, height, padding }) {
            if (!source) return; // First publication always initializes the full page.
            // CanvasTexture flips the canvas before WebGL applies the row skip.
            // Both the source box and destination use bottom-left coordinates.
            const top = texture.image.height - y;
            bounds.expandByPoint(point.set(x - padding, top - height - padding));
            bounds.expandByPoint(point.set(x + width + padding, top + padding));
        },
        flush(renderer) {
            if (source && renderer?.copyTextureToTexture && !bounds.isEmpty()) {
                // Three refreshes level zero and its mips. Setting needsUpdate
                // here would also resend the whole canvas on the next draw.
                renderer.copyTextureToTexture(source, texture, bounds, bounds.min);
            } else {
                texture.needsUpdate = true;
                if (renderer?.initTexture) {
                    renderer.initTexture(texture);
                    // This unbound view shares the canvas without allocating a
                    // second GPU page. A bound source would copy stale GPU pixels.
                    source ??= new THREE.Texture(texture.image);
                }
            }
            bounds.makeEmpty();
        },
    };
}
