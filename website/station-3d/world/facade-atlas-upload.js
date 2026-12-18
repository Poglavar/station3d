import * as THREE from 'three';

// Keep one rectangle across paint slices. Sending each slot separately would
// regenerate the entire mip chain for every facade on the page.
export function createFacadeAtlasUpload(texture, scale = 1) {
    const bounds = new THREE.Box2();
    const point = new THREE.Vector2();
    let source = null;
    return {
        include({ x, y, width, height, padding }) {
            if (!source) return; // First publication always initializes the full page.
            // CanvasTexture flips the canvas before WebGL applies the row skip.
            // Both the source box and destination use bottom-left coordinates.
            // Odd-sized slots on the half-resolution night page touch both
            // adjacent texels. Copy the full painted rectangle, gutter included.
            const bottom = texture.image.height;
            bounds.expandByPoint(point.set(
                Math.floor((x - padding) * scale),
                bottom - Math.ceil((y + height + padding) * scale),
            ));
            bounds.expandByPoint(point.set(
                Math.ceil((x + width + padding) * scale),
                bottom - Math.floor((y - padding) * scale),
            ));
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
