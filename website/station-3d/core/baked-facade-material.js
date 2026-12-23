// Shared GPU procedural materials for baked city tiles: zero CPU canvas atlases,
// one procedural facade shader for all buildings, and lightweight surface shaders.

import * as THREE from 'three';

const DEFAULT_PALETTE = Object.freeze({
    walls: [0xe6dfd3, 0xddd1be, 0xd8c7b2, 0xcfd4d8],
    roofTile: 0xa64e36,
    roofTileDark: 0x7e3724,
    roofFlat: 0xa8a7a3,
    glass: 0x35485c,
    glassBright: 0x6c89a3,
    frame: 0xc8c4bc,
    underside: 0x6a6762,
});

const FACADE_VERTEX_DECL = `
attribute vec4 aBakedWall;
attribute vec4 aBakedStyle;
attribute vec4 aBakedColor;
varying vec3 vBakedNormal;
varying vec4 vBakedWall;
varying vec4 vBakedStyle;
varying vec4 vBakedColor;
varying vec2 vBakedPos;
`;

const FACADE_VERTEX_ASSIGN = `
vBakedNormal = normal;
vBakedWall = aBakedWall * 0.01;
vBakedStyle = vec4(aBakedStyle.x / 255.0, aBakedStyle.y * 0.5, aBakedStyle.z, aBakedStyle.w);
vBakedColor = aBakedColor;
vBakedPos = position.xz;
`;

