// Shared GPU procedural materials for baked city tiles: zero CPU canvas atlases,
// one procedural facade shader for all buildings, and lightweight surface shaders.

import * as THREE from 'three';
import {
    FACADE_ACCENTS,
    FACADE_FRAGMENT_DECL,
    FACADE_FRAMES,
    FACADE_PALETTES,
    FACADE_VERTEX_ASSIGN,
    FACADE_VERTEX_DECL,
} from './baked-facade-shader.js';
import {
    sampleWaterSurfacePattern,
    WATER_MATERIAL_PROFILES,
    WATER_TILE_M,
} from '../world/water-material.js';
import { applyBakedProjectSurfaceCutout } from './baked-project-cutout.js';
import { PAVEMENT_ASPHALT, squarePavingShader, WORN_ASPHALT, YARD_ASPHALT } from './baked-ground-paving.js';
import { CLAY, MODEL_ROOF, ROOF_COVER } from './baked-roof-cover.js';
import { bindRenderOriginShader } from './render-origin.js';

const DEFAULT_PALETTE = Object.freeze({
    roofTile: 0xa64e36,
    roofTileDark: 0x7e3724,
    roofFlat: 0xa8a7a3,
    underside: 0x6a6762,
});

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

// The trees sway and light up with the same clock and sun as the city; whoever runs the sky sets these.
export const TREE_LIGHT_UNIFORMS = {
    uBakedNight: { value: 0 },
    uBakedTime: { value: 0 },
    uBakedSunDir: { value: new THREE.Vector3(0.45, 0.72, 0.52) },
};

export function createTreeMaterials() {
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
            shader.uniforms.uBakedTime = TREE_LIGHT_UNIFORMS.uBakedTime;
            shader.uniforms.uBakedSunDir = TREE_LIGHT_UNIFORMS.uBakedSunDir;
            shader.uniforms.uBakedNight = TREE_LIGHT_UNIFORMS.uBakedNight;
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

    // Ultra-fast opaque single-sided far-LOD tree materials (no alphaTest discard, no DoubleSide,
    // full early-Z on distant tiles > ~250 m where individual leaves are sub-pixel).
    const treeCrownFar = new THREE.MeshLambertMaterial({
        color: 0xffffff,
        vertexColors: true,
        side: THREE.FrontSide,
    });
    treeCrownFar.name = 'BakedCityTreeCrownFar';
    const treeTrunkFar = new THREE.MeshLambertMaterial({
        color: 0xffffff,
        vertexColors: true,
        side: THREE.FrontSide,
    });
    treeTrunkFar.name = 'BakedCityTreeTrunkFar';
    return {
        treeTrunk,
        treeCrown,
        treeConifer,
        treeTrunkFar,
        treeCrownFar,
        all: [treeTrunk, treeCrown, treeConifer, treeTrunkFar, treeCrownFar],
        textures: [treeBarkTex, broadleafSprigTex, coniferBoughTex].filter(Boolean),
    };
}

