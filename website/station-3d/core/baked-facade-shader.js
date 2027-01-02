// Procedural facades of the baked city's ordinary buildings, drawn on the GPU without textures.
//
// The vertex stage turns a building's seed and height into what its architect decided: an era, wall,
// frame and shutter colours, storey height, window size and spacing, what the ground floor is for.
// The fragment stage adds what a wall got (a bay layout per face, a blind gable, a stairwell) and what
// the people behind each window did: blinds, curtains, an open casement, flower boxes, an air
// conditioner, a glazed-in loggia. Reveals, rooms and loggias have real depth: the view ray is
// followed into the wall, so they shift as the viewer moves.
//
// Everything is a pure function of the tile's existing attributes, so tiles need no new data.

import { HISTORIC_CORE_STYLES, HISTORIC_CORE_WALL } from './baked-historic-facade-shader.js';
import { ROOF_COVER } from './baked-roof-cover.js';

export { HISTORIC_CORE_STYLES, HISTORIC_CORE_WALL };

// Plaster colours by building tradition. A colour that is listed twice is twice as common.
export const FACADE_PALETTES = Object.freeze({
    continental: Object.freeze({
        walls: Object.freeze([
            0xdac59a, 0xcfb07a, 0xdfd2a9, 0xd3a78c, 0xbc866e, 0xdbc8b2, 0xc9c0b2, 0xaeaaa2,
            0xdfd9cb, 0xe5e0d6, 0xb4bda1, 0xa6b3b6, 0xd4b2a8, 0xc3ae8c, 0xa58e77, 0xe0d4bc,
        ]),
        shutters: Object.freeze([0x4a6a4e, 0x6e4c36, 0x79806f, 0x3b5a48, 0x86603f, 0x96968b]),
    }),
    stone: Object.freeze({
        walls: Object.freeze([
            0xe4dbc8, 0xd9ccb4, 0xcdbd9f, 0xe6dfd0, 0xd3c4a8, 0xe0d3bb, 0xc9b996, 0xddd3c1,
            0xdcc194, 0xe5dfd3, 0xd2a88a, 0xcfc4b0, 0xe1d6bd, 0xbfb199, 0xd9b9a2, 0xd6cdbb,
        ]),
        shutters: Object.freeze([0x5a7a62, 0x4a6654, 0x6f8a72, 0x3f5a4b, 0x80967f, 0x6d8791]),
    }),
});

// Parapets, panel strips, awnings, shop signs and garage doors.
export const FACADE_ACCENTS = Object.freeze([
    0x9c4a38, 0xb98a3c, 0x4d6f73, 0x5f7a52, 0x8a8f92, 0x35506e, 0xc9c0ae, 0x6b4f43,
]);

// Window frames: white dominates, then timber, anthracite and the odd green.
export const FACADE_FRAMES = Object.freeze([
    0xe9e6de, 0xe2dfd6, 0xf0eee8, 0x6b4a33, 0x4a4d50, 0x8a6a4a,
]);

export const FACADE_VERTEX_DECL = `
attribute vec4 aBakedWall;
attribute vec4 aBakedStyle;
attribute vec4 aBakedColor;
uniform vec3 uBakedWalls[16];
uniform vec3 uBakedShutters[6];
uniform vec3 uBakedAccents[8];
uniform vec3 uBakedFrames[6];
uniform float uBakedStoneMix;
varying vec4 vBakedNormal; // normal, position.x
varying vec4 vBakedEye;    // towards the camera, position.z
varying vec4 vBakedWall;   // height, along, wall length, wall top (m)
flat varying vec4 vBakedStyle;  // seed, height (m), era, roof
flat varying vec4 vBakedTone;   // wall colour, weathering
flat varying vec4 vBakedTrim;   // frame colour, stone masonry
flat varying vec4 vBakedAccent; // accent colour, shutters
flat varying vec4 vBakedLeaf;   // shutter or blind colour, share of loggias
flat varying vec4 vBakedGrid;   // bay pitch, half window, sill, head (m)
flat varying vec4 vBakedPlan;   // storey (m), rhythm, ground floor, window layout
flat varying vec4 vBakedFacts;  // party wall, end of a slab, old town fabric, bare stone

float bakedTrait(float index) {
    return fract(sin(dot(vec2(aBakedStyle.x, index), vec2(12.9898, 78.233))) * 43758.5453);
}
float bakedRange(float index, float low, float high) {
    return mix(low, high, bakedTrait(index));
}
`;

