import { applyFacadeLighting } from '../core/window-occupancy.js';
import { applyFacadeDepth } from '../core/mesh-depth.js';

export function prepareFacadeOverlay(shader, glass, close = false) {
    applyFacadeDepth(shader, close, !glass);
    applyFacadeLighting(shader, glass);
    // A wide curtain wall can fill the screen even beyond the close LOD.
    // Keep its mullions and room edges aligned when magnifying the atlas.
    if (glass) alignFacadeTexels(shader);
}

// Close openings are painted from rectangles. Align both ends to the same
// pixel grid so a fractional edge doesn't become a wide grey stripe on a
// magnified pane. Ordinary atlas sources keep their antialiased artwork.
export function facadeRectPainter(ctx, sx, sy, exterior = false) {
    if (sx === 1 && sy === 1) return ctx.fillRect.bind(ctx);
    // At 2x the exterior can cover the last half source pixel of the base
    // frame. Rounding inward here exposes a strip of the low night texture.
    const cover = exterior && sx >= 2 && sy >= 2;
    const start = cover ? Math.floor : Math.round;
    const end = cover ? Math.ceil : Math.round;
    return (x, y, w, h) => {
        const left = start(x * sx), top = start(y * sy);
        const right = end((x + w) * sx), bottom = end((y + h) * sy);
        ctx.fillRect(left / sx, top / sy, (right - left) / sx, (bottom - top) / sy);
    };
}

// Keep the low overlay underneath close detail for seamless streaming. Its
// almost transparent, linearly filtered border would otherwise be drawn as
// opaque black outside the sharper frame. Preserve the usual distant cutoff.
export function trimNearbyFacadeFringe(shader) {
    prepareFacadeOverlay(shader, false);
    shader.fragmentShader = shader.fragmentShader.replace('#include <alphatest_fragment>', `
        float facadeCoverage = diffuseColor.a;
        #include <alphatest_fragment>
        float facadeNear = 1.0 - smoothstep(64.0, 400.0, dot(vViewPosition, vViewPosition));
        if (diffuseColor.a < 0.46 * facadeNear) discard;
        // A minified pane can cover only a fraction of a pixel. Preserve that
        // coverage in MSAA instead of magnifying it to an opaque speck.
        #ifdef ALPHA_TO_COVERAGE
            float distant = smoothstep(160000.0, 562500.0, dot(vViewPosition, vViewPosition));
            diffuseColor.a = mix(facadeCoverage, 1.0, facadeNear) * (1.0 - distant);
            if (diffuseColor.a <= 0.0) discard;
        #endif
    `);
}

// During magnification, interpolate across roughly one screen pixel at the
// texel boundary. At one texel per pixel or smaller this becomes the original
// UV. The unmodified gradients keep mip selection and anisotropy stable on
// oblique walls. Both canvas maps use the same dimensions and transform.
export function sampleCloseFacade(shader) {
    prepareFacadeOverlay(shader, false, true);
    alignFacadeTexels(shader);
}

function alignFacadeTexels(shader) {
    shader.fragmentShader = shader.fragmentShader
        .replace('#include <map_fragment>', `
            vec2 facadeSize = vec2(textureSize(map, 0));
            vec2 p = vMapUv * facadeSize;
            vec2 edge = floor(p + 0.5);
            vec2 widthPx = clamp(1.25 * fwidth(p), 0.0001, 1.0);
            vec2 facadeUv = (edge + clamp((p - edge) / widthPx, -0.5, 0.5)) / facadeSize;
            vec2 facadeDx = dFdx(vMapUv), facadeDy = dFdy(vMapUv);
            diffuseColor *= textureGrad(map, facadeUv, facadeDx, facadeDy);
        `)
        .replace('#include <emissivemap_fragment>', `
            #ifdef USE_EMISSIVEMAP
                totalEmissiveRadiance *= textureGrad(emissiveMap, facadeUv, facadeDx, facadeDy).rgb;
            #endif
        `);
}