// pavedSquare: { layout (locations.js), at: { x, z } in the scene } of the one square whose stone was surveyed, or null.
export function createBakedCityMaterials({ facadeTheme = null, pavedSquare = null } = {}) {
    const palette = facadeTheme?.stoneFacade ? FACADE_PALETTES.stone : FACADE_PALETTES.continental;
    const colors = list => ({ value: list.map(hex => new THREE.Color(hex)) });
    const facadeUniforms = {
        ...TREE_LIGHT_UNIFORMS,
        uBakedWalls: colors(palette.walls),
        uBakedShutters: colors(palette.shutters),
        uBakedAccents: colors(FACADE_ACCENTS),
        uBakedFrames: colors(FACADE_FRAMES),
        uBakedRoofTile: { value: new THREE.Color(facadeTheme?.roofTile ?? DEFAULT_PALETTE.roofTile) },
        uBakedRoofTileDark: { value: new THREE.Color(facadeTheme?.roofTileDark ?? DEFAULT_PALETTE.roofTileDark) },
        uBakedRoofFlat: { value: new THREE.Color(facadeTheme?.roofFlat ?? DEFAULT_PALETTE.roofFlat) },
        uBakedUnderside: { value: new THREE.Color(DEFAULT_PALETTE.underside) },
        uBakedStoneMix: { value: facadeTheme?.stoneFacade ? 1.0 : 0.0 },
        uBakedPhase: { value: 0 },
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
            .replace('#include <emissivemap_fragment>', '#include <emissivemap_fragment>\ntotalEmissiveRadiance += gBakedWindowGlow * 1.15;');
    };
    building.customProgramCacheKey = () => 'baked-city-facade-v4';

    const asphaltTex = createProceduralAsphaltTexture();
    // What people walk on. A town built of stone is paved with it; elsewhere it is asphalt, except on a surveyed square.
    const stonePaved = facadeTheme?.stoneFacade === true;
    const makeWalkedMaterial = (name, { stone, asphalt, declare = '', vertex = '', around = 'colour' }) => {
        const material = new THREE.MeshLambertMaterial({ color: 0xffffff, side: THREE.FrontSide });
        material.name = name;
        material.onBeforeCompile = (shader) => {
            bindRenderOriginShader(shader);
            if (!stonePaved) shader.uniforms.uAsphaltMap = { value: asphaltTex };
            if (!stonePaved && pavedSquare) {
                shader.uniforms.uSquareAt = { value: new THREE.Vector2(pavedSquare.at.x, pavedSquare.at.z) };
                shader.uniforms.uSquareColours = { value: pavedSquare.layout.colours.map(hex => new THREE.Color(hex)) };
            }
            shader.vertexShader = shader.vertexShader
                .replace('#include <common>', `#include <common>\nvarying vec2 vWalkedXZ;\n${declare}`)
                .replace('#include <begin_vertex>', `#include <begin_vertex>\nvWalkedXZ = (modelMatrix * vec4(position, 1.0)).xz;\n${vertex}`);
            shader.fragmentShader = shader.fragmentShader
                .replace('#include <common>', `#include <common>\n${SURFACE_NOISE_SHADER}\nvarying vec2 vWalkedXZ;\n${declare}
${stonePaved ? '' : WORN_ASPHALT}${!stonePaved && pavedSquare ? squarePavingShader(pavedSquare.layout) : ''}`)
                .replace('#include <color_fragment>', `#include <color_fragment>
vec2 walkedAt = vWalkedXZ + uRenderOriginXZ;
float walkedPx = max(length(fwidth(walkedAt)), 0.004);
${stonePaved ? `float surfFade = 1.0 - smoothstep(0.4, 2.5, walkedPx);
float surfG = (surfNoise(walkedAt * 0.9) - 0.5) * 0.6 + (surfNoise(walkedAt * 4.2) - 0.5) * 0.4;
vec2 slabUv = walkedAt / 0.8;
vec2 slabEdge = abs(fract(slabUv) - 0.5);
float slabFade = 1.0 - smoothstep(0.10, 0.35, walkedPx / 0.8);
float slabJoint = max(smoothstep(0.455, 0.495, slabEdge.x), smoothstep(0.455, 0.495, slabEdge.y)) * slabFade;
float slabTint = (surfHash(floor(slabUv)) - 0.5) * 0.05 * slabFade;
vec3 colour = ${stone} * (1.0 + surfG * 0.12 * surfFade + slabTint - 0.10 * slabJoint);`
        : `vec3 colour = wornAsphalt(walkedAt, walkedPx) * ${asphalt.toFixed(2)};`}
${!stonePaved && pavedSquare ? `vec2 squareP = squarePlace(walkedAt);
vec2 squarePx = fwidth(squareP);
if (squareReach(squareP) > 0.0) colour = squarePaving(colour, squareP, squarePx);` : ''}
diffuseColor.rgb = ${around};`);
        };
        material.customProgramCacheKey = () => `baked-city-${name}-v4-${stonePaved ? 'stone' : pavedSquare ? 'square' : 'asphalt'}`;
        return material;
    };
    // Ground nobody mapped is a yard where it is flat, and a wooded hillside or a cliff where it is steep.
    const terrainMat = makeWalkedMaterial('terrain', {
        stone: 'vec3(0.56, 0.53, 0.48)',
        asphalt: YARD_ASPHALT,
        declare: 'varying float vTerrainUp;',
        vertex: 'vTerrainUp = normal.y;',
        around: `mix(colour, mix(vec3(0.15, 0.25, 0.09), vec3(0.28, 0.26, 0.23), 1.0 - smoothstep(0.55, 0.78, vTerrainUp))
    * (0.93 + 0.14 * surfNoise(walkedAt * 0.45)), 1.0 - smoothstep(0.86, 0.96, vTerrainUp))`,
    });
    const sidewalkMat = makeWalkedMaterial('sidewalk', { stone: 'vec3(0.597, 0.552, 0.479)', asphalt: PAVEMENT_ASPHALT });

    const grassTurfTex = createProceduralGrassTexture();
    const ballastTex = createProceduralBallastTexture();
    const railSleeperTex = createProceduralRailSleeperTexture();
    const classicWaterMaps = createClassicSeaTextures();

    const makeAsphaltMaterial = (name, tintRgb, { polygonOffset = 0 } = {}) => {
        const mat = new THREE.MeshLambertMaterial({
            color: 0xffffff,
            side: THREE.FrontSide,
            polygonOffset: polygonOffset !== 0,
            polygonOffsetFactor: polygonOffset,
            polygonOffsetUnits: polygonOffset,
        });
        mat.name = name;
        mat.onBeforeCompile = (shader) => {
            shader.uniforms.uAsphaltMap = { value: asphaltTex };
            shader.uniforms.uAsphaltTint = { value: new THREE.Vector3(tintRgb[0], tintRgb[1], tintRgb[2]) };
            shader.vertexShader = shader.vertexShader
                .replace('#include <common>', '#include <common>\nvarying vec2 vSurfXZ;')
                .replace('#include <begin_vertex>', '#include <begin_vertex>\nvSurfXZ = position.xz;');
            shader.fragmentShader = shader.fragmentShader
                .replace('#include <common>', `#include <common>\nuniform sampler2D uAsphaltMap;\nuniform vec3 uAsphaltTint;\n${SURFACE_NOISE_SHADER}`)
                .replace('#include <color_fragment>', `#include <color_fragment>
float surfPx = max(length(fwidth(vSurfXZ)), 0.015);
float detailFade = 1.0 - smoothstep(0.14, 2.0, surfPx);
// Dual-scale world-space mineral aggregate sampling eliminates tiling while keeping crisp asphalt grit up close
vec3 aggFine = texture2D(uAsphaltMap, vSurfXZ / 1.35).rgb;
vec3 aggMid = texture2D(uAsphaltMap, vSurfXZ / 4.4 + vec2(0.37, 0.61)).rgb;
vec3 baseAgg = mix(aggMid, aggFine, 0.68 * detailFade + 0.20);
// Subtle macro tar-patch weathering & fine stone-chip micro contrast (neutral-warm charcoal, zero blue cast)
float macroPatch = 0.92 + 0.16 * surfNoise(vSurfXZ * 0.11);
float wearBand = 0.95 + 0.10 * surfNoise(vSurfXZ * 0.42 + vec2(4.7, 1.9));
float microGrit = (surfNoise(vSurfXZ * 6.5) - 0.5) * 0.11 * detailFade;
diffuseColor.rgb = baseAgg * uAsphaltTint * macroPatch * wearBand * (1.0 + microGrit);`);
        };
        mat.customProgramCacheKey = () => `baked-city-asphalt-v1-${name}`;
        return mat;
    };
    const asphaltMat = makeAsphaltMaterial('asphalt', [1.0, 0.99, 0.96], { polygonOffset: 0 });
    const bridgeDeckMat = makeAsphaltMaterial('bridgeDeck', [1.07, 1.06, 1.02], { polygonOffset: -2 });
    const greeneryMat = (() => {
        const material = new THREE.MeshLambertMaterial({
            color: 0xffffff,
            side: THREE.FrontSide,
        });
        material.name = 'greenery';
        material.onBeforeCompile = (shader) => {
            shader.uniforms.uGrassMap = { value: grassTurfTex };
            shader.vertexShader = shader.vertexShader
                .replace('#include <common>', '#include <common>\nvarying vec2 vSurfXZ;')
                .replace('#include <begin_vertex>', '#include <begin_vertex>\nvSurfXZ = position.xz;');
            shader.fragmentShader = shader.fragmentShader
                .replace('#include <common>', `#include <common>\nuniform sampler2D uGrassMap;\n${SURFACE_NOISE_SHADER}`)
                .replace('#include <color_fragment>', `#include <color_fragment>
float surfPx = max(length(fwidth(vSurfXZ)), 0.02);
float detailFade = 1.0 - smoothstep(0.15, 2.2, surfPx);
// Dual-scale world-space sampling breaks any visible repetition across big parks
vec3 turfFine = texture2D(uGrassMap, vSurfXZ / 1.75).rgb;
vec3 turfMid = texture2D(uGrassMap, vSurfXZ / 4.8 + vec2(0.37, 0.61)).rgb;
vec3 turfCol = mix(turfMid, turfFine, 0.68 * detailFade + 0.18);
// Macro park sunlight/moisture variation + soft micro blade contrast
float patchN = surfNoise(vSurfXZ * 0.075);
float microClump = (surfNoise(vSurfXZ * 2.1) - 0.5) * 0.14 * detailFade;
vec3 parkTint = mix(vec3(0.86, 0.94, 0.84), vec3(1.12, 1.08, 0.92), patchN);
diffuseColor.rgb = turfCol * parkTint * (1.0 + microClump);`);
        };
        material.customProgramCacheKey = () => 'baked-city-greenery-v3';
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

    const tramBedTex = createProceduralTramBedTexture();
    const tramBedMat = (() => {
        const material = new THREE.MeshLambertMaterial({
            color: 0xffffff,
            map: tramBedTex,
            side: THREE.FrontSide,
            polygonOffset: true,
            polygonOffsetFactor: -3,
            polygonOffsetUnits: -3,
        });
        material.name = 'tramBed';
        material.onBeforeCompile = (shader) => {
            shader.vertexShader = shader.vertexShader
                .replace('#include <common>', '#include <common>\nvarying vec2 vTrackUv;')
                .replace('#include <begin_vertex>', '#include <begin_vertex>\nvTrackUv = uv;');
            shader.fragmentShader = shader.fragmentShader
                .replace('#include <common>', `#include <common>\n${SURFACE_NOISE_SHADER}\nvarying vec2 vTrackUv;`)
                .replace('#include <map_fragment>', `#include <map_fragment>
// Classic flush 16 cm concrete edge curb stones along the outer shoulders of the 2.1 m bed
float absAcross = abs(vTrackUv.y);
float curbBand = smoothstep(0.885, 0.905, absAcross);
if (curbBand > 0.001) {
    float curbPx = max(length(fwidth(vTrackUv)), 0.015);
    float curbFade = 1.0 - smoothstep(0.18, 0.75, curbPx);
    float curbJoint = smoothstep(0.47, 0.498, abs(fract(vTrackUv.x) - 0.5)) * curbFade;
    float curbGrain = (surfNoise(vTrackUv * 6.0) - 0.5) * 0.08 * curbFade;
    vec3 curbCol = vec3(0.44, 0.44, 0.425) * (1.0 + curbGrain - 0.24 * curbJoint);
    // Crisp dark seam between the 10 cm paver bed and the flush outer concrete curb
    float seam = 1.0 - 0.35 * smoothstep(0.03, 0.0, abs(absAcross - 0.895)) * curbFade;
    diffuseColor.rgb = mix(diffuseColor.rgb, curbCol, curbBand) * seam;
}
// Subtle dark rail-flange shadow along each rail (+/-0.50 m for metre gauge)
float railDist = min(abs(vTrackUv.y - 0.50), abs(vTrackUv.y + 0.50));
float flangeShade = 1.0 - 0.20 * (1.0 - smoothstep(0.025, 0.11, railDist));
diffuseColor.rgb *= flangeShade;`);
        };
        material.customProgramCacheKey = () => 'baked-city-trambed-v2';
        return material;
    })();

    const surfaces = {
        terrain: terrainMat,
        asphalt: asphaltMat,
        sidewalk: sidewalkMat,
        footpath: createProceduralSurfaceMaterial(0xc8bda9, { grainScale: 1.5, grainStrength: 0.18, polygonOffset: 0, name: 'footpath' }),
        cycleway: createProceduralSurfaceMaterial(0x9b544c, { grainScale: 1.0, grainStrength: 0.12, polygonOffset: 0, name: 'cycleway' }),
        greenery: greeneryMat,
        hedge: createProceduralSurfaceMaterial(0x3f6b36, { grainScale: 2.2, grainStrength: 0.22, polygonOffset: 0, name: 'hedge' }),
        water: (() => {
            const sea = WATER_MATERIAL_PROFILES.sea;
            const mat = new THREE.MeshStandardMaterial({
                color: 0xffffff,
                roughness: 0.24,
                metalness: 0.08,
                emissive: sea.emissive,
                emissiveIntensity: sea.emissiveIntensity,
                envMapIntensity: 0.35,
            });
            mat.name = 'water';
            mat.onBeforeCompile = (shader) => {
                shader.uniforms.uBakedTime = facadeUniforms.uBakedTime;
                shader.uniforms.uBakedNight = facadeUniforms.uBakedNight;
                shader.uniforms.uBakedSunDir = facadeUniforms.uBakedSunDir;
                shader.uniforms.uWaterColorMap = { value: classicWaterMaps?.colorTex || null };
                shader.uniforms.uWaterNormalMap = { value: classicWaterMaps?.normalTex || null };
                shader.uniforms.uWaterTileM = { value: WATER_TILE_M };
                shader.vertexShader = shader.vertexShader
                    .replace('#include <common>', '#include <common>\nvarying vec2 vWaterWorldXZ;\nvarying vec3 vWaterWorldPos;')
                    .replace('#include <begin_vertex>', '#include <begin_vertex>\nvec4 wPos4 = modelMatrix * vec4(transformed, 1.0);\nvWaterWorldPos = wPos4.xyz;\nvWaterWorldXZ = wPos4.xz;');
                shader.fragmentShader = shader.fragmentShader
                    .replace('#include <common>', `#include <common>
uniform float uBakedTime;
uniform float uBakedNight;
uniform vec3 uBakedSunDir;
uniform sampler2D uWaterColorMap;
uniform sampler2D uWaterNormalMap;
uniform float uWaterTileM;
varying vec2 vWaterWorldXZ;
varying vec3 vWaterWorldPos;`)
                    .replace('#include <color_fragment>', `#include <color_fragment>
// Seamless world-space animated standing water (sea, harbors, lakes, rivers):
// dual drifting swell octaves + distance-attenuated normals + Schlick Fresnel sky reflection.
vec3 toCam = cameraPosition - vWaterWorldPos;
float viewDist = length(toCam);
vec3 viewDir = toCam / max(viewDist, 0.001);
float nearRipple = 1.0 - smoothstep(35.0, 420.0, viewDist);
vec2 uvA = vWaterWorldXZ / uWaterTileM + vec2(uBakedTime * 0.0115, uBakedTime * 0.0068);
vec2 uvB = vWaterWorldXZ / (uWaterTileM * 0.41) + vec2(-uBakedTime * 0.0082, uBakedTime * 0.0124);
vec3 seaTexA = texture2D(uWaterColorMap, uvA).rgb;
vec3 seaTexB = texture2D(uWaterColorMap, uvB).rgb;
vec3 waveNA = texture2D(uWaterNormalMap, uvA).xyz * 2.0 - 1.0;
vec3 waveNB = texture2D(uWaterNormalMap, uvB).xyz * 2.0 - 1.0;
float normalAmp = 0.045 + 0.165 * nearRipple;
vec3 worldWaveN = normalize(vec3((waveNA.x + waveNB.x * 0.65) * normalAmp, 1.0, (waveNA.y + waveNB.y * 0.65) * normalAmp));
// Physical Schlick Fresnel: rich deep azure looking down, silky sky reflection toward horizon
float ndv = clamp(dot(worldWaveN, viewDir), 0.0, 1.0);
float fresnel = 0.03 + 0.97 * pow(1.0 - ndv, 4.2);
vec3 waterBody = vec3(0.065, 0.255, 0.405) * mix(vec3(0.84, 0.94, 0.98), mix(seaTexA, seaTexB, 0.42), 0.35 + 0.45 * nearRipple);
vec3 skyHorizon = mix(vec3(0.46, 0.67, 0.85), vec3(0.05, 0.09, 0.17), uBakedNight);
vec3 sunDir = normalize(uBakedSunDir);
vec3 halfVec = normalize(sunDir + viewDir);
float sunSpec = pow(max(dot(worldWaveN, halfVec), 0.0), 140.0) * (0.25 + 0.75 * nearRipple) * (1.0 - uBakedNight * 0.88);
diffuseColor.rgb = mix(waterBody, skyHorizon, clamp(fresnel * 0.76, 0.0, 0.82));
diffuseColor.rgb = mix(diffuseColor.rgb, diffuseColor.rgb * 0.34, uBakedNight * 0.68);
diffuseColor.rgb += vec3(0.98, 0.94, 0.86) * sunSpec * 0.55;`);
            };
            mat.customProgramCacheKey = () => 'baked-city-water-v3';
            return mat;
        })(),
        rail: (() => {
            const mat = new THREE.MeshLambertMaterial({
                color: 0xffffff,
                side: THREE.FrontSide,
            });
            mat.name = 'rail';
            mat.onBeforeCompile = (shader) => {
                shader.uniforms.uBallastMap = { value: ballastTex };
                shader.vertexShader = shader.vertexShader
                    .replace('#include <common>', '#include <common>\nvarying vec2 vSurfXZ;')
                    .replace('#include <begin_vertex>', '#include <begin_vertex>\nvSurfXZ = position.xz;');
                shader.fragmentShader = shader.fragmentShader
                    .replace('#include <common>', `#include <common>\nuniform sampler2D uBallastMap;\n${SURFACE_NOISE_SHADER}`)
                    .replace('#include <color_fragment>', `#include <color_fragment>
float surfPx = max(length(fwidth(vSurfXZ)), 0.02);
float detailFade = 1.0 - smoothstep(0.18, 2.4, surfPx);
vec3 gFine = texture2D(uBallastMap, vSurfXZ / 1.45).rgb;
vec3 gMid = texture2D(uBallastMap, vSurfXZ / 4.2 + vec2(0.31, 0.67)).rgb;
float weatherPatch = 0.90 + 0.20 * surfNoise(vSurfXZ * 0.14);
diffuseColor.rgb = mix(gMid, gFine, 0.65 * detailFade + 0.22) * weatherPatch;`);
            };
            mat.customProgramCacheKey = () => 'baked-city-rail-ballast-v1';
            return mat;
        })(),
        railSleepers: (() => {
            const mat = new THREE.MeshLambertMaterial({
                color: 0xffffff,
                map: railSleeperTex,
                transparent: false,
                alphaTest: 0.35,
                side: THREE.FrontSide,
                polygonOffset: true,
                polygonOffsetFactor: -3,
                polygonOffsetUnits: -3,
            });
            mat.name = 'railSleepers';
            return mat;
        })(),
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
        bridgeDeck: bridgeDeckMat,
        bridgeStructure: createProceduralSurfaceMaterial(0xa8a39a, { grainScale: 1.1, grainStrength: 0.14, polygonOffset: 0, name: 'bridgeStructure' }),
    };
    surfaces.passage.side = THREE.FrontSide;
    surfaces.tactileStrip.name = 'BakedSurface:tactileStrip';
    surfaces.roadMarking.name = 'BakedSurface:roadMarking';
    surfaces.railSteel.name = 'BakedSurface:railSteel';
    surfaces.catenaryWire.name = 'BakedSurface:catenaryWire';
    for (const kind of [
        'terrain', 'asphalt', 'sidewalk', 'footpath', 'cycleway', 'greenery', 'hedge',
        'water', 'rail', 'railSleepers', 'tramBed', 'curb', 'platform', 'tactileStrip',
        'roadMarking', 'railSteel',
    ]) {
        if (surfaces[kind]) applyBakedProjectSurfaceCutout(surfaces[kind]);
    }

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

    // The hand-made models carry colours, not materials: their slopes of a clay colour are tiled.
    const tileModelRoofs = (shader) => {
        shader.vertexShader = shader.vertexShader
            .replace('#include <common>', '#include <common>\nvarying vec4 vModelRoof;')
            .replace('#include <begin_vertex>', `#include <begin_vertex>\nvModelRoof = vec4(position, ${CLAY});`);
        shader.fragmentShader = shader.fragmentShader
            .replace('#include <common>', `#include <common>\nvarying vec4 vModelRoof;\n${ROOF_COVER}\n${MODEL_ROOF}`)
            .replace('#include <color_fragment>', '#include <color_fragment>\ndiffuseColor.rgb = bakedModelRoof(diffuseColor.rgb, vModelRoof);');
    };
    const glazeModel = (shader) => {
        tileModelRoofs(shader);
        shader.uniforms.uBakedNight = facadeUniforms.uBakedNight;
        shader.uniforms.uBakedPhase = facadeUniforms.uBakedPhase;
        shader.vertexShader = shader.vertexShader
            .replace('#include <common>', '#include <common>\nattribute float aBakedGlass;\nvarying vec4 vLandmarkPane;')
            .replace('#include <begin_vertex>', '#include <begin_vertex>\nvLandmarkPane = vec4(position, aBakedGlass);');
        shader.fragmentShader = shader.fragmentShader
            .replace('#include <common>', `#include <common>\n${LANDMARK_GLASS_FRAGMENT}`)
            .replace('#include <emissivemap_fragment>', '#include <emissivemap_fragment>\ntotalEmissiveRadiance += vec3(1.0, 0.78, 0.42) * landmarkPaneGlow(normal) * 1.15;');
    };
    const landmarkMaterial = (name, onBeforeCompile, cacheKey) => {
        const mat = new THREE.MeshLambertMaterial({ vertexColors: true, flatShading: true, side: THREE.DoubleSide });
        mat.name = name;
        mat.onBeforeCompile = onBeforeCompile;
        mat.customProgramCacheKey = () => cacheKey;
        return mat;
    };
    const landmarkOpaque = landmarkMaterial('BakedLandmarkOpaque', tileModelRoofs, 'baked-landmark-v2');
    const landmarkGlazed = landmarkMaterial('BakedLandmarkGlazed', glazeModel, 'baked-landmark-glass-v2');
    // The same looks for core/baked-silhouette-batch.js.
    const silhouetteOpaque = landmarkMaterial('BakedSilhouetteOpaque', tileModelRoofs, 'baked-landmark-v2');
    const silhouetteGlazed = landmarkMaterial('BakedSilhouetteGlazed', glazeModel, 'baked-landmark-glass-v2');

    return {
        building,
        surfaces,
        lampPole,
        lampBulb,
        lampHalo,
        propOpaque,
        propGlass,
        landmarkOpaque,
        landmarkGlazed,
        silhouetteOpaque,
        silhouetteGlazed,
        facadeUniforms,
        dispose() {
            building.dispose();
            tramBedTex?.dispose();
            grassTurfTex?.dispose();
            asphaltTex?.dispose();
            ballastTex?.dispose();
            railSleeperTex?.dispose();
            classicWaterMaps?.colorTex?.dispose();
            classicWaterMaps?.normalTex?.dispose();
            lampPole.dispose();
            lampBulb.dispose();
            lampHalo.dispose();
            propOpaque.dispose();
            propGlass.dispose();
            landmarkOpaque.dispose();
            landmarkGlazed.dispose();
            silhouetteOpaque.dispose();
            silhouetteGlazed.dispose();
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

function createProceduralGrassTexture() {
    if (typeof document === 'undefined') return null;
    // Seamless 512x512 park-turf texture with layered soil/moss undertone, ~3600 crisp grass
    // blades in 4 depth passes, occasional clover tufts, and dry straw flecks for close-up walks.
    const size = 512;
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;

    const rng = makeSeededRng(271828);
    // Deep shaded turf undertone
    ctx.fillStyle = '#334d22';
    ctx.fillRect(0, 0, size, size);

    // Subtle mossy / loamy soil mottling underneath the blades (tiled across edges)
    for (let i = 0; i < 160; i += 1) {
        const x = rng() * size;
        const y = rng() * size;
        const r = 12 + rng() * 34;
        const shade = rng();
        ctx.fillStyle = shade < 0.45
            ? 'rgba(38, 58, 24, 0.24)'
            : shade < 0.85
                ? 'rgba(62, 92, 36, 0.22)'
                : 'rgba(78, 72, 42, 0.14)';
        for (const ox of [-size, 0, size]) {
            for (const oy of [-size, 0, size]) {
                if (x + ox + r < 0 || x + ox - r > size || y + oy + r < 0 || y + oy - r > size) continue;
                ctx.beginPath();
                ctx.arc(x + ox, y + oy, r, 0, Math.PI * 2);
                ctx.fill();
            }
        }
    }

    // 4 depth passes of crisp overlapping grass blades (wrapped seamlessly across all 4 borders)
    const passes = [
        { count: 1050, lenMin: 8, lenMax: 18, wid: 2.1, r0: 42, g0: 68, b0: 26, r1: 58, g1: 90, b1: 32 },
        { count: 1050, lenMin: 7, lenMax: 16, wid: 1.7, r0: 58, g0: 94, b0: 34, r1: 82, g1: 122, b1: 44 },
        { count: 950, lenMin: 6, lenMax: 14, wid: 1.4, r0: 82, g0: 120, b0: 44, r1: 114, g1: 148, b1: 54 },
        { count: 550, lenMin: 5, lenMax: 12, wid: 1.15, r0: 110, g0: 144, b0: 54, r1: 146, g1: 168, b1: 72 },
    ];
    ctx.lineCap = 'round';
    for (const pass of passes) {
        for (let i = 0; i < pass.count; i += 1) {
            const x = rng() * size;
            const y = rng() * size;
            const ang = rng() * Math.PI * 2;
            const len = pass.lenMin + rng() * (pass.lenMax - pass.lenMin);
            const bend = (rng() - 0.5) * len * 0.42;
            const t = rng();
            const isStraw = pass.wid < 1.3 && rng() < 0.07;
            const r = isStraw ? 154 : Math.round(pass.r0 + (pass.r1 - pass.r0) * t);
            const g = isStraw ? 148 : Math.round(pass.g0 + (pass.g1 - pass.g0) * t);
            const b = isStraw ? 86 : Math.round(pass.b0 + (pass.b1 - pass.b0) * t);
            ctx.strokeStyle = `rgba(${r},${g},${b},${(0.68 + rng() * 0.28).toFixed(2)})`;
            ctx.lineWidth = pass.wid * (0.75 + rng() * 0.45);
            const ex = Math.cos(ang) * len;
            const ey = Math.sin(ang) * len;
            const mx = ex * 0.5 - Math.sin(ang) * bend;
            const my = ey * 0.5 + Math.cos(ang) * bend;
            for (const ox of [-size, 0, size]) {
                for (const oy of [-size, 0, size]) {
                    const sx = x + ox;
                    const sy = y + oy;
                    if (sx < -22 || sx > size + 22 || sy < -22 || sy > size + 22) continue;
                    ctx.beginPath();
                    ctx.moveTo(sx, sy);
                    ctx.quadraticCurveTo(sx + mx, sy + my, sx + ex, sy + ey);
                    ctx.stroke();
                }
            }
        }
    }

    // Subtle micro clover leaves & tiny pale meadow specks
    for (let i = 0; i < 65; i += 1) {
        const x = rng() * size;
        const y = rng() * size;
        const isFlower = rng() < 0.14;
        ctx.fillStyle = isFlower ? 'rgba(232, 232, 214, 0.55)' : 'rgba(92, 134, 52, 0.52)';
        const rad = isFlower ? 1.8 : 2.6;
        for (let leaf = 0; leaf < (isFlower ? 1 : 3); leaf += 1) {
            const a = leaf * 2.094 + rng();
            const lx = x + Math.cos(a) * rad * 0.85;
            const ly = y + Math.sin(a) * rad * 0.85;
            ctx.beginPath();
            ctx.arc(lx, ly, rad, 0, Math.PI * 2);
            ctx.fill();
        }
    }

    const tex = new THREE.CanvasTexture(canvas);
    tex.wrapS = THREE.RepeatWrapping;
    tex.wrapT = THREE.RepeatWrapping;
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = 8;
    tex.minFilter = THREE.LinearMipmapLinearFilter;
    tex.magFilter = THREE.LinearFilter;
    tex.generateMipmaps = true;
    tex.needsUpdate = true;
    return tex;
}

function createProceduralTramBedTexture() {
    if (typeof document === 'undefined') return null;
    // Exact classic Station3D tramway paver pattern (world/roads.js getTrackbedTexture):
    // 256x256 px = 1.6 m x 1.6 m -> 16 px = 10 cm square pavers, 64 px = 4x4 (40 cm) panels,
    // 1 px paver mortar lines, 2 px deeper panel-break grooves, and 3 light inset markers per panel.
    const size = 256;
    const paverPx = 16;
    const panelPx = paverPx * 4;
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;

    const rng = makeSeededRng(314159);
    ctx.fillStyle = 'rgb(132,134,132)';
    ctx.fillRect(0, 0, size, size);

    const img = ctx.getImageData(0, 0, size, size);
    const data = img.data;
    for (let py = 0; py < size; py += paverPx) {
        for (let px = 0; px < size; px += paverPx) {
            const tint = Math.floor((rng() - 0.5) * 28);
            for (let dy = 0; dy < paverPx; dy += 1) {
                for (let dx = 0; dx < paverPx; dx += 1) {
                    const idx = ((py + dy) * size + (px + dx)) * 4;
                    const noise = Math.floor((rng() - 0.5) * 8);
                    const v = Math.max(0, Math.min(255, data[idx] + tint + noise));
                    data[idx] = v;
                    data[idx + 1] = v;
                    data[idx + 2] = v;
                }
            }
        }
    }
    ctx.putImageData(img, 0, 0);

    // 1 px mortar lines between every 10 cm paver
    ctx.strokeStyle = 'rgba(64,66,66,0.85)';
    ctx.lineWidth = 1;
    for (let p = 0; p <= size; p += paverPx) {
        ctx.beginPath();
        ctx.moveTo(p + 0.5, 0);
        ctx.lineTo(p + 0.5, size);
        ctx.moveTo(0, p + 0.5);
        ctx.lineTo(size, p + 0.5);
        ctx.stroke();
    }

    // 2 px deeper panel-break grooves every 4 pavers (40 cm panels)
    ctx.strokeStyle = 'rgba(40,42,42,0.95)';
    ctx.lineWidth = 2;
    for (let p = 0; p <= size; p += panelPx) {
        ctx.beginPath();
        ctx.moveTo(p, 0);
        ctx.lineTo(p, size);
        ctx.moveTo(0, p);
        ctx.lineTo(size, p);
        ctx.stroke();
    }

    // 3 light inset markers per 40 cm panel (oriented along the rail U axis)
    ctx.fillStyle = 'rgba(202,202,196,0.82)';
    for (let py = 0; py < size; py += panelPx) {
        for (let px = 0; px < size; px += panelPx) {
            ctx.fillRect(px + paverPx * 0.3, py + paverPx * 0.3, 5, 3);
            ctx.fillRect(px + paverPx * 0.3, py + panelPx - paverPx * 0.6, 5, 3);
            ctx.fillRect(px + panelPx - paverPx * 0.7, py + panelPx * 0.5, 5, 3);
        }
    }

    const tex = new THREE.CanvasTexture(canvas);
    tex.wrapS = THREE.RepeatWrapping;
    tex.wrapT = THREE.RepeatWrapping;
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = 8;
    tex.minFilter = THREE.LinearMipmapLinearFilter;
    tex.magFilter = THREE.LinearFilter;
    tex.generateMipmaps = true;
    // Tile UVs are in metres (u along rail, v across rail); 256 px image covers 1.6 m.
    tex.repeat.set(1 / 1.6, 1 / 1.6);
    tex.needsUpdate = true;
    return tex;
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

function createClassicSeaTextures() {
    if (typeof document === 'undefined') return null;
    const size = 256;
    const colorCanvas = document.createElement('canvas');
    colorCanvas.width = size;
    colorCanvas.height = size;
    const cctx = colorCanvas.getContext('2d');
    const cImg = cctx.createImageData(size, size);
    const cData = cImg.data;
    const heightArr = new Float32Array(size * size);

    for (let y = 0; y < size; y += 1) {
        for (let x = 0; x < size; x += 1) {
            const s = sampleWaterSurfacePattern(x / size, y / size);
            const idx = y * size + x;
            const o = idx * 4;
            const t = Math.max(0, Math.min(1, s.tint * 0.5 + 0.5));
            cData[o] = Math.round(196 + t * 38);
            cData[o + 1] = Math.round(212 + t * 30);
            cData[o + 2] = Math.round(220 + t * 28);
            cData[o + 3] = 255;
            heightArr[idx] = s.height;
        }
    }
    cctx.putImageData(cImg, 0, 0);

    const normalCanvas = document.createElement('canvas');
    normalCanvas.width = size;
    normalCanvas.height = size;
    const nctx = normalCanvas.getContext('2d');
    const nImg = nctx.createImageData(size, size);
    const nData = nImg.data;
    const sampleH = (x, y) => heightArr[(((y % size) + size) % size) * size + (((x % size) + size) % size)];
    const strength = 2.6;
    for (let y = 0; y < size; y += 1) {
        for (let x = 0; x < size; x += 1) {
            const dx = (sampleH(x + 1, y) - sampleH(x - 1, y)) * strength;
            const dy = (sampleH(x, y + 1) - sampleH(x, y - 1)) * strength;
            const len = Math.hypot(dx, dy, 1);
            const o = (y * size + x) * 4;
            nData[o] = Math.round(((-dx / len) * 0.5 + 0.5) * 255);
            nData[o + 1] = Math.round(((-dy / len) * 0.5 + 0.5) * 255);
            nData[o + 2] = Math.round(((1 / len) * 0.5 + 0.5) * 255);
            nData[o + 3] = 255;
        }
    }
    nctx.putImageData(nImg, 0, 0);

    const colorTex = new THREE.CanvasTexture(colorCanvas);
    colorTex.colorSpace = THREE.SRGBColorSpace;
    colorTex.wrapS = THREE.RepeatWrapping;
    colorTex.wrapT = THREE.RepeatWrapping;
    colorTex.anisotropy = 4;
    colorTex.needsUpdate = true;

    const normalTex = new THREE.CanvasTexture(normalCanvas);
    normalTex.wrapS = THREE.RepeatWrapping;
    normalTex.wrapT = THREE.RepeatWrapping;
    normalTex.anisotropy = 4;
    normalTex.needsUpdate = true;
    return { colorTex, normalTex };
}

function createProceduralAsphaltTexture() {
    if (typeof document === 'undefined') return null;
    const size = 256;
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    const rng = makeSeededRng(59217);

    // Warm-neutral weathered asphalt bitumen base (no blue cast under sky light)
    ctx.fillStyle = '#4c4a46';
    ctx.fillRect(0, 0, size, size);

    // Subtle wrapped bitumen/oil weathering patches
    for (let i = 0; i < 95; i += 1) {
        const x = rng() * size;
        const y = rng() * size;
        const r = 10 + rng() * 26;
        const tone = rng() < 0.5 ? 'rgba(54,52,49,0.16)' : 'rgba(92,89,84,0.14)';
        ctx.fillStyle = tone;
        for (const ox of [0, x < r ? size : x > size - r ? -size : 999]) {
            if (ox === 999) continue;
            for (const oy of [0, y < r ? size : y > size - r ? -size : 999]) {
                if (oy === 999) continue;
                ctx.beginPath();
                ctx.arc(x + ox, y + oy, r, 0, Math.PI * 2);
                ctx.fill();
            }
        }
    }

    // 4800 fine crushed mineral aggregate chips (basalt + limestone flecks)
    const chips = [
        [108, 105, 99], [92, 90, 86], [78, 76, 72],
        [124, 120, 113], [58, 56, 53], [46, 45, 42],
    ];
    for (let i = 0; i < 4800; i += 1) {
        const x = rng() * size;
        const y = rng() * size;
        const w = 1.0 + rng() * 2.1;
        const h = 1.0 + rng() * 1.9;
        const base = chips[Math.floor(rng() * chips.length)];
        const shade = 0.86 + rng() * 0.28;
        ctx.fillStyle = `rgb(${Math.min(255, Math.round(base[0] * shade))},${Math.min(255, Math.round(base[1] * shade))},${Math.min(255, Math.round(base[2] * shade))})`;
        ctx.fillRect(x, y, w, h);
    }

    // Subtle sealed tar micro-seams
    ctx.strokeStyle = 'rgba(34,33,31,0.22)';
    ctx.lineWidth = 1.0;
    for (let i = 0; i < 14; i += 1) {
        let px = rng() * size;
        let py = rng() * size;
        ctx.beginPath();
        ctx.moveTo(px, py);
        for (let s = 0; s < 5; s += 1) {
            px += (rng() - 0.5) * 18;
            py += (rng() - 0.5) * 18;
            ctx.lineTo(px, py);
        }
        ctx.stroke();
    }

    const tex = new THREE.CanvasTexture(canvas);
    tex.wrapS = THREE.RepeatWrapping;
    tex.wrapT = THREE.RepeatWrapping;
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = 4;
    tex.needsUpdate = true;
    return tex;
}

function createProceduralBallastTexture() {
    if (typeof document === 'undefined') return null;
    const size = 256;
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    const rng = makeSeededRng(73819);

    ctx.fillStyle = '#5c5852';
    ctx.fillRect(0, 0, size, size);

    // Layer 2200 angular crushed granite/limestone stones seamlessly wrapped at edges
    const palettes = [
        [136, 131, 124], [116, 111, 104], [98, 94, 88],
        [152, 146, 137], [84, 80, 76], [126, 118, 108],
    ];
    for (let i = 0; i < 2200; i += 1) {
        const x = rng() * size;
        const y = rng() * size;
        const rx = 2.0 + rng() * 4.2;
        const ry = 1.6 + rng() * 3.4;
        const rot = rng() * Math.PI;
        const base = palettes[Math.floor(rng() * palettes.length)];
        const shade = 0.82 + rng() * 0.34;
        const r = Math.min(255, Math.round(base[0] * shade));
        const g = Math.min(255, Math.round(base[1] * shade));
        const b = Math.min(255, Math.round(base[2] * shade));
        for (const ox of [0, x < 10 ? size : x > size - 10 ? -size : 999]) {
            if (ox === 999) continue;
            for (const oy of [0, y < 10 ? size : y > size - 10 ? -size : 999]) {
                if (oy === 999) continue;
                ctx.save();
                ctx.translate(x + ox, y + oy);
                ctx.rotate(rot);
                // Deep dark crevice shadow underneath each crushed stone
                ctx.fillStyle = 'rgba(26, 24, 22, 0.55)';
                ctx.fillRect(-rx + 1.0, -ry + 1.0, rx * 2, ry * 2);
                ctx.fillStyle = `rgb(${r},${g},${b})`;
                ctx.beginPath();
                ctx.moveTo(-rx, -ry * 0.6);
                ctx.lineTo(rx * 0.3, -ry);
                ctx.lineTo(rx, ry * 0.4);
                ctx.lineTo(-rx * 0.2, ry);
                ctx.closePath();
                ctx.fill();
                ctx.restore();
            }
        }
    }

    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.wrapS = THREE.RepeatWrapping;
    tex.wrapT = THREE.RepeatWrapping;
    tex.anisotropy = 4;
    tex.needsUpdate = true;
    return tex;
}

// Track-aligned sleeper texture: U repeats every 0.62 m (European concrete/timber sleeper pitch),
// V spans [-halfW .. +halfW] (2.56 m across trackbed) with feathered ballast edges.
function createProceduralRailSleeperTexture() {
    if (typeof document === 'undefined') return null;
    const w = 128; // along track (one 0.62 m sleeper cycle)
    const h = 256; // across track (2.56 m total width)
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    const rng = makeSeededRng(41923);

    // 1. Crushed ballast crib fill across the central 92% width, feathered softly at outer shoulders
    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = 'rgba(98, 94, 88, 0.92)';
    ctx.fillRect(0, h * 0.04, w, h * 0.92);
    for (let i = 0; i < 650; i += 1) {
        const px = rng() * w;
        const py = h * 0.04 + rng() * h * 0.92;
        const rad = 1.6 + rng() * 3.0;
        const v = Math.round(68 + rng() * 88);
        ctx.fillStyle = `rgba(${v + 4}, ${v + 1}, ${v - 4}, 0.92)`;
        ctx.fillRect(px, py, rad * 1.4, rad);
    }

    // 2. Weathered timber/concrete railway sleeper centered along U (width ~0.24 m / 0.62 m = 39% of U)
    //    spanning 2.40 m across track (V = 0.03 .. 0.97)
    const sx = Math.round(w * 0.30);
    const sw = Math.round(w * 0.40);
    const sy = Math.round(h * 0.045);
    const sh = Math.round(h * 0.91);

    // Cast shadow around sleeper recessed into ballast
    ctx.fillStyle = 'rgba(22, 20, 18, 0.68)';
    ctx.fillRect(sx - 4, sy - 3, sw + 8, sh + 6);

    // Main sleeper body (weathered dark creosote-brown / concrete-grey blend)
    const grad = ctx.createLinearGradient(sx, 0, sx + sw, 0);
    grad.addColorStop(0.0, '#4a3d33');
    grad.addColorStop(0.18, '#6e5c4e');
    grad.addColorStop(0.50, '#786657');
    grad.addColorStop(0.82, '#645447');
    grad.addColorStop(1.0, '#42362d');
    ctx.fillStyle = grad;
    ctx.fillRect(sx, sy, sw, sh);

    // Subtle longitudinal grain & weathering streaks across the sleeper
    for (let i = 0; i < 42; i += 1) {
        const gx = sx + 2 + rng() * (sw - 4);
        const shade = rng() > 0.5 ? 'rgba(255,248,236,0.10)' : 'rgba(20,16,12,0.18)';
        ctx.fillStyle = shade;
        ctx.fillRect(gx, sy + 2, 1.5, sh - 4);
    }

    // 3. Steel Pandrol / K-type rail-fastening tie plates at standard gauge (±0.7175 m / 2.56 m = 0.5 ± 0.28)
    for (const railFrac of [0.22, 0.78]) {
        const ry = Math.round(h * railFrac);
        ctx.fillStyle = '#2d2b2a';
        ctx.fillRect(sx - 2, ry - 11, sw + 4, 22);
        ctx.fillStyle = '#574e48';
        ctx.fillRect(sx + 3, ry - 8, sw - 6, 16);
        // Rail clip bolts
        ctx.fillStyle = '#1b1a1a';
        ctx.fillRect(sx + 6, ry - 9, 5, 4);
        ctx.fillRect(sx + sw - 11, ry - 9, 5, 4);
        ctx.fillRect(sx + 6, ry + 5, 5, 4);
        ctx.fillRect(sx + sw - 11, ry + 5, 5, 4);
    }

    // Subtle rust/oil track-center patina along the 4-foot between rails
    ctx.fillStyle = 'rgba(54, 42, 34, 0.14)';
    ctx.fillRect(0, h * 0.26, w, h * 0.48);

    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.wrapS = THREE.RepeatWrapping;
    tex.wrapT = THREE.ClampToEdgeWrapping;
    tex.anisotropy = 8;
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
