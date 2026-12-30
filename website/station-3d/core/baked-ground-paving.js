// GLSL for what people walk on in the baked city: worn asphalt, and the stone of a surveyed square. Worked out from the
// place on the ground, so there is nothing to load beyond the road's own aggregate texture; each part goes before it is
// finer than a pixel. Needs surfHash and surfNoise of baked-facade-material.js.

// How much lighter than the carriageway an old pavement is, and a yard or other ground nobody mapped.
export const PAVEMENT_ASPHALT = 1.75;
export const YARD_ASPHALT = 1.5;

export const WORN_ASPHALT = `
uniform sampler2D uAsphaltMap;
// One set of cracks: thin lines where a slow noise crosses its middle. scale: noise cells to a metre.
float asphaltCracks(vec2 p, float scale, float halfWidthM, float px) {
    vec2 q = p * scale + 0.35 * vec2(surfNoise(p * scale * 3.1), surfNoise(p.yx * scale * 3.1 + 19.0));
    float here = surfNoise(q);
    // Metres to the line, by how steep the noise is here; where it is flat there is no line, or it would run into a blot.
    float steep = length(vec2(surfNoise(q + vec2(0.05, 0.0)), surfNoise(q + vec2(0.0, 0.05))) - here) * 20.0;
    float away = abs(here - 0.5) / max(steep * scale, 0.001);
    return (1.0 - smoothstep(halfWidthM, halfWidthM + px, away)) * smoothstep(0.25, 0.6, steep) * min(1.0, halfWidthM * 2.5 / px);
}
// at: metres on the ground; px: metres of ground in a pixel.
vec3 wornAsphalt(vec2 at, float px) {
    float near = 1.0 - smoothstep(0.14, 2.0, px);
    vec3 fine = texture2D(uAsphaltMap, at / 1.35).rgb;
    vec3 mid = texture2D(uAsphaltMap, at / 4.4 + vec2(0.37, 0.61)).rgb;
    vec3 colour = mix(mid, fine, 0.68 * near + 0.20);
    // Fields laid in different years, and what weather and feet did to them.
    float worn = surfNoise(at * 0.16 + 31.0);
    colour *= 0.80 + 0.40 * worn;
    colour *= 0.90 + 0.20 * surfNoise(at * 0.61 + vec2(4.7, 1.9));
    if (px > 0.7) return colour;
    // Trenches cut for pipes and closed again: darker, newer strips with a sealed edge.
    vec2 turned = vec2(at.x * 0.956 + at.y * 0.292, at.y * 0.956 - at.x * 0.292);
    vec2 cell = floor(turned / 8.5);
    float chance = surfHash(cell + 3.0);
    if (chance < 0.36) {
        vec2 half_ = mix(vec2(0.5, 1.2), vec2(3.2, 1.0), step(0.17, chance)) * (0.6 + 0.7 * surfHash(cell + 11.0));
        vec2 middle = (cell + 0.5) * 8.5 + (vec2(surfHash(cell + 5.0), surfHash(cell + 7.0)) - 0.5) * 2.4;
        vec2 off = abs(turned - middle) - half_;
        float edge = max(off.x, off.y);
        float soft = max(px, 0.012);
        float patch_ = 1.0 - smoothstep(-soft, soft, edge);
        colour *= 1.0 - (0.14 + 0.16 * surfHash(cell + 13.0)) * patch_;
        colour *= 1.0 - 0.30 * (1.0 - smoothstep(0.018, 0.018 + soft * 1.5, abs(edge))) * (1.0 - smoothstep(0.03, 0.25, px));
    }
    if (px > 0.12) return colour;
    float seen = 1.0 - smoothstep(0.03, 0.12, px);
    // Long cracks here and there; where the asphalt is most worn, a net of short ones.
    float long_ = asphaltCracks(at, 0.42, 0.007, px) * smoothstep(0.42, 0.62, surfNoise(at * 0.23 + 57.0));
    float net = asphaltCracks(at + 80.0, 1.9, 0.004, px) * smoothstep(0.60, 0.74, worn);
    return colour * (1.0 - 0.55 * max(long_, net * 0.8) * seen);
}
`;

const f = value => value.toFixed(4);
const v2 = ([x, y]) => `vec2(${f(x)}, ${f(y)})`;