const FACADE_FRAGMENT_DECL = `
uniform vec3 uBakedWalls[4];
uniform vec3 uBakedRoofTile;
uniform vec3 uBakedRoofTileDark;
uniform vec3 uBakedRoofFlat;
uniform vec3 uBakedGlass;
uniform vec3 uBakedGlassBright;
uniform vec3 uBakedFrame;
uniform vec3 uBakedUnderside;
uniform float uBakedNight;
uniform float uBakedPhase;
uniform vec3 uBakedSunDir;
varying vec3 vBakedNormal;
varying vec4 vBakedWall;
varying vec4 vBakedStyle;
varying vec4 vBakedColor;
varying vec2 vBakedPos;
float gBakedWindowGlow;

float bakedHash(vec2 p) {
    return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
}

float bakedNoise(vec2 p) {
    vec2 i = floor(p);
    vec2 f = fract(p);
    vec2 u = f * f * (3.0 - 2.0 * f);
    float a = bakedHash(i);
    float b = bakedHash(i + vec2(1.0, 0.0));
    float c = bakedHash(i + vec2(0.0, 1.0));
    float d = bakedHash(i + vec2(1.0, 1.0));
    return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

float bakedBand(float value, float low, float high, float pixel) {
    return smoothstep(low - pixel, low + pixel, value) * (1.0 - smoothstep(high - pixel, high + pixel, value));
}

float bakedOccupied(float seed) {
    return step(0.58 + 0.055 * sin(uBakedPhase + seed * 937.0), seed);
}

vec3 bakedCityFacade() {
    gBakedWindowGlow = 0.0;
    vec3 n = normalize(vBakedNormal);
    float seed = vBakedStyle.x;
    float buildingHeight = vBakedStyle.y;
    float height = vBakedWall.x;

    if (n.y > 0.35) {
        if (n.y > 0.985) {
            float block = 1.0 - step(0.5, vBakedStyle.w);
            float tiled = block * step(5.0, buildingHeight) * step(buildingHeight, 24.0) * step(fract(seed * 11.13), 0.72);
            float roofTone = fract(seed * 9.7);
            vec3 bitumen = uBakedRoofFlat * vec3(0.62, 0.63, 0.66);
            vec3 gravel = uBakedRoofFlat * vec3(0.94, 0.91, 0.86);
            vec3 concrete = uBakedRoofFlat * vec3(0.80, 0.79, 0.77);
            vec3 flatBase = roofTone < 0.35
                ? mix(bitumen, concrete, roofTone / 0.35)
                : mix(concrete, gravel, (roofTone - 0.35) / 0.65);
            vec2 rp = vBakedPos + vec2(seed * 37.0, seed * 73.0);
            float px = max(length(fwidth(vBakedPos)), 0.05);
            float stain = (bakedNoise(rp * 0.16) - 0.5) * 0.18;
            float ballast = (bakedNoise(rp * 0.85) - 0.5) * 0.14 * (1.0 - smoothstep(0.6, 2.2, px));
            vec3 weatheredFlat = flatBase * (1.0 + stain + ballast);
            vec3 tileTone = mix(uBakedRoofTile, uBakedRoofTileDark, fract(seed * 5.37)) * (0.92 + 0.12 * roofTone);
            return mix(weatheredFlat, tileTone, tiled * 0.78);
        }
        float course = height / max(sqrt(max(0.0, 1.0 - n.y * n.y)), 0.2) / 0.36;
        float pixel = fwidth(course);
        float joint = smoothstep(0.36, 0.5, abs(fract(course) - 0.5));
        float ribCoord = (abs(n.x) > abs(n.z) ? vBakedPos.y : vBakedPos.x) / 0.24;
        float rib = smoothstep(0.32, 0.5, abs(fract(ribCoord) - 0.5)) * (1.0 - smoothstep(0.25, 0.9, fwidth(ribCoord)));
        vec3 tile = mix(uBakedRoofTile, uBakedRoofTileDark, fract(seed * 5.37));
        return tile * (1.0 - 0.20 * joint * (1.0 - smoothstep(0.3, 1.0, pixel)) - 0.10 * rib);
    }
    if (n.y < -0.35) return uBakedUnderside;

    float pick = fract(seed * 7.31);
    vec3 wall = pick < 0.4 ? uBakedWalls[0]
        : pick < 0.65 ? uBakedWalls[1]
        : pick < 0.85 ? uBakedWalls[2]
        : uBakedWalls[3];
    wall *= 0.94 + 0.10 * fract(seed * 3.17);
    if (vBakedColor.a > 0.5) {
        wall = pow(max(vBakedColor.rgb, vec3(0.0)), vec3(2.2));
    }

    // Subtle plaster grain up close, pre-filtered by pixel footprint so far walls stay clean.
    float grainPx = max(fwidth(vBakedWall.y), fwidth(height));
    float plaster = (bakedNoise(vec2(vBakedWall.y, height) * 1.4 + seed * 31.0) - 0.5) * 0.07 * (1.0 - smoothstep(0.08, 0.45, grainPx));
    wall *= (1.0 + plaster);

    float urban = step(7.5, buildingHeight);
    float plinth = urban * (1.0 - smoothstep(3.0, 3.35, height));
    // Soft ground contact-AO darkening the bottom 1.35 m where walls meet sidewalks/plazas
    float contactAo = mix(0.68, 1.0, smoothstep(0.0, 1.35, height));
    vec3 color = wall * mix(0.76, 1.0, smoothstep(0.0, 3.4, height)) * contactAo;
    color = mix(color, color * vec3(0.84, 0.83, 0.80), plinth * 0.58);
    // Roofline cornice shadow & highlight band
    float belowEave = abs(vBakedWall.w - height);
    color *= mix(0.80, 1.0, smoothstep(0.08, 0.65, belowEave));
    color = mix(color, color * 1.12 + vec3(0.03), bakedBand(belowEave, 0.04, 0.24, max(fwidth(height), 0.02)) * urban * 0.55);

    float along = vBakedWall.y;
    float wallLength = vBakedWall.z;
    float wallTop = vBakedWall.w;
    bool useWorldAlong = wallLength <= 2.2 && wallTop > 2.6;
    if (useWorldAlong) {
        along = abs(n.x) > abs(n.z) ? vBakedPos.y : vBakedPos.x;
        wallLength = 29.0;
    }
    if (buildingHeight > 2.9 && wallLength > 2.2) {
        float storey = buildingHeight > 30.0 ? 2.9 : 3.1;
        float level = height / storey;
        float row = floor(level);
        float aboveFloor = (level - row) * storey;
        float fits = step(0.0, row) * step((row + 0.9) * storey, wallTop + 0.05);
        float bays = max(1.0, floor(wallLength / 2.9 + 0.5));
        float bayWidth = useWorldAlong ? 2.9 : (wallLength / bays);
        float bay = along / bayWidth;
        float fromCentre = (fract(bay) - 0.5) * bayWidth;
        float pixelAlong = fwidth(along);
        float pixelUp = fwidth(height);
        float sharp = 1.0 - smoothstep(0.22, 0.85, max(pixelAlong, pixelUp));

        // Subtle horizontal stringcourse belt between ground floor and upper floors
        float beltMask = bakedBand(abs(height - storey), 0.0, 0.11, max(pixelUp, 0.02)) * urban * sharp;
        color = mix(color, color * 1.10 + vec3(0.02), beltMask * 0.65);

        float shopfront = step(0.42, fract(seed * 13.7)) * urban * (1.0 - step(0.5, row));
        float halfWidth = mix(min(0.62, bayWidth * 0.30), min(1.05, bayWidth * 0.42), shopfront);
        float winLow = mix(0.92, 0.24, shopfront);
        float winHigh = mix(2.36, 2.66, shopfront);
        float glassMask = bakedBand(fromCentre, -halfWidth, halfWidth, pixelAlong)
            * bakedBand(aboveFloor, winLow, winHigh, pixelUp) * fits;
        float frameMask = bakedBand(fromCentre, -halfWidth - 0.09, halfWidth + 0.09, pixelAlong)
            * bakedBand(aboveFloor, winLow - 0.09, winHigh + 0.09, pixelUp) * fits;
        // Classical stone sill below & lintel cap above residential windows
        float sillMask = bakedBand(fromCentre, -halfWidth - 0.14, halfWidth + 0.14, pixelAlong)
            * bakedBand(aboveFloor, winLow - 0.16, winLow - 0.05, pixelUp) * fits * (1.0 - shopfront);
        float lintelMask = bakedBand(fromCentre, -halfWidth - 0.12, halfWidth + 0.12, pixelAlong)
            * bakedBand(aboveFloor, winHigh + 0.06, winHigh + 0.20, pixelUp) * fits * (1.0 - shopfront) * urban;
        // Crisp central mullion & upper transom bar inside glass
        float detailFade = 1.0 - smoothstep(0.06, 0.24, max(pixelAlong, pixelUp));
        float mullionV = bakedBand(fromCentre, -0.028, 0.028, max(pixelAlong, 0.01));
        float mullionH = bakedBand(aboveFloor, mix(1.90, 2.15, shopfront), mix(1.96, 2.21, shopfront), max(pixelUp, 0.01));
        float mullionMask = clamp(mullionV + mullionH, 0.0, 1.0) * glassMask * detailFade;
        // Deep window reveal shadow at top & side of recessed pane
        float revealShadow = smoothstep(winHigh - 0.28, winHigh, aboveFloor) * 0.38
            + smoothstep(halfWidth - 0.12, halfWidth, abs(fromCentre)) * 0.22;

        float chance = bakedHash(vec2(floor(bay) + seed * 91.0, row + seed * 17.0));
        float sunGlint = max(dot(n, normalize(uBakedSunDir)), 0.0) * (1.0 - uBakedNight);
        vec3 glass = mix(uBakedGlass, uBakedGlassBright, clamp(step(0.72, chance) * 0.5 + 0.18 * chance + sunGlint * 0.32, 0.0, 1.0));
        // Subtle sky gradient reflection inside glass panes
        glass *= mix(0.86, 1.12, clamp((aboveFloor - winLow) / max(0.2, winHigh - winLow), 0.0, 1.0));
        glass *= (1.0 - revealShadow * detailFade);

        float litChance = bakedHash(vec2(floor(bay) + seed * 37.0, row + seed * 53.0));
        float lit = shopfront > 0.5 ? step(0.35, litChance) : bakedOccupied(litChance);
        gBakedWindowGlow = glassMask * (1.0 - mullionMask * 0.85) * sharp * lit * (0.65 + 0.35 * litChance) * uBakedNight;

        vec3 trimTone = mix(uBakedFrame, uBakedFrame * 0.38, shopfront * 0.7);
        color = mix(color, uBakedFrame * 1.06, (sillMask + lintelMask * 0.85) * sharp);
        color = mix(color, trimTone, frameMask * sharp * 0.92);
        color = mix(color, glass, glassMask * sharp);
        color = mix(color, trimTone, mullionMask * 0.9);
        // Subtle wrought-iron balcony railing on select upper residential bays
        float hasBalcony = step(0.76, bakedHash(vec2(floor(bay) * 3.1 + seed * 41.0, row + 1.0))) * step(0.5, row) * (1.0 - shopfront) * fits;
        float railBand = bakedBand(fromCentre, -halfWidth - 0.18, halfWidth + 0.18, pixelAlong)
            * bakedBand(aboveFloor, 0.10, 0.92, pixelUp) * hasBalcony * detailFade;
        float railTop = bakedBand(aboveFloor, 0.84, 0.92, max(pixelUp, 0.01));
        float railBar = step(0.68, fract(fromCentre * 8.0));
        color = mix(color, vec3(0.10, 0.11, 0.12), railBand * max(railTop, railBar * 0.75) * 0.85);
        color = mix(color, color * 0.93, (1.0 - sharp) * fits);
    }
    return color;
}
`;

const SURFACE_NOISE_SHADER = `
varying vec2 vSurfXZ;
float surfHash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float surfNoise(vec2 p) {
    vec2 i = floor(p);
    vec2 f = fract(p);
    vec2 u = f * f * (3.0 - 2.0 * f);
    return mix(mix(surfHash(i), surfHash(i + vec2(1.0, 0.0)), u.x),
               mix(surfHash(i + vec2(0.0, 1.0)), surfHash(i + vec2(1.0, 1.0)), u.x), u.y);
}
`;

