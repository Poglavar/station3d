// GLSL for what covers a pitched roof: courses of clay tiles, each tile a tone of its own, streaks down the slope,
// mended patches and moss on the side away from the sun. Nothing is stored or loaded; each part goes before it is finer
// than a pixel, and a roof so far away that none is left costs only the tests.
// Metres of one tile that show: along the eaves and up the slope (Zagreb's interlocking clay tile).
export const ROOF_TILE_M = Object.freeze({ along: 0.2, up: 0.36 });
// Beyond this many metres to a pixel a roof is one tone.
export const PLAIN_ROOF_M = 1.8;

export const ROOF_COVER = `
// Without a sine: a roof asks for up to nine of these a pixel.
float roofHash(vec2 p) {
    vec3 q = fract(p.xyx * 0.1031);
    q += dot(q, q.yzx + 33.33);
    return fract((q.x + q.y) * q.z);
}
float roofNoise(vec2 p) {
    vec2 i = floor(p), f = p - i;
    f *= f * (3.0 - 2.0 * f);
    return mix(mix(roofHash(i), roofHash(i + vec2(1.0, 0.0)), f.x), mix(roofHash(i + vec2(0.0, 1.0)), roofHash(i + 1.0), f.x), f.y);
}

// How the cover shades a roof's own colour. n: the slope's normal; place: metres east and south; height: metres up;
// seed: the building's, 0..1; mended: the colour patches of newer tiles take.
vec3 bakedRoofCover(vec3 colour, vec3 mended, vec3 n, vec2 place, float height, float seed) {
    float slope = max(length(n.xz), 0.2);
    vec2 at = vec2(dot(place, vec2(n.z, -n.x)) / slope, height / slope);
    vec2 wide = fwidth(at);
    float pixel = max(wide.x, wide.y);
    // The side away from the sun stays damp.
    colour *= mix(vec3(1.0), vec3(0.88, 0.95, 0.90), smoothstep(-0.1, 0.8, -n.z / slope));
    if (pixel > ${PLAIN_ROOF_M.toFixed(1)}) return colour;
    vec2 own = at + seed * vec2(211.0, 97.0);
    float broad = 1.0 - smoothstep(0.8, ${PLAIN_ROOF_M.toFixed(1)}, pixel);
    float patches = roofNoise(own * vec2(0.19, 0.42));
    colour = mix(colour, mended, 0.22 * smoothstep(0.70, 0.82, patches) * broad) * (1.0 + 0.16 * (patches - 0.5) * broad);
    if (pixel > 0.8) return colour;
    colour *= 1.0 + 0.24 * (roofNoise(own * vec2(0.9, 0.13)) - 0.5) * (1.0 - smoothstep(0.45, 0.8, pixel));
    if (pixel > 0.4) return colour;
    vec2 tile = at / vec2(${ROOF_TILE_M.along.toFixed(2)}, ${ROOF_TILE_M.up.toFixed(2)});
    float row = floor(tile.y);
    tile.x += 0.5 * mod(row, 2.0);
    vec2 soft = wide / vec2(${ROOF_TILE_M.along.toFixed(2)}, ${ROOF_TILE_M.up.toFixed(2)});
    float single = 1.0 - smoothstep(0.3, 0.9, max(soft.x, soft.y));
    colour *= 1.0 + 0.24 * (roofHash(vec2(floor(tile.x), row)) - 0.5) * single;
    vec2 in_ = fract(tile);
    // The shadow under each course's lower edge, and the hollow between two tiles.
    float lap = (1.0 - smoothstep(0.04, 0.16 + soft.y, in_.y)) * (1.0 - smoothstep(0.35, 1.1, soft.y));
    float hollow = smoothstep(0.30, 0.5, abs(in_.x - 0.5)) * (1.0 - smoothstep(0.25, 0.7, soft.x));
    return colour * (1.0 - 0.30 * lap) * (1.0 - 0.18 * hollow);
}
`;

// The hand-made models carry colours, not materials: a slope of a clay colour is a tiled roof. Their faces have no stored
// direction, and one worked out from a pixel's neighbours trembles, which a hundred metres from the middle of a square
// would shake the tiles; so the compass direction goes in steps of up to 3°.
// at: metres from the corner of the model's square; its w: how much of a clay colour the corner has (CLAY, in the vertex shader).
export const CLAY = 'smoothstep(1.5, 2.1, min(color.r / max(color.g, 0.001), color.r / max(color.b, 0.001)))';
export const MODEL_ROOF = `
vec3 bakedModelRoof(vec3 colour, vec4 at) {
    if (at.w < 0.5) return colour;
    vec3 n = normalize(cross(dFdx(at.xyz), dFdy(at.xyz)));
    n *= n.y < 0.0 ? -1.0 : 1.0;
    if (n.y < 0.35 || n.y > 0.956) return colour;
    vec2 to = abs(n.x) > abs(n.z) ? vec2(1.0, floor(n.z / n.x * 20.0 + 0.5) * 0.05) : vec2(floor(n.x / n.z * 20.0 + 0.5) * 0.05, 1.0);
    // The steepness goes in steps too: the courses are counted from it, all the way up from the ground.
    n.xz = to * inversesqrt(dot(to, to)) * floor(length(n.xz) * 32.0 + 0.5) / 32.0 * sign(dot(to, n.xz));
    return bakedRoofCover(colour, colour * 1.25, n, at.xz, at.y, 0.37);
}
`;