// The stone of one square: slabs between dark bands, and small pavers all around them. layout: a location's pavedSquare
// (locations.js), in metres along and across the square from its lon/lat. squarePaving(plain, p, px): the colour at p
// (along, across), plain where the square does not reach; px: metres of ground in a pixel, along and across.
export function squarePavingShader({ along, across, halfLengthM, north, south, cornerM, bandHalfM: band, crossEveryM: every, crosses, lengthwise, westM, statue, terrace, slab, paver, reach }) {
    return `
uniform vec2 uSquareAt;
uniform vec3 uSquareColours[3];
float pavingLines(float x, float every, float width, float pixel) {
    float off = abs(fract(x / every + 0.5) - 0.5) * every;
    return clamp((width + pixel) * 0.5 - off, 0.0, min(width, pixel)) / pixel;
}
vec2 squarePlace(vec2 at) { return vec2(dot(at - uSquareAt, ${v2(along)}), dot(at - uSquareAt, ${v2(across)})); }
float squareReach(vec2 p) {
    vec2 beyond = abs(p - ${v2(reach.middle)}) - ${v2(reach.half)};
    return 1.0 - smoothstep(${f(-reach.fadeM)}, 0.0, max(beyond.x, beyond.y));
}
float squareIn(float inside, float pixel) { return clamp(inside / pixel + 0.5, 0.0, 1.0); }
float squareBand(float off, float pixel) {
    return clamp((${f(band)} - off) / pixel + 0.5, 0.0, 1.0) * min(1.0, ${f(band * 2)} / pixel);
}
float squareBox(vec2 p, vec2 middle, vec2 half_, float corner) {
    vec2 q = abs(p - middle) - half_ + corner;
    return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - corner;
}
vec3 squarePaving(vec3 plain, vec2 p, vec2 px) {
    float here = squareReach(p);
    px = max(px, vec2(0.0005));
    float pixel = max(px.x, px.y);
    float edge = squareBox(p, ${v2([0, (north + south) / 2])}, ${v2([halfLengthM, (south - north) / 2])}, ${f(cornerM)});
    float field = squareIn(-edge, pixel);
    // Bands: the edge, those across, those along, and the frame that reaches out at one end.
    float cross_ = abs(p.x - ${f(every)} * clamp(floor(p.x / ${f(every)} + 0.5), ${f(-crosses)}, ${f(crosses)}));
    float lines = max(squareBand(cross_, px.x), squareBand(min(${lengthwise.map(b => `abs(p.y - ${f(b)})`).join(', ')}), px.y));
    float west = squareBox(p, ${v2([-(westM + halfLengthM) / 2, (lengthwise[0] + lengthwise[1]) / 2])}, ${v2([(westM - halfLengthM) / 2, (lengthwise[1] - lengthwise[0]) / 2])}, 0.01);
    float dark = max(max(squareBand(abs(edge), pixel), lines * field), squareBand(abs(west), pixel) * (1.0 - field));
    vec2 s = ${v2(statue.half)} - abs(p - ${v2(statue.at)});
    float around = squareIn(min(min(s.x, s.y), (s.x + s.y - ${f(statue.cutM)}) * 0.7071), pixel);
    dark = max(dark, around);
    float yard = min(min(p.y - ${f(terrace.from)}, ${f(north - band)} - p.y), min(cross_ - ${f(terrace.gapHalfM)}, ${f(every * crosses)} - abs(p.x)));
    float slabs = max(max(field, dark), squareIn(yard, pixel));

    vec3 stone = uSquareColours[0];
    vec3 small = uSquareColours[2];
    if (slabs > 0.0) {
        // Slabs lie in strips along the square. In most strips their ends meet, some are laid half a slab further on.
        float strip = floor(p.y / ${f(slab[1])});
        float bay = floor(p.x / ${f(every)});
        float inBay = p.x - bay * ${f(every)} - ${f(band)};
        float shift = step(0.6, surfHash(vec2(strip, 3.0))) * 0.5;
        float slabAt = inBay / ${f(slab[0])} + shift;
        float between = step(0.0, inBay) * step(inBay, ${f(every - band * 2)});
        float fine = 1.0 - smoothstep(0.06, 0.28, pixel);
        vec2 stoneId = vec2(bay * 37.0 + mix(-5.0, floor(slabAt), between), strip);
        float tone = surfHash(stoneId + 0.5) - 0.5;
        float joint = max(pavingLines(p.y, ${f(slab[1])}, 0.009, px.y), between * pavingLines(inBay + shift * ${f(slab[0])}, ${f(slab[0])}, 0.007, px.x));
        joint *= 1.0 - 0.8 * around;
        stone = mix(uSquareColours[0], uSquareColours[1], dark);
        float warm = (surfHash(stoneId + 7.5) - 0.5) * (1.0 - dark);
        stone *= 1.0 + fine * (vec3(tone * 0.16) + vec3(0.05, 0.0, -0.04) * warm);
        stone *= 1.0 - 0.55 * joint * (1.0 - smoothstep(0.08, 0.35, pixel));
    }
    if (slabs < 1.0) {
        // The small pavers interlock: their long joints are waves.
        vec2 q = p + vec2(0.007 * sin(p.y * ${f(Math.PI * 2 / paver[1])}), 0.008 * sin(p.x * ${f(Math.PI * 4 / paver[0])}));
        float course = floor(q.y / ${f(paver[1])});
        q.x += mod(course, 2.0) * ${f(paver[0] / 2)};
        float near = 1.0 - smoothstep(0.02, 0.07, pixel);
        float gaps = max(pavingLines(q.x, ${f(paver[0])}, 0.007, px.x), pavingLines(q.y, ${f(paver[1])}, 0.007, px.y));
        small *= 1.0 + near * ((surfHash(vec2(floor(q.x / ${f(paver[0])}), course)) - 0.5) * 0.2 + 0.06 - 0.5 * gaps);
    }
    // Rain and feet.
    vec3 paved = mix(small, stone, slabs) * (0.93 + 0.14 * surfNoise(p * 0.22 + 300.0));
    return mix(plain, paved, here);
}
`;
}