function createProceduralSurfaceMaterial(hexColor, { grainScale = 0.6, grainStrength = 0.08, polygonOffset = 0, name = 'baked-surface' } = {}) {
    const material = new THREE.MeshLambertMaterial({
        color: hexColor,
        side: THREE.FrontSide,
        polygonOffset: polygonOffset !== 0,
        polygonOffsetFactor: polygonOffset,
        polygonOffsetUnits: polygonOffset,
    });
    material.name = name;
    material.onBeforeCompile = (shader) => {
        shader.uniforms.uGrainScale = { value: grainScale };
        shader.uniforms.uGrainStrength = { value: grainStrength };
        shader.vertexShader = shader.vertexShader
            .replace('#include <common>', '#include <common>\nvarying vec2 vSurfXZ;')
            .replace('#include <begin_vertex>', '#include <begin_vertex>\nvSurfXZ = position.xz;');
        shader.fragmentShader = shader.fragmentShader
            .replace('#include <common>', `#include <common>\nuniform float uGrainScale;\nuniform float uGrainStrength;\n${SURFACE_NOISE_SHADER}`)
            .replace('#include <color_fragment>', `#include <color_fragment>
float surfPx = max(length(fwidth(vSurfXZ)), 0.02);
float surfFade = 1.0 - smoothstep(0.4, 2.5, surfPx);
float surfG = (surfNoise(vSurfXZ * uGrainScale) - 0.5) * 0.6 + (surfNoise(vSurfXZ * (uGrainScale * 4.5)) - 0.5) * 0.4;
diffuseColor.rgb *= (1.0 + surfG * uGrainStrength * surfFade);`);
    };
    material.customProgramCacheKey = () => 'baked-city-surface-v1';
    return material;
}

const LANDMARK_GLASS_FRAGMENT = `
uniform float uBakedNight;
uniform float uBakedPhase;
varying vec4 vLandmarkPane;

float lmHash(vec2 p) {
    return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
}
float lmOccupied(float seed) {
    return step(0.58 + 0.055 * sin(uBakedPhase + seed * 937.0), seed);
}
float landmarkPaneGlow(vec3 viewNormal) {
    vec3 n = abs(viewNormal * mat3(viewMatrix));
    float seed = vLandmarkPane.w;
    if (seed < 0.5 || uBakedNight <= 0.0 || n.y > 0.35) return 0.0;
    vec3 p = vLandmarkPane.xyz;
    float along = n.x > n.z ? p.z : p.x;
    vec2 pixel = fwidth(vec2(along, p.y));
    float sharp = 1.0 - smoothstep(0.35, 1.4, max(pixel.x, pixel.y));
    if (seed > 254.5) return sharp * uBakedNight;
    vec2 pitch = vec2(2.8, 3.15);
    vec2 cell = vec2(along, p.y) / pitch;
    vec2 edge = abs(fract(cell) - 0.5);
    vec2 feather = max(pixel / pitch, vec2(0.001));
    vec2 pane = 1.0 - smoothstep(vec2(0.46, 0.38) - feather, vec2(0.46, 0.38) + feather, edge);
    vec2 offset = vec2(floor(seed + 0.5), n.x > n.z ? 53.0 : 17.0);
    float chance = lmHash(floor(cell) + offset);
    return pane.x * pane.y * sharp * lmOccupied(chance) * (0.65 + 0.35 * chance) * uBakedNight;
}
`;