// Eras: 0 house, 1 pre-war town house, 2 post-war block, 3 recent.
export const FACADE_VERTEX_ASSIGN = `
{
    float tall = aBakedStyle.y * 0.5;
    float draw = bakedTrait(1.0);
    // FACADE_FLAGS, which the baker reads off the geometry (baked-building-fabric.js).
    vec4 facts = step(0.5, mod(floor(vec4(aBakedStyle.z) / vec4(2.0, 4.0, 8.0, 16.0)), 2.0));
    bool oldTown = facts.z > 0.5;
    float era = oldTown && tall < 34.0 ? (tall < 7.5 ? 0.0 : 1.0)
        : tall < 7.5 ? (draw < 0.86 ? 0.0 : 3.0)
        : tall < 25.0 ? (draw < mix(0.46, 0.60, uBakedStoneMix) ? 1.0 : draw < 0.82 ? 2.0 : 3.0)
        : (draw < 0.78 ? 2.0 : 3.0);
    bool house = era < 0.5, old = era > 0.5 && era < 1.5, block = era > 1.5 && era < 2.5;

    vec3 tone = uBakedWalls[int(bakedTrait(2.0) * 15.99)];
    float grey = dot(tone, vec3(0.3, 0.55, 0.15));
    // Post-war blocks are mostly concrete and pale render, recent ones white or grey.
    if (block) tone = mix(tone, vec3(grey) * vec3(1.0, 0.98, 0.94), bakedRange(3.0, 0.15, 0.85));
    if (era > 2.5) tone = mix(tone, vec3(bakedTrait(4.0) < 0.75 ? 0.74 : 0.24), bakedRange(3.0, 0.35, 0.9));
    tone *= bakedRange(5.0, 0.80, 1.06);
    float age = house ? bakedRange(6.0, 0.10, 0.85) : old ? bakedRange(6.0, 0.25, 1.0)
        : block ? bakedRange(6.0, 0.25, 0.95) : bakedRange(6.0, 0.0, 0.22);
    if (facts.w > 0.5) tone = uBakedWalls[2] * bakedRange(5.0, 0.80, 0.88);
    if (aBakedColor.a > 0.5) tone = pow(max(aBakedColor.rgb, vec3(0.0)), vec3(2.2));

    float shuttered = (house || old) && bakedTrait(7.0) < mix(old ? 0.50 : 0.32, 0.86, uBakedStoneMix) ? 1.0 : 0.0;
    float masonry = uBakedStoneMix * (1.0 - step(0.5, aBakedColor.a))
        * ((house && bakedTrait(8.0) < 0.6) || (old && bakedTrait(8.0) < 0.75) ? 1.0 : 0.0);

    float frameDraw = bakedTrait(9.0);
    vec3 frame = uBakedFrames[era > 2.5 ? (frameDraw < 0.6 ? 4 : 1) : int(pow(frameDraw, 1.5) * 5.99)];
    vec3 leaf = shuttered > 0.5 ? uBakedShutters[int(bakedTrait(10.0) * 5.99)]
        : mix(vec3(0.62, 0.60, 0.55), vec3(0.30, 0.25, 0.19), step(0.72, bakedTrait(10.0)) * bakedTrait(11.0));

    float storey = house ? bakedRange(12.0, 2.75, 3.05) : old ? bakedRange(12.0, 3.35, 3.95)
        : block ? bakedRange(12.0, 2.75, 2.95) : bakedRange(12.0, 2.95, 3.2);
    // Whole storeys fill the wall, leaving a little for the parapet.
    float storeys = max(1.0, floor((tall - 0.35) / storey + 0.4));
    storey = clamp((tall - 0.35) / storeys, 2.5, 4.4);

    float pitch = house ? bakedRange(13.0, 2.7, 4.1) : old ? bakedRange(13.0, 2.3, 3.2)
        : block ? bakedRange(13.0, 2.5, 3.9) : bakedRange(13.0, 2.9, 4.4);
    float halfWidth = house ? bakedRange(14.0, 0.40, 0.78) : old ? bakedRange(14.0, 0.44, 0.60)
        : block ? bakedRange(14.0, 0.55, 1.10) : bakedRange(14.0, 0.60, 1.35);
    halfWidth = min(halfWidth, pitch * (shuttered > 0.5 ? 0.225 : 0.38));
    float sill = old ? bakedRange(15.0, 0.62, 0.95) : era > 2.5 ? (bakedTrait(15.0) < 0.55 ? 0.08 : 0.55) : bakedRange(15.0, 0.85, 1.08);
    float head = min(storey - 0.30, old ? sill + bakedRange(16.0, 1.75, 2.15) : bakedRange(16.0, 2.15, 2.45));

    float groundDraw = bakedTrait(18.0);
    float ground = old ? (groundDraw < 0.62 ? 1.0 : 0.0)
        : block ? (groundDraw < 0.34 ? 1.0 : groundDraw < 0.52 ? 2.0 : 0.0)
        : house ? (groundDraw < 0.38 ? 2.0 : 0.0) : (groundDraw < 0.5 ? 1.0 : 0.0);
    float loggias = block && bakedTrait(20.0) < 0.72 ? bakedRange(21.0, 0.25, 0.7)
        : era > 2.5 && tall > 7.5 ? bakedRange(21.0, 0.2, 0.6) : 0.0;

    vBakedNormal = vec4(normal, position.x);
    vBakedEye = vec4(cameraPosition - (modelMatrix * vec4(position, 1.0)).xyz, position.z);
    vBakedWall = aBakedWall * 0.01;
    vBakedStyle = vec4(aBakedStyle.x, tall, era, aBakedStyle.w);
    vBakedTone = vec4(tone, age);
    vBakedTrim = vec4(frame, masonry);
    vBakedAccent = vec4(uBakedAccents[int(bakedTrait(17.0) * 7.99)], shuttered);
    vBakedLeaf = vec4(leaf, loggias);
    vBakedGrid = vec4(pitch, halfWidth, sill, head);
    vBakedFacts = facts;
    vBakedPlan = vec4(storey, floor(bakedTrait(19.0) * 4.0), ground, floor(bakedTrait(22.0) * 4.0));
}
`;

