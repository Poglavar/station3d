// Solid, untextured finishes can share a material even when the colour,
// roughness and metalness differ. Two exact Float32 integers take less room
// than the former three linear colour channels. The first is 24-bit sRGB.
// The second stores two 10-bit millesimal values. Keep the ordinary material
// path for higher-precision factors instead of rounding an authored finish.
export function packStatedFinish(rgb, metalness, roughness) {
    if (!Number.isInteger(rgb) || rgb < 0 || rgb > 0xffffff) return null;
    const m = Math.round(metalness * 1000), r = Math.round(roughness * 1000);
    if (m < 0 || m > 1000 || r < 0 || r > 1000
        || m / 1000 !== metalness || r / 1000 !== roughness) return null;
    return [rgb, r * 1024 + m];
}

// Campaign packets use the original material factors and linear vertex
// colours. The packed pair is internal to the live renderer.
export function statedFinishFactors(optics) {
    return { roughness: (optics >>> 10) / 1000, metalness: (optics & 1023) / 1000 };
}

// Each triangle has one finish. Interpolating a packed value across a face
// would scramble its low bits. Use the same sRGB conversion as Three and
// unpack after the ordinary map chunks, before the glint filter and lighting.
export function applyStatedFinish(shader) {
    const varying = 'flat varying vec2 vStatedFinish;\n';
    shader.vertexShader = 'attribute vec2 statedFinish;\n' + varying + shader.vertexShader.replace(
        '#include <begin_vertex>', '#include <begin_vertex>\nvStatedFinish = statedFinish;');
    shader.fragmentShader = varying + shader.fragmentShader
        .replace('#include <color_fragment>', `
            #include <color_fragment>
            uint pigment = uint(vStatedFinish.x);
            uvec3 rgb = uvec3(pigment >> 16u, pigment >> 8u, pigment) & 255u;
            diffuseColor.rgb *= sRGBTransferEOTF(vec4(vec3(rgb) / 255.0, 1.0)).rgb;`)
        .replace('#include <roughnessmap_fragment>', `
            #include <roughnessmap_fragment>
            roughnessFactor = float(uint(vStatedFinish.y) >> 10u) / 1000.0;`)
        .replace('#include <metalnessmap_fragment>', `
            #include <metalnessmap_fragment>
            metalnessFactor = float(uint(vStatedFinish.y) & 1023u) / 1000.0;`);
}