export function createBakedCityMaterials() {
    const facadeUniforms = {
        uBakedWalls: { value: DEFAULT_PALETTE.walls.map(c => new THREE.Color(c)) },
        uBakedRoofTile: { value: new THREE.Color(DEFAULT_PALETTE.roofTile) },
        uBakedRoofTileDark: { value: new THREE.Color(DEFAULT_PALETTE.roofTileDark) },
        uBakedRoofFlat: { value: new THREE.Color(DEFAULT_PALETTE.roofFlat) },
        uBakedGlass: { value: new THREE.Color(DEFAULT_PALETTE.glass) },
        uBakedGlassBright: { value: new THREE.Color(DEFAULT_PALETTE.glassBright) },
        uBakedFrame: { value: new THREE.Color(DEFAULT_PALETTE.frame) },
        uBakedUnderside: { value: new THREE.Color(DEFAULT_PALETTE.underside) },
        uBakedNight: { value: 0 },
        uBakedPhase: { value: 0 },
        uBakedTime: { value: 0 },
        uBakedSunDir: { value: new THREE.Vector3(0.45, 0.72, 0.52) },
    };

    const building = new THREE.MeshLambertMaterial({ color: 0xffffff });
    building.name = 'BakedCityBuildings';
    building.userData.bakedUniforms = facadeUniforms;
    building.onBeforeCompile = (shader) => {
        Object.assign(shader.uniforms, facadeUniforms);
        shader.vertexShader = shader.vertexShader
            .replace('#include <common>', `#include <common>\n${FACADE_VERTEX_DECL}`)
            .replace('#include <begin_vertex>', `#include <begin_vertex>\n${FACADE_VERTEX_ASSIGN}`);
        shader.fragmentShader = shader.fragmentShader
            .replace('#include <common>', `#include <common>\n${FACADE_FRAGMENT_DECL}`)
            .replace('#include <color_fragment>', '#include <color_fragment>\ndiffuseColor.rgb = bakedCityFacade();')
            .replace('#include <emissivemap_fragment>', '#include <emissivemap_fragment>\ntotalEmissiveRadiance += vec3(1.0, 0.78, 0.42) * gBakedWindowGlow * 1.15;');
    };
    building.customProgramCacheKey = () => 'baked-city-facade-v1';

    const terrainMat = (() => {
        const material = new THREE.MeshLambertMaterial({
            color: 0xffffff,
            side: THREE.FrontSide,
        });
        material.name = 'terrain';
        material.onBeforeCompile = (shader) => {
            shader.vertexShader = shader.vertexShader
                .replace('#include <common>', '#include <common>\nvarying vec2 vSurfXZ;\nvarying float vTerrainUp;')
                .replace('#include <begin_vertex>', '#include <begin_vertex>\nvSurfXZ = position.xz;\nvTerrainUp = normal.y;');
            shader.fragmentShader = shader.fragmentShader
                .replace('#include <common>', `#include <common>\n${SURFACE_NOISE_SHADER}\nvarying float vTerrainUp;`)
                .replace('#include <color_fragment>', `#include <color_fragment>
float surfPx = max(length(fwidth(vSurfXZ)), 0.02);
float surfFade = 1.0 - smoothstep(0.4, 2.5, surfPx);
float surfG = (surfNoise(vSurfXZ * 0.45) - 0.5) * 0.6 + (surfNoise(vSurfXZ * 2.1) - 0.5) * 0.4;
// Subtle fwidth-filtered stone paving joint grid on flat urban ground
vec2 slabUv = vSurfXZ / 0.85;
vec2 slabEdge = abs(fract(slabUv) - 0.5);
float slabPx = max(length(fwidth(slabUv)), 0.01);
float slabFade = 1.0 - smoothstep(0.10, 0.35, slabPx);
float slabJoint = max(smoothstep(0.455, 0.495, slabEdge.x), smoothstep(0.455, 0.495, slabEdge.y)) * slabFade;
float slabTint = (surfHash(floor(slabUv)) - 0.5) * 0.045 * slabFade;
// Flat unmarked urban gaps read as warm stone paving; steep natural slopes shade as vegetated hillsides
float slopeMask = 1.0 - smoothstep(0.86, 0.96, vTerrainUp);
vec3 urbanStone = vec3(0.56, 0.53, 0.48) * (1.0 + slabTint - 0.09 * slabJoint);
vec3 hillGrass = vec3(0.15, 0.25, 0.09);
vec3 cliffRock = vec3(0.28, 0.26, 0.23);
float cliffMask = 1.0 - smoothstep(0.55, 0.78, vTerrainUp);
vec3 baseTone = mix(urbanStone, mix(hillGrass, cliffRock, cliffMask), slopeMask);
diffuseColor.rgb = baseTone * (1.0 + surfG * 0.14 * surfFade);`);
        };
        material.customProgramCacheKey = () => 'baked-city-terrain-v3';
        return material;
    })();

    const sidewalkMat = (() => {
        const material = new THREE.MeshLambertMaterial({
            color: 0xcbc4b8,
            side: THREE.FrontSide,
        });
        material.name = 'sidewalk';
        material.onBeforeCompile = (shader) => {
            shader.vertexShader = shader.vertexShader
                .replace('#include <common>', '#include <common>\nvarying vec2 vSurfXZ;')
                .replace('#include <begin_vertex>', '#include <begin_vertex>\nvSurfXZ = position.xz;');
            shader.fragmentShader = shader.fragmentShader
                .replace('#include <common>', `#include <common>\n${SURFACE_NOISE_SHADER}`)
                .replace('#include <color_fragment>', `#include <color_fragment>
float surfPx = max(length(fwidth(vSurfXZ)), 0.02);
float surfFade = 1.0 - smoothstep(0.4, 2.5, surfPx);
float surfG = (surfNoise(vSurfXZ * 1.1) - 0.5) * 0.6 + (surfNoise(vSurfXZ * 4.5) - 0.5) * 0.4;
vec2 slabUv = vSurfXZ / 0.78;
vec2 slabEdge = abs(fract(slabUv) - 0.5);
float slabPx = max(length(fwidth(slabUv)), 0.01);
float slabFade = 1.0 - smoothstep(0.10, 0.35, slabPx);
float slabJoint = max(smoothstep(0.455, 0.495, slabEdge.x), smoothstep(0.455, 0.495, slabEdge.y)) * slabFade;
float slabTint = (surfHash(floor(slabUv)) - 0.5) * 0.055 * slabFade;
diffuseColor.rgb *= (1.0 + surfG * 0.11 * surfFade + slabTint - 0.11 * slabJoint);`);
        };
        material.customProgramCacheKey = () => 'baked-city-sidewalk-v2';
        return material;
    })();

    const greeneryMat = (() => {
        const material = new THREE.MeshLambertMaterial({
            color: 0xffffff,
            side: THREE.FrontSide,
        });
        material.name = 'greenery';
        material.onBeforeCompile = (shader) => {
            shader.vertexShader = shader.vertexShader
                .replace('#include <common>', '#include <common>\nvarying vec2 vSurfXZ;')
                .replace('#include <begin_vertex>', '#include <begin_vertex>\nvSurfXZ = position.xz;');
            shader.fragmentShader = shader.fragmentShader
                .replace('#include <common>', `#include <common>\n${SURFACE_NOISE_SHADER}`)
                .replace('#include <color_fragment>', `#include <color_fragment>
float surfPx = max(length(fwidth(vSurfXZ)), 0.02);
float surfFade = 1.0 - smoothstep(0.5, 3.0, surfPx);
float patchN = surfNoise(vSurfXZ * 0.09);
float bladeN = (surfNoise(vSurfXZ * 1.4) - 0.5) * 0.6 + (surfNoise(vSurfXZ * 4.2) - 0.5) * 0.4;
vec3 meadowA = vec3(0.145, 0.255, 0.095);
vec3 meadowB = vec3(0.205, 0.305, 0.115);
diffuseColor.rgb = mix(meadowA, meadowB, patchN) * (1.0 + bladeN * 0.18 * surfFade);`);
        };
        material.customProgramCacheKey = () => 'baked-city-greenery-v2';
        return material;
    })();

    const curbMat = (() => {
        const material = new THREE.MeshLambertMaterial({
            color: 0xd6d0c6,
            side: THREE.FrontSide,
        });
        material.name = 'curb';
        material.onBeforeCompile = (shader) => {
            shader.vertexShader = shader.vertexShader
                .replace('#include <common>', '#include <common>\nvarying vec2 vSurfXZ;\nvarying float vCurbUp;')
                .replace('#include <begin_vertex>', '#include <begin_vertex>\nvSurfXZ = position.xz;\nvCurbUp = normal.y;');
            shader.fragmentShader = shader.fragmentShader
                .replace('#include <common>', `#include <common>\n${SURFACE_NOISE_SHADER}\nvarying float vCurbUp;`)
                .replace('#include <color_fragment>', `#include <color_fragment>
float surfPx = max(length(fwidth(vSurfXZ)), 0.02);
float surfFade = 1.0 - smoothstep(0.3, 1.8, surfPx);
float joint = smoothstep(0.45, 0.495, abs(fract((vSurfXZ.x + vSurfXZ.y) * 0.95) - 0.5)) * surfFade;
float grain = (surfNoise(vSurfXZ * 2.2) - 0.5) * 0.12 * surfFade;
// Vertical curb riser reads slightly darker/weathered than top granite cap for crisp street/sidewalk separation
float faceShade = mix(0.72, 1.0, smoothstep(0.2, 0.8, vCurbUp));
diffuseColor.rgb *= faceShade * (1.0 + grain - 0.16 * joint);`);
        };
        material.customProgramCacheKey = () => 'baked-city-curb-v2';
        return material;
    })();

    const tramBedMat = (() => {
        const material = new THREE.MeshLambertMaterial({
            color: 0xffffff,
            side: THREE.FrontSide,
            polygonOffset: true,
            polygonOffsetFactor: -1,
            polygonOffsetUnits: -1,
        });
        material.name = 'tramBed';
        material.onBeforeCompile = (shader) => {
            shader.vertexShader = shader.vertexShader
                .replace('#include <common>', '#include <common>\nvarying vec2 vTrackUv;')
                .replace('#include <begin_vertex>', '#include <begin_vertex>\nvTrackUv = uv;');
            shader.fragmentShader = shader.fragmentShader
                .replace('#include <common>', `#include <common>\n${SURFACE_NOISE_SHADER}\nvarying vec2 vTrackUv;`)
                .replace('#include <color_fragment>', `#include <color_fragment>
// Rail-aligned European cool-grey tramway pavers (u = metres along track, v = metres across)
vec2 cellSize = vec2(0.32, 0.16);
float rowIdx = floor(vTrackUv.y / cellSize.y);
float stagger = mod(rowIdx, 2.0) * 0.5;
vec2 pUv = vec2(vTrackUv.x / cellSize.x + stagger, vTrackUv.y / cellSize.y);
vec2 pEdge = abs(fract(pUv) - 0.5);
float px = max(length(fwidth(pUv)), 0.015);
float detailFade = 1.0 - smoothstep(0.14, 0.45, px);
float mortar = max(smoothstep(0.43, 0.49, pEdge.x), smoothstep(0.41, 0.49, pEdge.y)) * detailFade;
float stoneSeed = surfHash(floor(pUv));
float grain = (surfNoise(vTrackUv * 4.0) - 0.5) * 0.08 * detailFade;
// Cool mid-grey worn granite/concrete tramway setts with darker mortar & rail-flange shadow
vec3 paver = mix(vec3(0.24, 0.255, 0.275), vec3(0.34, 0.355, 0.375), stoneSeed);
paver = mix(paver, vec3(0.13, 0.14, 0.155), mortar * 0.82);
// Subtle longitudinal wear/flange darkening right beside each rail (+/-0.50 m)
float railDist = min(abs(vTrackUv.y - 0.50), abs(vTrackUv.y + 0.50));
float flangeShade = 1.0 - 0.22 * (1.0 - smoothstep(0.03, 0.14, railDist));
diffuseColor.rgb = paver * flangeShade * (1.0 + grain);`);
        };
        material.customProgramCacheKey = () => 'baked-city-trambed-v1';
        return material;
    })();

    const surfaces = {
        terrain: terrainMat,
        asphalt: createProceduralSurfaceMaterial(0x41444a, { grainScale: 0.9, grainStrength: 0.18, polygonOffset: 0, name: 'asphalt' }),
        sidewalk: sidewalkMat,
        footpath: createProceduralSurfaceMaterial(0xc8bda9, { grainScale: 1.5, grainStrength: 0.18, polygonOffset: 0, name: 'footpath' }),
        cycleway: createProceduralSurfaceMaterial(0x9b544c, { grainScale: 1.0, grainStrength: 0.12, polygonOffset: 0, name: 'cycleway' }),
        greenery: greeneryMat,
        hedge: createProceduralSurfaceMaterial(0x3f6b36, { grainScale: 2.2, grainStrength: 0.22, polygonOffset: 0, name: 'hedge' }),
        water: (() => {
            const mat = new THREE.MeshStandardMaterial({
                color: 0x3b7299,
                roughness: 0.18,
                metalness: 0.25,
            });
            mat.name = 'water';
            mat.onBeforeCompile = (shader) => {
                shader.uniforms.uBakedTime = facadeUniforms.uBakedTime;
                shader.uniforms.uBakedNight = facadeUniforms.uBakedNight;
                shader.vertexShader = shader.vertexShader
                    .replace('#include <common>', '#include <common>\nvarying vec2 vWaterXZ;')
                    .replace('#include <begin_vertex>', '#include <begin_vertex>\nvWaterXZ = position.xz;');
                shader.fragmentShader = shader.fragmentShader
                    .replace('#include <common>', `#include <common>\nuniform float uBakedTime;\nuniform float uBakedNight;\nvarying vec2 vWaterXZ;`)
                    .replace('#include <color_fragment>', `#include <color_fragment>
float w1 = sin(vWaterXZ.x * 0.45 + uBakedTime * 1.4) * cos(vWaterXZ.y * 0.38 - uBakedTime * 1.1);
float w2 = sin((vWaterXZ.x + vWaterXZ.y) * 0.95 - uBakedTime * 2.1);
float ripple = w1 * 0.6 + w2 * 0.4;
float sparkle = smoothstep(0.68, 0.96, ripple) * (1.0 - uBakedNight * 0.65);
diffuseColor.rgb = mix(diffuseColor.rgb, diffuseColor.rgb * 0.48, uBakedNight * 0.65);
diffuseColor.rgb *= (0.94 + 0.12 * ripple);
diffuseColor.rgb += vec3(0.35, 0.45, 0.52) * sparkle * 0.55;`);
            };
            mat.customProgramCacheKey = () => 'baked-city-water-v1';
            return mat;
        })(),
        rail: createProceduralSurfaceMaterial(0x7c7872, { grainScale: 1.8, grainStrength: 0.22, polygonOffset: 0, name: 'rail' }),
        tramBed: tramBedMat,
        curb: curbMat,
        platform: createProceduralSurfaceMaterial(0xbeb9b0, { grainScale: 1.3, grainStrength: 0.12, polygonOffset: 0, name: 'platform' }),
        tactileStrip: new THREE.MeshLambertMaterial({
            color: 0xe6c235,
            polygonOffset: true,
            polygonOffsetFactor: -4,
            polygonOffsetUnits: -4,
        }),
        roadMarking: new THREE.MeshLambertMaterial({
            color: 0xeeece4,
            polygonOffset: true,
            polygonOffsetFactor: -4,
            polygonOffsetUnits: -4,
        }),
        railSteel: new THREE.MeshLambertMaterial({
            color: 0x5f646b,
            polygonOffset: true,
            polygonOffsetFactor: -4,
            polygonOffsetUnits: -4,
        }),
        catenaryWire: new THREE.MeshLambertMaterial({
            color: 0x2b3036,
            side: THREE.DoubleSide,
        }),
        passage: createProceduralSurfaceMaterial(0x7e766b, { grainScale: 1.8, grainStrength: 0.14, polygonOffset: 0, name: 'passage' }),
        bridgeDeck: createProceduralSurfaceMaterial(0x4b4e54, { grainScale: 1.0, grainStrength: 0.15, polygonOffset: -2, name: 'bridgeDeck' }),
        bridgeStructure: createProceduralSurfaceMaterial(0xa8a39a, { grainScale: 1.1, grainStrength: 0.14, polygonOffset: 0, name: 'bridgeStructure' }),
    };
    surfaces.passage.side = THREE.DoubleSide;
    surfaces.tactileStrip.name = 'BakedSurface:tactileStrip';
    surfaces.roadMarking.name = 'BakedSurface:roadMarking';
    surfaces.railSteel.name = 'BakedSurface:railSteel';
    surfaces.catenaryWire.name = 'BakedSurface:catenaryWire';

    const treeBarkTex = createProceduralBarkTexture();
    const broadleafSprigTex = createProceduralBroadleafTexture();
    const coniferBoughTex = createProceduralConiferTexture();

    const treeTrunk = new THREE.MeshLambertMaterial({
        color: 0xffffff,
        map: treeBarkTex,
        vertexColors: true,
    });
    treeTrunk.name = 'BakedCityTreeTrunk';

    const makeFoliageMaterial = (name, map, alphaTest, swayAmp, cacheKey) => {
        const mat = new THREE.MeshLambertMaterial({
            color: 0xffffff,
            map,
            vertexColors: true,
            alphaTest,
            side: THREE.DoubleSide,
        });
        mat.name = name;
        mat.onBeforeCompile = (shader) => {
            shader.uniforms.uBakedTime = facadeUniforms.uBakedTime;
            shader.uniforms.uBakedSunDir = facadeUniforms.uBakedSunDir;
            shader.uniforms.uBakedNight = facadeUniforms.uBakedNight;
            shader.vertexShader = shader.vertexShader
                .replace(
                    '#include <common>',
                    '#include <common>\nuniform float uBakedTime;\nvarying vec3 vLeafWorldPos;',
                )
                .replace(
                    '#include <begin_vertex>',
                    `#include <begin_vertex>
                    vec3 instOrigin = vec3(0.0);
                    #ifdef USE_INSTANCING
                        instOrigin = instanceMatrix[3].xyz;
                    #endif
                    float windPhase = uBakedTime * 1.45 + instOrigin.x * 0.13 + instOrigin.z * 0.17 + position.x * 2.1 + position.z * 1.9;
                    float crownFlex = clamp(position.y + 0.55, 0.0, 1.6);
                    transformed.x += sin(windPhase) * ${swayAmp.toFixed(4)} * crownFlex;
                    transformed.z += cos(windPhase * 0.83 + 1.1) * ${(swayAmp * 0.78).toFixed(4)} * crownFlex;`,
                )
                .replace(
                    '#include <worldpos_vertex>',
                    `#include <worldpos_vertex>
                    vLeafWorldPos = (modelMatrix * vec4(transformed, 1.0)).xyz;
                    #ifdef USE_INSTANCING
                        vLeafWorldPos = (modelMatrix * instanceMatrix * vec4(transformed, 1.0)).xyz;
                    #endif`,
                );
            shader.fragmentShader = shader.fragmentShader
                .replace(
                    '#include <common>',
                    '#include <common>\nuniform vec3 uBakedSunDir;\nuniform float uBakedNight;\nvarying vec3 vLeafWorldPos;',
                )
                .replace(
                    '#include <dithering_fragment>',
                    `vec3 leafViewDir = normalize(cameraPosition - vLeafWorldPos);
                    vec3 leafSun = normalize(uBakedSunDir);
                    float sunElev = smoothstep(0.04, 0.35, leafSun.y) * (1.0 - uBakedNight);
                    float backLit = pow(max(dot(-leafViewDir, leafSun), 0.0), 3.0) * sunElev;
                    gl_FragColor.rgb += diffuseColor.rgb * vec3(0.46, 0.52, 0.14) * backLit * 0.55;
                    #include <dithering_fragment>`,
                );
        };
        mat.customProgramCacheKey = () => cacheKey;
        return mat;
    };

    const treeCrown = makeFoliageMaterial('BakedCityTreeCrown', broadleafSprigTex, 0.42, 0.022, 'baked-tree-broadleaf-v1');
    const treeConifer = makeFoliageMaterial('BakedCityTreeConifer', coniferBoughTex, 0.40, 0.014, 'baked-tree-conifer-v1');

    const lampPole = new THREE.MeshLambertMaterial({ color: 0x3a3f46 });
    lampPole.name = 'BakedLampPole';

    // Lamp bulb + soft halo synced to uBakedNight — zero real-time point lights.
    const lampBulb = new THREE.MeshLambertMaterial({ color: 0xfff3d6 });
    lampBulb.name = 'BakedLampBulb';
    lampBulb.onBeforeCompile = (shader) => {
        shader.uniforms.uBakedNight = facadeUniforms.uBakedNight;
        shader.fragmentShader = shader.fragmentShader
            .replace('#include <common>', '#include <common>\nuniform float uBakedNight;')
            .replace('#include <emissivemap_fragment>', '#include <emissivemap_fragment>\ntotalEmissiveRadiance += vec3(1.0, 0.84, 0.52) * (0.15 + 1.85 * uBakedNight);');
    };
    lampBulb.customProgramCacheKey = () => 'baked-lamp-bulb-v1';

    // Soft additive night glow pool on the ground under each streetlamp (zero lights, 1 instanced draw/tile).
    const lampHalo = new THREE.ShaderMaterial({
        transparent: true,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
        uniforms: {
            uBakedNight: facadeUniforms.uBakedNight,
        },
        vertexShader: `
            varying vec2 vUv;
            void main() {
                vUv = uv;
                vec4 worldPos = vec4(position, 1.0);
                #ifdef USE_INSTANCING
                    worldPos = instanceMatrix * worldPos;
                #endif
                gl_Position = projectionMatrix * modelViewMatrix * worldPos;
            }
        `,
        fragmentShader: `
            uniform float uBakedNight;
            varying vec2 vUv;
            void main() {
                if (uBakedNight <= 0.01) discard;
                float d = length((vUv - 0.5) * 2.0);
                if (d >= 1.0) discard;
                float falloff = pow(1.0 - d, 2.2);
                gl_FragColor = vec4(1.0, 0.78, 0.42, falloff * 0.28 * uBakedNight);
            }
        `,
    });
    lampHalo.name = 'BakedLampHalo';

    const propOpaque = new THREE.MeshLambertMaterial({ vertexColors: true });
    propOpaque.name = 'BakedPropOpaque';

    const propGlass = new THREE.MeshLambertMaterial({
        color: 0x9ab8cc,
        transparent: true,
        opacity: 0.42,
        depthWrite: false,
        side: THREE.DoubleSide,
    });
    propGlass.name = 'BakedPropGlass';

    const landmarkOpaque = new THREE.MeshLambertMaterial({
        vertexColors: true,
        flatShading: true,
        side: THREE.DoubleSide,
    });
    landmarkOpaque.name = 'BakedLandmarkOpaque';

    const landmarkGlazed = new THREE.MeshLambertMaterial({
        vertexColors: true,
        flatShading: true,
        side: THREE.DoubleSide,
    });
    landmarkGlazed.name = 'BakedLandmarkGlazed';
    landmarkGlazed.onBeforeCompile = (shader) => {
        shader.uniforms.uBakedNight = facadeUniforms.uBakedNight;
        shader.uniforms.uBakedPhase = facadeUniforms.uBakedPhase;
        shader.vertexShader = shader.vertexShader
            .replace('#include <common>', '#include <common>\nattribute float aBakedGlass;\nvarying vec4 vLandmarkPane;')
            .replace('#include <begin_vertex>', '#include <begin_vertex>\nvLandmarkPane = vec4(position, aBakedGlass);');
        shader.fragmentShader = shader.fragmentShader
            .replace('#include <common>', `#include <common>\n${LANDMARK_GLASS_FRAGMENT}`)
            .replace('#include <emissivemap_fragment>', '#include <emissivemap_fragment>\ntotalEmissiveRadiance += vec3(1.0, 0.78, 0.42) * landmarkPaneGlow(normal) * 1.15;');
    };
    landmarkGlazed.customProgramCacheKey = () => 'baked-landmark-glass-v1';

    return {
        building,
        surfaces,
        treeTrunk,
        treeCrown,
        treeConifer,
        lampPole,
        lampBulb,
        lampHalo,
        propOpaque,
        propGlass,
        landmarkOpaque,
        landmarkGlazed,
        facadeUniforms,
        dispose() {
            building.dispose();
            treeTrunk.dispose();
            treeCrown.dispose();
            treeConifer.dispose();
            treeBarkTex?.dispose();
            broadleafSprigTex?.dispose();
            coniferBoughTex?.dispose();
            lampPole.dispose();
            lampBulb.dispose();
            lampHalo.dispose();
            propOpaque.dispose();
            propGlass.dispose();
            landmarkOpaque.dispose();
            landmarkGlazed.dispose();
            for (const mat of Object.values(surfaces)) mat.dispose();
        },
    };
}