export const FACADE_FRAGMENT_DECL = `
uniform vec3 uBakedWalls[16];
uniform vec3 uBakedRoofTile;
uniform vec3 uBakedRoofTileDark;
uniform vec3 uBakedRoofFlat;
uniform vec3 uBakedUnderside;
uniform float uBakedStoneMix;
uniform float uBakedNight;
uniform float uBakedPhase;
varying vec4 vBakedNormal;
varying vec4 vBakedEye;
varying vec4 vBakedWall;
flat varying vec4 vBakedStyle;
flat varying vec4 vBakedTone;
flat varying vec4 vBakedTrim;
flat varying vec4 vBakedAccent;
flat varying vec4 vBakedLeaf;
flat varying vec4 vBakedGrid;
flat varying vec4 vBakedPlan;
flat varying vec4 vBakedFacts;
vec3 gBakedWindowGlow;

float bakedHash(vec2 p) {
    return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
}

vec4 bakedHash4(vec2 p) {
    vec4 q = fract(p.xyxy * vec4(0.1031, 0.1030, 0.0973, 0.1099));
    q += dot(q, q.wzxy + 33.33);
    return fract((q.xxyz + q.yzzw) * q.zywx);
}

float bakedNoise(vec2 p) {
    vec2 i = floor(p);
    vec2 f = fract(p);
    vec2 u = f * f * (3.0 - 2.0 * f);
    // All four corners at once, without a sine: this runs several times per pixel of wall.
    vec4 q = fract(vec4(i.x, i.x + 1.0, i.x, i.x + 1.0) * 0.1031);
    vec4 r = fract(vec4(i.y, i.y, i.y + 1.0, i.y + 1.0) * 0.1030);
    vec4 t = q * (r + 33.33) + r * (q + 33.33) + q * (q + 33.33);
    vec4 h = fract((q + r + 2.0 * t) * (q + t));
    return mix(mix(h.x, h.y, u.x), mix(h.z, h.w, u.x), u.y);
}

float bakedBand(float value, float low, float high, float pixel) {
    return smoothstep(low - pixel, low + pixel, value) * (1.0 - smoothstep(high - pixel, high + pixel, value));
}

float bakedRect(vec2 p, vec2 low, vec2 high, vec2 pixel) {
    return bakedBand(p.x, low.x, high.x, pixel.x) * bakedBand(p.y, low.y, high.y, pixel.y);
}

float bakedOccupied(float seed) {
    return step(0.58 + 0.055 * sin(uBakedPhase + seed * 937.0), seed);
}

vec3 bakedCloth(float pick) {
    return pick < 0.34 ? vec3(0.72, 0.70, 0.64) : pick < 0.52 ? vec3(0.60, 0.50, 0.34)
        : pick < 0.64 ? vec3(0.44, 0.20, 0.15) : pick < 0.76 ? vec3(0.20, 0.30, 0.42)
        : pick < 0.88 ? vec3(0.26, 0.36, 0.22) : vec3(0.62, 0.42, 0.14);
}

// Leaves with blossoms, for whatever grows on a sill or a railing.
vec3 bakedPlants(vec2 p, float pick, float detail) {
    vec3 leaves = mix(vec3(0.07, 0.16, 0.05), vec3(0.17, 0.30, 0.09), bakedNoise(p * 21.0 + pick * 60.0));
    vec3 bloom = pick < 0.45 ? vec3(0.62, 0.06, 0.07) : pick < 0.7 ? vec3(0.68, 0.24, 0.40)
        : pick < 0.85 ? vec3(0.76, 0.70, 0.62) : vec3(0.42, 0.20, 0.52);
    float speck = step(0.66, bakedHash(floor(p * 19.0) + floor(pick * 90.0)));
    return mix(leaves, bloom, speck * mix(0.35, 0.9, detail));
}

struct BakedOpening {
    float halfWidth;
    float low;
    float high;
    float depth;   // of the reveal
    float panes;   // 0 two casements, 1 with a transom, 2 three lights, 3 one pane
    float blind;   // share covered by a roller blind
    vec3 reveal;
    vec3 frame;
};

// What is seen through one window opening. p is the point on the wall relative to the window's middle
// and the floor, k the sideways and vertical travel of the view ray per metre of depth.
vec3 bakedWindow(BakedOpening o, vec2 p, vec2 k, vec2 pixel, float detail, float facing, vec4 a, vec4 b, float lit) {
    vec2 low = vec2(-o.halfWidth, o.low), high = vec2(o.halfWidth, o.high);
    float tallness = max(o.high - o.low, 0.2);

    vec2 front = p - k * o.depth * 0.45;
    float blindEdge = o.high - o.blind * tallness;
    if (o.blind > 0.0 && abs(front.x) < o.halfWidth && front.y > blindEdge) {
        float slat = abs(fract(front.y * 19.0) - 0.5) * 2.0;
        // Slats finer than two pixels would only shimmer.
        float shade = 1.0 - 0.10 * detail - 0.20 * (slat - 0.5) * (1.0 - smoothstep(0.008, 0.022, pixel.y)) - 0.35 * (1.0 - smoothstep(0.0, 0.05, front.y - blindEdge)) * detail;
        vec3 blind = b.w < 0.8 ? vBakedLeaf.rgb : mix(vec3(0.66, 0.64, 0.58), vec3(0.34, 0.30, 0.25), step(0.9, b.w));
        if (vBakedAccent.w > 0.5) blind = vec3(0.60, 0.57, 0.50);
        return blind * shade * (0.84 + 0.2 * a.w);
    }

    vec2 q = p - k * o.depth;
    if (abs(q.x) > o.halfWidth || q.y > o.high || q.y < o.low) {
        return o.reveal * (q.y > o.high ? 0.42 : q.y < o.low ? 0.95 : 0.62);
    }

    // The room: dark, a little lighter towards the floor where daylight falls.
    float up = clamp((q.y - o.low) / tallness, 0.0, 1.0);
    vec3 room = mix(vec3(0.085, 0.072, 0.058), vec3(0.055, 0.062, 0.070), b.x) * mix(1.25, 0.55, up);
    vec3 seen = room;
    float cover = 0.0;
    vec2 cloth = q - k * 0.12;
    float across = abs(cloth.x) / o.halfWidth;
    float fold = 0.86 + 0.14 * sin(cloth.x * 46.0 + b.z * 40.0) * detail;
    vec3 fabric = bakedCloth(b.z) * fold;
    if (b.y < 0.24) {
        cover = 0.0;
    } else if (b.y < 0.52) { // net curtain, often not quite closed
        cover = 0.62 * step(b.x * 0.5 - 0.12, (cloth.x / o.halfWidth + 1.0) * 0.5);
        fabric = vec3(0.70, 0.69, 0.65) * fold;
    } else if (b.y < 0.80) { // drapes drawn aside
        cover = 0.92 * smoothstep(0.0, 0.05, across - mix(0.38, 0.78, b.x) + 0.12 * up);
    } else if (b.y < 0.90) { // roller shade
        cover = 0.9 * step(o.high - tallness * mix(0.25, 0.8, b.x), cloth.y);
        fabric = mix(vec3(0.66, 0.62, 0.52), bakedCloth(b.z), 0.35);
    } else { // plants on the inner sill
        float leafTop = o.low + tallness * (0.24 + 0.30 * bakedNoise(vec2(cloth.x * 7.0 + b.z * 50.0, 3.0)));
        cover = 0.95 * step(cloth.y, leafTop);
        fabric = mix(vec3(0.05, 0.12, 0.04), vec3(0.14, 0.25, 0.08), bakedNoise(cloth * 17.0 + b.z * 30.0));
    }
    seen = mix(room, fabric * 0.62, cover);
    float litHere = lit * (o.blind > 0.0 ? 0.9 : 1.0);
    vec3 lamp = mix(vec3(1.0, 0.70, 0.36), vec3(0.92, 0.90, 0.80), step(0.8, a.z));
    vec3 glow = lamp * mix(vec3(mix(0.62, 0.86, up)), fabric * 1.15, cover * 0.85);

    // One casement swung into the room: its edge shows only from the side it hangs on.
    float side = a.y < 0.5 ? -1.0 : 1.0;
    bool open = a.x < 0.13 && o.blind < 0.35 && detail > 0.02;
    float leafWidth = o.panes > 2.5 ? o.halfWidth * 2.0 : o.halfWidth;
    float fromHinge = o.halfWidth + q.x * side;
    if (open && fromHinge < leafWidth) {
        float along = fromHinge / max(k.x * side, 0.0001);
        float leafY = q.y - k.y * along;
        if (k.x * side > 0.0 && along < leafWidth && leafY > o.low && leafY < o.high) {
            float rim = 1.0 - bakedRect(vec2(along, leafY), vec2(0.07, o.low + 0.07), vec2(leafWidth - 0.07, o.high - 0.07), vec2(0.01));
            seen = mix(vec3(0.24, 0.29, 0.33), o.frame * 0.85, rim);
        } else {
            seen *= 0.8;
        }
        gBakedWindowGlow = glow * litHere;
        return mix(seen, o.frame, 1.0 - smoothstep(0.03, 0.05, min(fromHinge, min(q.y - o.low, o.high - q.y))));
    }

    // Glass mirrors the sky from below and the street from above, each pane a little off true.
    float climb = -vBakedEye.y / max(length(vBakedEye.xyz), 0.01) + (a.w - 0.5) * 0.34
        + (detail > 0.0 ? (bakedNoise(q * 1.3 + a.zw * 40.0) - 0.5) * 0.16 * detail : 0.0);
    vec3 mirrored = mix(vec3(0.13, 0.135, 0.13), mix(vec3(0.36, 0.45, 0.54), vec3(0.23, 0.36, 0.52), up), smoothstep(-0.16, 0.22, climb));
    float mirror = 0.24 + 0.16 * a.w + 0.55 * pow(1.0 - facing, 3.0);
    vec3 color = mix(seen, mirrored * (1.0 - 0.85 * uBakedNight), clamp(mirror, 0.0, 0.88));
    // The reveal throws its shadow on the glass.
    color *= 1.0 - 0.34 * smoothstep(o.high - 0.26, o.high, q.y) * detail;

    float bar = 0.0;
    vec2 thin = max(pixel, vec2(0.006));
    if (o.panes < 1.5) bar = bakedBand(q.x, -0.035, 0.035, thin.x);
    if (o.panes > 0.5 && o.panes < 1.5) bar = max(bar, bakedBand(q.y, o.high - tallness * 0.29 - 0.03, o.high - tallness * 0.29 + 0.03, thin.y));
    if (o.panes > 1.5 && o.panes < 2.5) bar = bakedBand(abs(q.x), o.halfWidth * 0.36, o.halfWidth * 0.36 + 0.06, thin.x);
    float rim = 1.0 - bakedRect(q, low + 0.06, high - 0.06, thin);
    bar = max(bar, rim) * mix(0.45, 1.0, detail);
    color = mix(color, o.frame, bar);
    gBakedWindowGlow = glow * litHere * (1.0 - bar);
    return color;
}

${ROOF_COVER}
vec3 bakedRoof(vec3 n, vec2 ground, float seed, float buildingHeight, float height) {
    vec2 rp = ground + vec2(seed * 0.145, seed * 0.286);
    float px = max(length(fwidth(ground)), 0.05);
    float blotch = bakedNoise(rp * 0.16) - 0.5;
    float fine = (bakedNoise(rp * 0.85) - 0.5) * (1.0 - smoothstep(0.6, 2.2, px));
    float tone = bakedHash(vec2(seed, 9.7));
    // Clay fades towards straw or darkens with soot and moss.
    vec3 tile = mix(uBakedRoofTile, uBakedRoofTileDark, bakedHash(vec2(seed, 5.37)));
    tile = mix(tile, tone < 0.45 ? vec3(0.42, 0.27, 0.17) : vec3(0.21, 0.13, 0.095), 0.15 + 0.85 * abs(tone - 0.45));
    float moss = smoothstep(0.12, 0.42, blotch + fine * 0.5) * vBakedTone.a;
    vec3 aged = mix(tile * (1.0 + blotch * 0.30 + fine * 0.22), vec3(0.13, 0.13, 0.08), moss * 0.42);

    if (n.y > 0.985) {
        float guessed = step(5.0, buildingHeight) * step(buildingHeight, 24.0) * step(bakedHash(vec2(seed, 11.13)), 0.72);
        if (vBakedStyle.z > 2.5) guessed = 0.0;
        float tiled = vBakedStyle.w > 1.5 ? 1.0 : vBakedStyle.w > 0.5 ? 0.0 : guessed;
        vec3 bitumen = uBakedRoofFlat * vec3(0.52, 0.53, 0.56);
        vec3 gravel = uBakedRoofFlat * vec3(0.94, 0.91, 0.86);
        vec3 concrete = uBakedRoofFlat * vec3(0.80, 0.79, 0.77);
        vec3 flatBase = tone < 0.35 ? mix(bitumen, concrete, tone / 0.35) : mix(concrete, gravel, (tone - 0.35) / 0.65);
        vec3 weathered = flatBase * (1.0 + blotch * 0.26 + fine * 0.16);
        return mix(weathered, aged, tiled * (vBakedStyle.w > 1.5 ? 0.94 : 0.80));
    }
    // Sloping steps and plinths near the ground are stone, not a roof.
    if (height < 1.9) return uBakedWalls[2] * 0.72;
    return bakedRoofCover(aged, uBakedRoofTile * 1.05, n, ground, height, bakedHash(vec2(seed, 3.7)));
}

vec3 bakedMasonry(vec3 wall, float along, float height, float seed) {
    float courseH = mix(0.27, 0.39, bakedHash(vec2(seed, 4.31)));
    float blockW = mix(0.48, 0.74, bakedHash(vec2(seed, 6.83)));
    float rowIdx = floor(height / courseH);
    float colCoord = along / blockW + mod(rowIdx, 2.0) * 0.5;
    float stonePx = max(fwidth(along) / blockW, fwidth(height) / courseH);
    float fade = 1.0 - smoothstep(0.18, 0.72, stonePx);
    float mortar = max(smoothstep(0.43, 0.495, abs(fract(height / courseH) - 0.5)),
        smoothstep(0.455, 0.498, abs(fract(colCoord) - 0.5))) * fade;
    float tint = (bakedHash(vec2(floor(colCoord) + seed, rowIdx + seed * 3.0)) - 0.5) * 0.20 * fade;
    return mix(wall * vec3(1.02, 1.00, 0.96) * (1.0 + tint), wall * vec3(0.74, 0.72, 0.67), mortar * 0.68);
}

${HISTORIC_CORE_WALL}
vec3 bakedCityFacade() {
    gBakedWindowGlow = vec3(0.0);
    vec3 n = normalize(vBakedNormal.xyz);
    vec2 ground = vec2(vBakedNormal.w, vBakedEye.w);
    float seed = vBakedStyle.x;
    float buildingHeight = vBakedStyle.y;
    float era = vBakedStyle.z;
    float height = vBakedWall.x;
    // Pedestals, chimneys, sheds and utility huts: bare stone, no windows or roof tiles.
    if (vBakedFacts.w > 0.5) {
        return n.y < -0.35 ? uBakedUnderside : vBakedTone.rgb * mix(0.84, 1.0, smoothstep(0.0, 1.2, height));
    }
    if (n.y > 0.35) return bakedRoof(n, ground, seed, buildingHeight, height);
    if (n.y < -0.35) return uBakedUnderside;

    float along = vBakedWall.y;
    float wallLength = vBakedWall.z;
    float wallTop = vBakedWall.w;
    vec2 tangent = vec2(-n.z, n.x);
    // A round wall is many narrow faces; its bays follow the ground instead.
    bool curved = wallLength <= 2.2 && wallTop > 2.6;
    if (curved) {
        bool northSouth = abs(n.x) > abs(n.z);
        along = northSouth ? ground.y : ground.x;
        tangent = northSouth ? vec2(0.0, 1.0) : vec2(1.0, 0.0);
        wallLength = 29.0;
    }
    vec2 pixel = vec2(fwidth(along), fwidth(height));
    float coarse = max(pixel.x, pixel.y);
    float sharp = 1.0 - smoothstep(0.22, 0.85, coarse);
    float detail = 1.0 - smoothstep(0.05, 0.20, coarse);
    float depthFade = 1.0 - smoothstep(0.12, 0.40, coarse);
    float age = vBakedTone.a;
    // Eaves, their shadow and the soot below them; party walls, slab ends and gables above the eaves have none.
    float belowEave = vBakedFacts.x + vBakedFacts.y > 0.5 || height > wallTop + 0.1 ? 50.0 : max(wallTop - height, 0.0);
    // Which wall of the building this is; the opposite wall is as long but decides for itself.
    vec4 face = bakedHash4(vec2(floor(wallLength * 10.0 + 0.05) + seed * 3.7, seed * 1.3 + 17.0 * step(0.0, n.x + n.z * 0.31)));

    vec3 plain = vBakedTone.rgb;
    if (vBakedTrim.w > 0.5) plain = bakedMasonry(plain, along, height, seed);

    float storey = vBakedPlan.x;
    float bays = max(1.0, floor(wallLength / vBakedGrid.x + 0.5));
    float bayWidth = curved ? vBakedGrid.x : wallLength / bays;
    float col = floor(along / bayWidth);
    float x = (fract(along / bayWidth) - 0.5) * bayWidth;
    float mirrored = curved ? mod(col, 4.0) : min(col, bays - 1.0 - col);
    vec4 column = bakedHash4(vec2(mirrored * 7.0 + seed * 5.1, seed * 2.3 + 71.0));

    // Prefabricated panels: open joints and slabs that never matched.
    if (era > 1.5 && era < 2.5 && buildingHeight > 13.0 && face.w < 0.9 && vBakedPlan.y < 1.5) {
        vec2 joint = vec2(bayWidth * 0.5 - abs(x), abs(fract(height / storey + 0.5) - 0.5) * storey);
        float seam = 1.0 - min(smoothstep(0.015, 0.05 + pixel.x, joint.x), smoothstep(0.015, 0.05 + pixel.y, joint.y));
        plain *= (1.0 + (bakedHash(vec2(col + seed, floor(height / storey) + seed * 2.0)) - 0.5) * 0.10) * (1.0 - 0.30 * seam * sharp);
    }
    // A painted strip up the wall or along the parapets.
    float strip = 0.0;
    if (era > 1.5) {
        strip = vBakedPlan.y > 2.5 ? step(column.x, 0.34) : vBakedPlan.y > 1.5 ? step(fract(height / storey), 0.30) * step(storey, height) : 0.0;
        plain = mix(plain, mix(vBakedAccent.rgb, plain, 0.35), strip * (era > 2.5 ? 0.55 : 0.8));
    }

    // --- Weather -------------------------------------------------------------------------------
    float broad = bakedNoise(vec2(along * 0.17 + seed, height * 0.11 + seed * 0.7));
    plain *= 1.0 + (broad - 0.5) * (0.08 + 0.30 * age);
    if (coarse < 0.9 && belowEave < 7.0 && age > 0.1) {
        // Rain draws soot down from the eaves, thinning as it falls.
        float run = bakedNoise(vec2(along * 2.3 + seed * 1.9, height * 0.10 + seed));
        float reach = mix(1.0, 7.0, bakedNoise(vec2(along * 0.6, seed)));
        float soot = smoothstep(0.42, 0.85, run) * (1.0 - smoothstep(0.0, reach, belowEave)) * age;
        plain = mix(plain, plain * vec3(0.50, 0.50, 0.48), soot * 0.80 * (1.0 - smoothstep(0.35, 0.9, coarse)));
    }
    if (detail > 0.0) {
        float grain = bakedNoise(vec2(along, height) * 1.4 + seed) - 0.5;
        float grit = bakedNoise(vec2(along, height) * 9.0 + seed) - 0.5;
        plain *= 1.0 + (grain * (0.08 + 0.14 * age) + grit * 0.07) * detail;
        // Damp climbs from the pavement and leaves a green tidemark.
        float tide = height < 1.65 ? 0.35 + 1.3 * bakedNoise(vec2(along * 0.55 + seed, 2.0)) * age : 0.35;
        plain = mix(plain, plain * vec3(0.62, 0.64, 0.54), (1.0 - smoothstep(tide * 0.5, tide, height)) * age * detail);
        // Old render comes off in patches and shows brick, or stone in stone country.
        if (age > 0.62 && era < 1.5 && vBakedTrim.w < 0.5) {
            float patch0 = bakedNoise(vec2(along * 0.42 + seed * 2.1, height * 0.55 + seed)) + grain * 0.22 + grit * 0.05;
            float limit = 0.99 - 0.24 * (age - 0.62) - 0.13 * (1.0 - smoothstep(0.5, 3.0, height));
            float bare = smoothstep(limit, limit + 0.02, patch0) * detail;
            if (bare > 0.0) {
                float courseRow = floor(height / 0.075);
                vec2 brick = vec2(fract(along / 0.26 + mod(courseRow, 2.0) * 0.5), fract(height / 0.075));
                vec3 under = mix(vec3(0.36, 0.15, 0.09), vec3(0.44, 0.40, 0.34), uBakedStoneMix)
                    * (0.8 + 0.4 * bakedHash(vec2(floor(along / 0.26 + mod(courseRow, 2.0) * 0.5), courseRow)));
                float mortar = max(step(0.90, brick.x), step(0.80, brick.y)) * (1.0 - smoothstep(0.02, 0.05, coarse));
                under = mix(under, vec3(0.42, 0.39, 0.34), mortar * 0.7);
                plain = mix(plain, under, bare * 0.9);
            }
            plain *= 1.0 - 0.14 * bakedBand(patch0, limit - 0.012, limit, 0.006) * detail;
        }
        // Downpipes at the ends of the wall.
        if (!curved && wallLength > 5.0 && era < 2.5) {
            float end = face.z < 0.5 ? along : wallLength - along;
            float pipe = bakedBand(end, 0.16, 0.26, pixel.x);
            plain = mix(plain, mix(vec3(0.25, 0.23, 0.20), vBakedTone.rgb * 0.8, step(0.5, face.y)) * (0.8 + 1.8 * (end - 0.16)), pipe * detail * 0.85);
            plain *= 1.0 - 0.20 * bakedBand(end, 0.26, 0.34, pixel.x) * detail;
        }
    }

    float urban = step(7.5, buildingHeight);
    // Soft contact shadow where the wall meets the pavement, a darker plinth, and the eaves' shadow.
    vec3 color = plain * mix(0.76, 1.0, smoothstep(0.0, 3.4, height)) * mix(0.68, 1.0, smoothstep(0.0, 1.35, height));
    float plinth = 1.0 - smoothstep(-pixel.y, pixel.y, height - mix(0.5, 1.0, face.y));
    if (era < 2.5) color *= 1.0 - 0.22 * plinth;
    color *= mix(0.80, 1.0, smoothstep(0.08, 0.65, belowEave));
    if (era > 0.5 && era < 1.5) {
        // Pre-war town houses carry a cornice and a stringcourse above the ground floor.
        color = mix(color, color * 1.16 + vec3(0.03), bakedBand(belowEave, 0.04, 0.34, max(pixel.y, 0.02)) * 0.7);
        color *= 1.0 - 0.30 * bakedBand(belowEave, 0.34, 0.50, max(pixel.y, 0.02)) * sharp;
        color = mix(color, color * 1.14 + vec3(0.02), bakedBand(height, storey - 0.12, storey + 0.06, max(pixel.y, 0.02)) * sharp * 0.7);
    } else {
        color = mix(color, color * 1.12 + vec3(0.03), bakedBand(belowEave, 0.04, 0.20, max(pixel.y, 0.02)) * urban * 0.5);
    }
    bool historicCore = uBakedStoneMix < 0.5 && vBakedFacts.z > 0.5 && era > 0.5 && era < 1.5
        && vBakedFacts.x < 0.5 && buildingHeight >= 6.5 && wallLength >= 4.0 && !curved;
    if (historicCore) {
        color = historicWallDress(color, plain, n, seed, along, height, wallLength, wallTop, belowEave, storey, bayWidth, col, bays, x, pixel, coarse);
    }
    if (buildingHeight <= 2.9 || wallLength <= 2.2) return color;

    // --- Openings ------------------------------------------------------------------------------
    float halfWidth = min(vBakedGrid.y, bayWidth * 0.40);
    float low = vBakedGrid.z;
    float high = vBakedGrid.w;
    float level = height;
    // Stairwells light the half landings with small windows.
    bool stairs = !curved && bays > 3.5 && era > 0.5 && face.w < 0.5 && col == floor(face.z * bays);
    if (stairs) level -= storey * 0.5;
    float row = floor(level / storey);
    float y = level - row * storey;
    if (row < 0.0) return color;

    // A wall against a neighbour has no windows, and the narrow end of a slab is often left blind too.
    if (vBakedFacts.x > 0.5) return color;
    float blindShare = era < 0.5 ? 0.18 : era < 1.5 ? 0.30 : era < 2.5 ? 0.55 : 0.15;
    bool gable = vBakedFacts.y > 0.5 && face.x < blindShare;
    if (gable && !(face.y < 0.45 && col == floor(face.z * bays))) return color;
    if (gable) halfWidth *= 0.6;

    if (stairs) {
        halfWidth = min(halfWidth, 0.42);
        low = 0.7;
        high = min(1.9, storey - 0.4);
    } else if (vBakedPlan.y > 0.5 && vBakedPlan.y < 1.5) {
        // A narrow bathroom or pantry window between the rooms.
        if (column.y < 0.36) { halfWidth *= 0.55; low = max(low, high - 1.15); }
    } else if (vBakedPlan.y > 1.5 && column.y < 0.4) {
        halfWidth = min(halfWidth * 1.45, bayWidth * 0.42);
    }

    vec3 eye = vBakedEye.xyz;
    float outward = max(dot(eye, n), 0.001);
    float facing = clamp(outward / max(length(eye), 0.01), 0.0, 1.0);
    vec2 k = clamp(vec2(dot(eye.xz, tangent), eye.y) / outward, -5.0, 5.0) * depthFade;

    float groundUse = row < 0.5 && !stairs ? vBakedPlan.z : 0.0;
    bool doorway = row < 0.5 && !curved && !gable && col == floor(face.y * bays) && wallLength > 5.0 && face.w < 0.5 && groundUse < 0.5;
    bool loggia = vBakedLeaf.w > 0.0 && row > 0.5 && !stairs && !gable && !curved && bayWidth > 2.3 && wallLength > 8.0 && column.x < vBakedLeaf.w;
    bool balcony = era > 0.5 && era < 1.5 && row > 0.5 && !stairs && column.z < 0.24;
    if (balcony) low = 0.06;

    // Bare wall between two windows, beyond anything that hangs beside them, is finished here.
    if (sharp >= 1.0 && groundUse < 0.5 && !doorway && !loggia
        && abs(x) > halfWidth * (vBakedAccent.w > 0.5 ? 2.0 : 1.0) + 0.36 + abs(k.x) * 0.30) return color;

    vec4 a = bakedHash4(vec2(col + seed * 3.0 + face.y * 60.0, row + seed * 1.7 + 5.0));
    vec4 b = bakedHash4(vec2(col * 1.7 + seed * 2.0 + 40.0, row * 2.3 + seed + face.y * 90.0));
    vec4 c = bakedHash4(vec2(col * 3.1 + seed + 11.0, row * 1.3 + seed * 4.0 + face.x * 70.0));

    float openHalf = loggia ? bayWidth * 0.5 - 0.10 : halfWidth;
    float openLow = loggia ? 0.02 : low;
    float openHigh = loggia ? storey - 0.20 : high;
    if (groundUse > 0.5) {
        openHalf = groundUse > 1.5 ? min(1.30, bayWidth * 0.42) : bayWidth * 0.5 - 0.20;
        openLow = groundUse > 1.5 ? 0.0 : (c.x < 0.3 ? 0.04 : 0.42);
        openHigh = min(groundUse > 1.5 ? 2.25 : 2.65, storey - 0.55);
        if (groundUse > 1.5 && c.x > 0.6) groundUse = 0.0;
    }
    if (groundUse < 0.5 && vBakedPlan.z > 1.5 && row < 0.5 && !doorway) { openHalf = halfWidth; openLow = low; openHigh = high; }
    if (doorway) { openHalf = min(0.62, bayWidth * 0.4); openLow = 0.0; openHigh = min(2.30, storey - 0.35); }

    float fits = step(row * storey + openHigh + 0.25 + (stairs ? storey * 0.5 : 0.0), wallTop + 0.05);
    if (fits < 0.5) return color;

    vec2 p = vec2(x, y);
    float opening = bakedRect(p, vec2(-openHalf, openLow), vec2(openHalf, openHigh), pixel);
    float share = clamp(openHalf * 2.0 * (openHigh - openLow) / (bayWidth * storey), 0.0, 0.8);
    vec3 far = mix(color, loggia ? color * 0.52 : vec3(0.10, 0.125, 0.155), share * 0.9);
    if (sharp <= 0.0) return far;

    float litDraw = bakedHash(vec2(col + seed * 1.7 + 3.0, row + seed * 0.9));
    float lit = groundUse > 0.5 && groundUse < 1.5 ? step(0.30, litDraw) : bakedOccupied(litDraw);
    lit *= 0.65 + 0.35 * litDraw;

    // Habits differ between buildings as well as between windows.
    float blindHabit = vBakedAccent.w > 0.5 || era < 0.5 ? 0.16 : era < 1.5 ? 0.24 : 0.46;
    float blind = c.x < blindHabit ? (c.y < 0.26 ? 1.0 : mix(0.12, 0.8, c.z)) : 0.0;
    BakedOpening o = BakedOpening(openHalf, openLow, openHigh, era < 0.5 ? 0.16 : era < 1.5 ? 0.24 : era < 2.5 ? 0.13 : 0.18,
        balcony ? 1.0 : openHalf < 0.42 ? 3.0 : openHalf > 0.95 ? 2.0 : vBakedPlan.w, blind, vBakedTone.rgb * 0.92, vBakedTrim.rgb);

    // Surrounds, sill and what stands out from the wall go first, the opening is laid over them.
    vec3 near = color;
    bool plainWindow = groundUse < 0.5 && !doorway && !loggia;
    if (historicCore && !stairs) {
        near = historicWindowDress(near, plain, n, seed, p, openHalf, openLow, openHigh, row, col, bayWidth, storey, plainWindow, groundUse > 0.5 && groundUse < 1.5, pixel, coarse);
    } else if (plainWindow) {
        float reachOut = era < 1.5 ? 0.13 : 0.05;
        float surround = bakedRect(p, vec2(-openHalf - reachOut, openLow - reachOut * 0.5), vec2(openHalf + reachOut, openHigh + reachOut), pixel);
        vec3 surroundTone = era < 1.5 ? mix(plain * 1.22 + 0.03, vec3(0.62, 0.60, 0.55), 0.45) : plain * 0.86;
        near = mix(near, surroundTone, surround * (era < 1.5 ? step(face.w, 0.75) * 0.85 : 0.6));
        if (era > 0.5 && era < 1.5 && vBakedPlan.w > 1.5) {
            // A small hood on brackets with its shadow.
            near = mix(near, plain * 1.24 + 0.03, bakedRect(p, vec2(-openHalf - 0.22, openHigh + 0.20), vec2(openHalf + 0.22, openHigh + 0.34), pixel));
            near *= 1.0 - 0.30 * bakedRect(p, vec2(-openHalf - 0.18, openHigh + 0.10), vec2(openHalf + 0.18, openHigh + 0.20), pixel) * detail;
        }
        if (openLow > 0.3) {
            float drop = openLow - 0.13 - y;
            // Water carries dirt off both ends of the sill.
            if (detail > 0.0 && drop > 0.0) {
                float trail = bakedNoise(vec2(x * 13.0 + a.x * 50.0, height * 0.6)) * smoothstep(openHalf * 0.35, openHalf, abs(x)) * step(abs(x), openHalf + 0.10);
                near *= 1.0 - trail * age * 0.62 * detail * (1.0 - smoothstep(0.1, mix(0.5, 1.5, a.z), drop));
            }
            near *= 1.0 - 0.26 * bakedRect(p, vec2(-openHalf - 0.10, openLow - 0.22), vec2(openHalf + 0.10, openLow - 0.12), pixel) * detail;
            near = mix(near, mix(vec3(0.60, 0.58, 0.53), plain, 0.3), bakedRect(p, vec2(-openHalf - 0.12, openLow - 0.12), vec2(openHalf + 0.12, openLow - 0.01), pixel));
        }
    }

    vec3 inside = near;
    if (opening > 0.0) {
        if (doorway) {
            vec2 q = p - k * 0.22;
            inside = abs(q.x) > openHalf || q.y > openHigh ? color * 0.55 : era > 1.5 ? vec3(0.13, 0.15, 0.17) : mix(vBakedLeaf.rgb, vec3(0.16, 0.09, 0.05), 0.55);
            if (abs(q.x) < openHalf && q.y < openHigh) {
                float panel = bakedRect(vec2(abs(q.x) - openHalf * 0.5, q.y), vec2(-openHalf * 0.34, 0.25), vec2(openHalf * 0.34, 1.05), pixel)
                    + bakedRect(vec2(abs(q.x) - openHalf * 0.5, q.y), vec2(-openHalf * 0.34, 1.2), vec2(openHalf * 0.34, openHigh - 0.2), pixel);
                inside = mix(inside, q.y > 1.12 ? vec3(0.12, 0.15, 0.18) : inside * 0.75, panel * detail);
                gBakedWindowGlow = vec3(1.0, 0.78, 0.46) * panel * step(1.12, q.y) * 0.6;
            }
        } else if (groundUse > 1.5) {
            vec2 q = p - k * 0.18;
            vec3 door = c.y < 0.4 ? vec3(0.62, 0.60, 0.55) : c.y < 0.7 ? vBakedAccent.rgb * 0.8 : vec3(0.20, 0.12, 0.07);
            inside = abs(q.x) > openHalf || q.y > openHigh ? color * 0.5
                : door * (1.0 - 0.28 * smoothstep(0.42, 0.48, abs(fract(q.y * 2.2) - 0.5)) * detail) * (0.86 + 0.14 * broad);
        } else if (groundUse > 0.5) {
            // Shops: a closed shutter, or a lit interior behind one big pane.
            vec2 q = p - k * 0.14;
            if (abs(q.x) > openHalf || q.y > openHigh || q.y < openLow) {
                inside = color * 0.5;
            } else if (c.y < 0.16) {
                inside = vec3(0.36, 0.37, 0.37) * (1.0 - 0.25 * abs(fract(q.y * 11.0) - 0.5) * 2.0 * (1.0 - smoothstep(0.014, 0.038, pixel.y)));
            } else {
                vec2 shelf = q - k * 0.9;
                // Goods stand on shelves up to eye height, of every width and height.
                vec2 slot = vec2(shelf.x / 0.19, shelf.y / 0.46);
                vec4 goods = bakedHash4(floor(slot) + c.zw * 90.0);
                float stands = step(fract(slot.y), 0.35 + 0.5 * goods.z) * step(abs(fract(slot.x) - 0.5), 0.28 + 0.2 * goods.w);
                vec3 ware = mix(vec3(0.085, 0.078, 0.070), bakedCloth(goods.x) * 0.34, stands * step(0.35, goods.y) * step(shelf.y, 1.75) * detail);
                float climb = -eye.y / max(length(eye), 0.01) + 0.05;
                vec3 mirrored = mix(vec3(0.14, 0.14, 0.135), vec3(0.33, 0.43, 0.54), smoothstep(-0.1, 0.25, climb));
                float bar = 1.0 - bakedRect(vec2(abs(q.x), q.y), vec2(0.03, openLow + 0.07), vec2(openHalf - 0.07, openHigh - 0.07), max(pixel, vec2(0.006)));
                inside = mix(mix(ware, mirrored, 0.30 + 0.5 * pow(1.0 - facing, 3.0)), mix(vBakedTrim.rgb, vec3(0.10, 0.10, 0.11), step(0.4, c.w)), bar);
                gBakedWindowGlow = mix(vec3(1.0, 0.86, 0.62), vec3(0.86, 0.94, 1.0), step(0.6, c.w)) * (0.6 + ware) * (1.0 - bar) * lit;
            }
        } else if (loggia) {
            // A recess a metre deep: side walls, ceiling, floor and the room's own window behind.
            float deep = 1.10;
            float toSide = (openHalf + sign(k.x) * x) / max(abs(k.x), 0.001);
            float toLevel = k.y > 0.0 ? (y - openLow) / max(k.y, 0.001) : (openHigh - y) / max(-k.y, 0.001);
            vec3 inner = mix(plain, vec3(0.55, 0.53, 0.48), 0.25);
            bool enclosed = c.w < 0.20; // glazed in by the owner
            if (enclosed) {
                BakedOpening g = o;
                g.low = 1.0; g.depth = 0.05; g.panes = 2.0; g.blind = c.x < 0.3 ? c.z * 0.8 : 0.0;
                g.frame = c.y < 0.7 ? vec3(0.66, 0.65, 0.61) : vec3(0.20, 0.13, 0.08);
                inside = y > 1.0 ? bakedWindow(g, p, k, pixel, detail, facing, a, b, lit) : plain;
            } else if (toSide < deep && toSide < toLevel) {
                inside = inner * mix(0.62, 0.40, toSide / deep);
            } else if (toLevel < deep) {
                inside = inner * (k.y > 0.0 ? 0.50 : 0.34);
            } else {
                vec2 q = p - k * deep;
                BakedOpening g = o;
                g.halfWidth = openHalf * 0.62; g.low = 0.10; g.high = min(2.2, openHigh - 0.15); g.depth = 0.08;
                g.panes = 2.0; g.reveal = inner * 0.4;
                vec2 w = vec2(q.x + openHalf * 0.22 * (column.w < 0.5 ? 1.0 : -1.0), q.y);
                inside = inner * mix(0.46, 0.58, clamp(1.0 - q.y / storey, 0.0, 1.0));
                if (abs(w.x) < g.halfWidth && w.y > g.low && w.y < g.high) inside = bakedWindow(g, w, k, pixel, detail, facing, a, b, lit) * 0.78;
            }
            if (!enclosed) {
                // Washing on the line, then the parapet or railing in front of it.
                if (c.z < 0.16 && detail > 0.0) {
                    vec2 w = p - k * 0.25;
                    vec4 item = bakedHash4(vec2(floor(w.x / 0.42) + c.x * 80.0, row + 9.0));
                    float hang = step(abs(fract(w.x / 0.42) - 0.5), 0.40) * step(1.85 - mix(0.35, 0.8, item.y), w.y) * step(w.y, 1.85) * step(0.25, item.z) * step(abs(w.x), openHalf);
                    inside = mix(inside, bakedCloth(item.x) * 0.95, hang * detail);
                }
                float railing = 0.0;
                vec3 railTone = mix(vBakedAccent.rgb, plain, vBakedPlan.w < 1.5 ? 0.15 : 0.75);
                if (era > 2.5) {
                    railing = y < 1.02 ? 0.45 : 0.0;
                    railTone = vec3(0.34, 0.42, 0.46);
                    if (y > 0.97 && y < 1.03) { railing = 1.0; railTone = vec3(0.45); }
                } else if (column.w < 0.72) {
                    railing = 1.0 - smoothstep(1.02 - pixel.y, 1.02 + pixel.y, y);
                    railTone *= 0.92 - 0.18 * bakedNoise(vec2(along * 3.0, height * 0.4)) * age;
                } else {
                    float bars = mix(0.4, step(0.62, fract(x * 8.0)), detail);
                    railing = y < 1.02 ? max(bars, step(0.95, y)) : 0.0;
                    railTone = vec3(0.10, 0.11, 0.12);
                }
                inside = mix(inside, railTone, railing);
                gBakedWindowGlow *= 1.0 - railing;
                if (a.z < 0.15) {
                    float leafTop = 1.06 + 0.26 * bakedNoise(vec2(x * 8.0 + a.x * 40.0, row));
                    float green = bakedBand(y, 0.86, leafTop, pixel.y) * step(abs(x), openHalf * mix(0.4, 1.0, a.w));
                    inside = mix(inside, bakedPlants(p, b.w, detail), green);
                    gBakedWindowGlow *= 1.0 - green;
                }
            }
        } else {
            inside = bakedWindow(o, p, k, pixel, detail, facing, a, b, lit);
        }
    }
    near = mix(near, inside, opening);
    gBakedWindowGlow *= opening;

    if (groundUse > 0.5 && groundUse < 1.5) {
        // The sign over the shop, and an awning over some.
        float signLow = openHigh + 0.08, signHigh = min(openHigh + 0.55, storey - 0.08);
        vec3 brand = bakedCloth(c.z) * (c.w < 0.5 ? 0.9 : 0.35);
        float board = bakedRect(p, vec2(-openHalf, signLow), vec2(openHalf, signHigh), pixel);
        float letters = bakedBand(y, signLow + 0.12, signHigh - 0.12, pixel.y) * step(abs(x), openHalf * 0.62)
            * step(0.42, bakedHash(vec2(floor(x * 9.0), c.x * 90.0))) * detail;
        near = mix(near, mix(brand, vec3(0.78, 0.76, 0.70), letters), board * 0.92);
        if (c.x > 0.72) {
            vec2 w = p + k * 0.7;
            float canopy = bakedRect(w, vec2(-openHalf - 0.05, openHigh - 0.42), vec2(openHalf + 0.05, openHigh + 0.12), pixel);
            float stripe = c.y < 0.5 ? step(0.5, fract(w.x * 2.2)) : 0.0;
            near = mix(near, mix(vBakedAccent.rgb, vec3(0.74, 0.72, 0.66), stripe), canopy);
            gBakedWindowGlow *= 1.0 - canopy;
        }
    } else if (plainWindow && !stairs) {
        if (vBakedAccent.w > 0.5) {
            // Louvred leaves folded back against the wall; some pulled shut against the sun.
            bool shut = a.x > 0.80;
            float leafLow = shut ? 0.0 : openHalf + 0.03;
            float leafHigh = shut ? openHalf : openHalf * 2.0;
            float leaves = bakedBand(abs(x), leafLow, min(leafHigh, bayWidth * 0.49), pixel.x) * bakedBand(y, openLow - 0.03, openHigh + 0.03, pixel.y);
            float gap = shut ? 1.0 - 0.8 * bakedBand(abs(x), -1.0, 0.012, pixel.x) * detail : 1.0;
            float louvre = 1.0 - 0.26 * step(0.5, fract(y * 15.0)) * (1.0 - smoothstep(0.012, 0.04, pixel.y));
            float stile = bakedBand(abs(x) - leafLow, 0.05, openHalf - 0.09, 0.01);
            near = mix(near, vBakedLeaf.rgb * mix(1.0, louvre, stile) * gap * (0.88 + 0.24 * a.y), leaves);
            gBakedWindowGlow *= shut ? 0.12 : 1.0;
        }
        if (balcony) {
            vec2 w = p + k * 0.30;
            float cage = bakedRect(w, vec2(-openHalf - 0.24, 0.0), vec2(openHalf + 0.24, 1.0), pixel);
            float bars = max(step(0.70, fract(w.x * 8.5)), max(step(0.94, w.y), step(w.y, 0.07)));
            near *= 1.0 - 0.35 * bakedRect(p, vec2(-openHalf - 0.28, -0.55), vec2(openHalf + 0.28, 0.0), pixel);
            near = mix(near, vec3(0.055, 0.06, 0.065), cage * mix(0.40, bars, detail));
            near = mix(near, plain * 0.80, bakedRect(w, vec2(-openHalf - 0.30, -0.02), vec2(openHalf + 0.30, 0.10), pixel));
        }
        if (c.w < (vBakedAccent.w > 0.5 ? 0.15 : 0.08) && blind < 0.95 && detail > 0.0) {
            // Flower box on the sill or hung on the balcony.
            float base = balcony ? 0.92 : openLow;
            vec2 w = p + k * (balcony ? 0.38 : 0.12);
            float leafTop = base + 0.20 + 0.26 * bakedNoise(vec2(w.x * 9.0 + c.y * 70.0, 1.0));
            float green = bakedBand(w.y, base + 0.08 - 0.22 * bakedNoise(vec2(w.x * 7.0, c.y * 50.0)), leafTop, pixel.y);
            float width = step(abs(w.x), openHalf * 0.94);
            near = mix(near, mix(vec3(0.33, 0.14, 0.08), vec3(0.55, 0.53, 0.48), step(0.6, c.z)), bakedBand(w.y, base - 0.02, base + 0.15, pixel.y) * width * detail);
            near = mix(near, bakedPlants(w, c.y, detail), green * width * detail);
            gBakedWindowGlow *= 1.0 - green * width;
        } else if (b.x < (era > 1.5 && era < 2.5 ? 0.20 : 0.09) && openLow > 0.75 && row > 0.5 && detail > 0.0) {
            // An air conditioner under the window, with the streak its drip leaves.
            vec2 centre = vec2((b.w - 0.5) * openHalf, openLow - 0.50);
            vec2 w = p + k * 0.26 - centre;
            near *= 1.0 - 0.34 * bakedRect(p - centre, vec2(-0.40, -0.40), vec2(0.44, 0.24), pixel + 0.03) * detail;
            float unit = bakedRect(w, vec2(-0.40, -0.27), vec2(0.40, 0.27), pixel);
            float fan = 1.0 - smoothstep(0.17, 0.20 + pixel.x, length(w - vec2(-0.12, 0.0)));
            near = mix(near, mix(vec3(0.66, 0.65, 0.61), vec3(0.20), fan * (0.6 + 0.25 * step(0.5, fract(length(w - vec2(-0.12, 0.0)) * 22.0)))), unit * detail);
        }
    }
    gBakedWindowGlow *= sharp * uBakedNight;
    return mix(far, near, sharp);
}
`;