function makeSeededRng(seed) {
    let s = seed >>> 0;
    return () => {
        s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
        return s / 4294967296;
    };
}

function createProceduralBarkTexture() {
    if (typeof document === 'undefined') return null;
    const size = 256;
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;

    const rng = makeSeededRng(42019);
    // Warm grey-brown neutral bark base (tinted per instance)
    ctx.fillStyle = '#9a8978';
    ctx.fillRect(0, 0, size, size);

    // Subtle vertical tonal bands
    for (let i = 0; i < 42; i += 1) {
        const x = rng() * size;
        const w = 4 + rng() * 14;
        const lum = 110 + Math.floor(rng() * 60);
        ctx.fillStyle = `rgba(${lum}, ${Math.floor(lum * 0.88)}, ${Math.floor(lum * 0.76)}, 0.22)`;
        ctx.fillRect(x, 0, w, size);
        if (x + w > size) ctx.fillRect(x - size, 0, w, size);
    }

    // Interlocking vertical bark fissures + sunlit ridge edges (tileable vertically & horizontally)
    for (let i = 0; i < 95; i += 1) {
        const baseX = rng() * size;
        const startY = rng() * size;
        const len = 36 + rng() * 110;
        const thick = 1.4 + rng() * 3.2;
        const sway = (rng() - 0.5) * 10;
        const drawCrack = (ox, oy) => {
            ctx.beginPath();
            ctx.moveTo(baseX + ox, startY + oy);
            ctx.bezierCurveTo(
                baseX + ox + sway * 0.6, startY + oy + len * 0.33,
                baseX + ox - sway * 0.4, startY + oy + len * 0.68,
                baseX + ox + sway * 0.2, startY + oy + len,
            );
            ctx.stroke();
        };
        // Dark deep furrow
        ctx.strokeStyle = `rgba(34, 24, 17, ${(0.42 + rng() * 0.34).toFixed(2)})`;
        ctx.lineWidth = thick;
        ctx.lineCap = 'round';
        for (const oy of [-size, 0, size]) {
            for (const ox of [-size, 0, size]) drawCrack(ox, oy);
        }
        // Bright bark ridge beside the furrow
        ctx.strokeStyle = `rgba(205, 190, 172, ${(0.22 + rng() * 0.20).toFixed(2)})`;
        ctx.lineWidth = Math.max(1, thick * 0.6);
        for (const oy of [-size, 0, size]) {
            for (const ox of [-size, 0, size]) drawCrack(ox + thick * 0.85, oy);
        }
    }

    // Horizontal lenticels / cross-cracks & subtle mossy lichen flecks
    for (let i = 0; i < 140; i += 1) {
        const x = rng() * size;
        const y = rng() * size;
        const w = 3 + rng() * 10;
        ctx.fillStyle = rng() < 0.72
            ? `rgba(42, 32, 24, ${(0.18 + rng() * 0.22).toFixed(2)})`
            : `rgba(116, 134, 96, ${(0.14 + rng() * 0.16).toFixed(2)})`;
        ctx.fillRect(x, y, w, 1.2 + rng() * 1.4);
    }

    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.wrapS = THREE.RepeatWrapping;
    tex.wrapT = THREE.RepeatWrapping;
    tex.anisotropy = 4;
    tex.needsUpdate = true;
    return tex;
}

function createProceduralBroadleafTexture() {
    if (typeof document === 'undefined') return null;
    const size = 512;
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;

    ctx.clearRect(0, 0, size, size);
    const rng = makeSeededRng(88421);
    const cx = size * 0.5;
    const cy = size * 0.5;

    // 1. Delicate woody twig skeleton radiating from center with side branchlets
    ctx.strokeStyle = '#5c4938';
    ctx.lineCap = 'round';
    for (let i = 0; i < 12; i += 1) {
        const a = (i / 12) * Math.PI * 2 + (rng() - 0.5) * 0.28;
        const len = size * (0.28 + rng() * 0.14);
        const mx = cx + Math.cos(a + 0.14) * len * 0.52;
        const my = cy + Math.sin(a + 0.14) * len * 0.52;
        const ex = cx + Math.cos(a) * len;
        const ey = cy + Math.sin(a) * len;
        ctx.lineWidth = 3.2;
        ctx.beginPath();
        ctx.moveTo(cx, cy);
        ctx.quadraticCurveTo(mx, my, ex, ey);
        ctx.stroke();
        // Fine forked side twig
        const sideAng = a + (i % 2 === 0 ? 0.55 : -0.55);
        ctx.lineWidth = 1.9;
        ctx.beginPath();
        ctx.moveTo(mx, my);
        ctx.lineTo(mx + Math.cos(sideAng) * len * 0.42, my + Math.sin(sideAng) * len * 0.42);
        ctx.stroke();
    }

    // 2. Draw ~210 realistic fine-scale overlapping ovate/pointed leaves in 3 depth layers
    // Sized like real European linden/maple/plane foliage up close (not oversized leaves).
    const drawLeaf = (x, y, angle, len, wid, fillA, fillB, veinCol) => {
        ctx.save();
        ctx.translate(x, y);
        ctx.rotate(angle);
        // Fine petiole stem
        ctx.strokeStyle = '#6c5a44';
        ctx.lineWidth = 1.3;
        ctx.beginPath();
        ctx.moveTo(-len * 0.14, 0);
        ctx.lineTo(len * 0.08, 0);
        ctx.stroke();

        // Pointed ovate leaf silhouette
        const grad = ctx.createLinearGradient(0, -wid * 0.5, len, wid * 0.5);
        grad.addColorStop(0, fillA);
        grad.addColorStop(1, fillB);
        ctx.fillStyle = grad;
        ctx.beginPath();
        ctx.moveTo(0, 0);
        ctx.bezierCurveTo(len * 0.24, -wid * 0.86, len * 0.72, -wid * 0.72, len, 0);
        ctx.bezierCurveTo(len * 0.72, wid * 0.72, len * 0.24, wid * 0.86, 0, 0);
        ctx.closePath();
        ctx.fill();

        // Subtle soft edge separation (avoids heavy cartoon outlines)
        ctx.strokeStyle = 'rgba(42, 60, 38, 0.18)';
        ctx.lineWidth = 0.9;
        ctx.stroke();

        // Crisp midrib + 2 delicate lateral vein pairs
        ctx.strokeStyle = veinCol;
        ctx.lineWidth = 1.0;
        ctx.beginPath();
        ctx.moveTo(len * 0.08, 0);
        ctx.lineTo(len * 0.88, 0);
        ctx.stroke();

        ctx.lineWidth = 0.65;
        for (let v = 1; v <= 2; v += 1) {
            const vx = len * (0.28 + v * 0.22);
            const vy = wid * (0.42 - v * 0.08);
            ctx.beginPath();
            ctx.moveTo(vx, 0);
            ctx.lineTo(vx + len * 0.14, -vy);
            ctx.moveTo(vx, 0);
            ctx.lineTo(vx + len * 0.14, vy);
            ctx.stroke();
        }
        ctx.restore();
    };

    const layers = [
        { count: 74, rMin: 0.03, rMax: 0.39, lenMin: 30, lenMax: 48, a: '#7b8e73', b: '#96aa8a', vein: 'rgba(186, 208, 170, 0.32)' },
        { count: 78, rMin: 0.05, rMax: 0.41, lenMin: 25, lenMax: 42, a: '#a2b895', b: '#c4d8b5', vein: 'rgba(220, 238, 200, 0.38)' },
        { count: 64, rMin: 0.02, rMax: 0.38, lenMin: 21, lenMax: 36, a: '#c6dbb6', b: '#eaf5de', vein: 'rgba(246, 253, 236, 0.46)' },
    ];
    for (const layer of layers) {
        for (let i = 0; i < layer.count; i += 1) {
            const ang = (i / layer.count) * Math.PI * 2 + (rng() - 0.5) * 0.45;
            const rad = size * (layer.rMin + Math.pow(rng(), 0.72) * (layer.rMax - layer.rMin));
            const x = cx + Math.cos(ang) * rad;
            const y = cy + Math.sin(ang) * rad;
            const leafAng = ang + (rng() - 0.5) * 1.25;
            const len = layer.lenMin + rng() * (layer.lenMax - layer.lenMin);
            const wid = len * (0.46 + rng() * 0.18);
            const tipX = x + Math.cos(leafAng) * len;
            const tipY = y + Math.sin(leafAng) * len;
            if (tipX < 8 || tipX > size - 8 || tipY < 8 || tipY > size - 8) continue;
            drawLeaf(x, y, leafAng, len, wid, layer.a, layer.b, layer.vein);
        }
    }

    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.wrapS = THREE.ClampToEdgeWrapping;
    tex.wrapT = THREE.ClampToEdgeWrapping;
    tex.anisotropy = 4;
    tex.needsUpdate = true;
    return tex;
}

function createProceduralConiferTexture() {
    if (typeof document === 'undefined') return null;
    const size = 512;
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;

    ctx.clearRect(0, 0, size, size);
    const rng = makeSeededRng(65317);

    // Draw a spruce/pine bough rooted at bottom-center (uv.y=0 in Three.js -> canvas bottom)
    // fanning upward toward the outer tip (canvas top).
    const drawNeedleShoot = (x0, y0, x1, y1, needleLen, density, baseShade) => {
        const dx = x1 - x0;
        const dy = y1 - y0;
        const shootLen = Math.hypot(dx, dy);
        if (shootLen < 4) return;
        const ang = Math.atan2(dy, dx);

        // Woody stem
        ctx.strokeStyle = '#5a4330';
        ctx.lineWidth = Math.max(2.2, needleLen * 0.11);
        ctx.lineCap = 'round';
        ctx.beginPath();
        ctx.moveTo(x0, y0);
        ctx.lineTo(x1, y1);
        ctx.stroke();

        // Crisp needles radiating along both sides of the shoot
        const steps = Math.max(8, Math.floor(shootLen / density));
        for (let i = 0; i <= steps; i += 1) {
            const t = i / steps;
            const sx = x0 + dx * t;
            const sy = y0 + dy * t;
            const taper = 1.0 - t * 0.42;
            const nLen = needleLen * taper * (0.78 + rng() * 0.36);
            for (const side of [-1, 1]) {
                const spread = side * (0.48 + rng() * 0.34);
                const na = ang + spread;
                const nx = sx + Math.cos(na) * nLen;
                const ny = sy + Math.sin(na) * nLen;
                const gVal = Math.min(242, Math.floor((baseShade + t * 38 + rng() * 24)));
                const rVal = Math.floor(gVal * 0.78);
                const bVal = Math.floor(gVal * 0.76);
                ctx.strokeStyle = `rgb(${rVal},${gVal},${bVal})`;
                ctx.lineWidth = 2.6 + rng() * 1.4;
                ctx.beginPath();
                ctx.moveTo(sx, sy);
                ctx.lineTo(nx, ny);
                ctx.stroke();
            }
        }
    };

    // Main central spine from bottom (256, 492) to top tip (256, 28)
    const rootX = size * 0.5;
    const rootY = size * 0.96;
    const tipY = size * 0.06;

    // 2 passes: deeper shaded back shoots + brighter front shoots
    for (let pass = 0; pass < 2; pass += 1) {
        const shade = pass === 0 ? 128 : 172;
        const pairs = 7;
        for (let i = 0; i < pairs; i += 1) {
            const t = (i + 0.4) / pairs;
            const sy = rootY - t * (rootY - tipY - 36);
            const span = size * (0.40 * (1.0 - t * 0.72));
            for (const side of [-1, 1]) {
                const jitter = (rng() - 0.5) * 18;
                const ex = rootX + side * span + jitter;
                const ey = sy - span * (0.42 + rng() * 0.16);
                drawNeedleShoot(rootX, sy, ex, ey, 34 * (1 - t * 0.35), 4.8, shade);
                // Secondary sub-shoot off lower lateral branches
                if (t < 0.65) {
                    const mx = (rootX + ex) * 0.55;
                    const my = (sy + ey) * 0.55;
                    drawNeedleShoot(mx, my, mx + side * span * 0.32, my - span * 0.32, 24, 5.2, shade + 10);
                }
            }
        }
        drawNeedleShoot(rootX, rootY, rootX, tipY, 38, 4.4, shade + 14);
    }

    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.wrapS = THREE.ClampToEdgeWrapping;
    tex.wrapT = THREE.ClampToEdgeWrapping;
    tex.anisotropy = 4;
    tex.needsUpdate = true;
    return tex;
}
