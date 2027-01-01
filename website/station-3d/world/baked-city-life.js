// GPU-instanced moving city life layer running on top of pre-baked S3T1 tiles:
//   - Directed switch-respecting articulated trams with exact rail-gauge wheel fit,
//     cross-junction multi-section bogies, real transit stops, and 3D collision yielding
//   - Connected road traffic fleet (2-LOD Blender sedan/hatchback/SUV/citybus) with
//     smooth Bezier intersection arcs, wheelbase tracking, spinning & steering front wheels
//   - Diverse pedestrians (men, women with skirts/ponytails, children with backpacks)
//     plus 3 breeds of animated dogs on dynamic leashes
//   - Spatial audio feeds for Station3D's street mixer, recorded dog barks, and tram cues

import * as THREE from 'three';
import { station3dAssetUrl } from '../core/asset-url.js';
import { PROP_KINDS } from '../core/baked-city-tile.js';
import { getLang } from '../core/i18n.js';
import { finiteOrNull, geoToLocal } from '../core/math.js';
import { GTA_TRAFFIC_TUNING } from '../core/gta-config.js';
import {
    JunctionReservations,
    crossingMeetsApproach,
    exitHasRoom,
    queuedLengthM,
    isHeldUpBy,
    junctionQueueHops,
    laneHoldsVehicle,
    leadsOutOfJunction,
    aheadOnRoute,
    mayPullThroughDeadlock,
    shouldRequestJunction,
    standsAcross,
    standsInQueue,
    stopLineDistanceM,
    stopLineSpeedLimitMps,
} from '../core/junction-flow.js';
import { joinPaths } from '../core/traffic-network-growth.js';
import { TramCrossings, tramStopSpeedLimitMps } from '../core/tram-crossings.js';
import { alignTramPaths } from '../core/tram-edge-alignment.js';
import { placeOnBogies, vehicleSweptByTram } from '../core/tram-placement.js';
import { tramAsVehicles, tramGround, tramInFrontOfCar, pointToSegmentDistSqXZ, tramLookAheadM, tramOnRoute, tramSpotTaken } from '../core/tram-yield.js';
import { promotedTrafficRouteStepM } from '../core/gta-traffic-promotion.js';
import { kerbParkingSpot } from '../core/kerb-parking.js';
import { bendApproachSpeedMps, pathOfPoints, sampleRouteAhead } from '../core/route-lookahead.js';
import { VehicleSpatialIndex } from '../core/vehicle-obb-collision.js';
import { isPassingThrough } from '../core/rail-pass-through.js';
import { evenedHeight, followTramTrail, incomingEdges, sampleTramTrail } from '../core/tram-trail.js';
import { passThroughSilhouetteMaterial } from '../scene/pass-through-silhouette.js';
import { RoadbedSpace } from '../core/npc-obstacle-avoidance.js';
import {
    coordinatedSignalBrakeFactor,
    coordinateSignalProps,
    coordinatedSignalStateCode,
} from '../core/traffic-signal-controller.js';
import {
    computeCirculationRegions,
    computeEndlessEdges,
    getNpcDriverPolicy,
} from '../core/npc-vehicle-controller.js';
import {
    enforceRightHandDoubleTrack,
    sampleLocalPolyline,
    smoothRailPolyline,
} from '../core/baked-traffic-network.js';
import {
    DOG_BARK_MAX_DISTANCE_M,
    dogBarkSpatial,
    nextDogBarkDelayS,
} from '../core/ambient-dog-sounds.js';
import {
    pedestrianConversationsForCity,
    pedestrianConversationLine,
} from '../core/pedestrian-conversations.js';
import { dogClipCount, playDogBark, playDogPant, preloadDogSfx } from '../ui/dog-sfx.js';
import { playHonk, preloadHonkSfx } from '../ui/honk-sfx.js';
import { computeSpatialSound } from '../core/spatial-audio.js';
import {
    playPedestrianConversationLine,
    preloadPedestrianConversations,
} from '../ui/pedestrian-conversation-sfx.js';
import { preloadSirens, updateSirens } from '../ui/siren-sfx.js';
import { playDoorClose, playDoorOpen, playTramBell, startTramSounds } from '../ui/tram-sounds.js';
import { createBoatMesh } from '../models/vehicles/boat-airplane.js';
import {
    createHz7022Mesh,
    HZ_7022_CAR_COUNT,
    HZ_7022_CAR_LENGTH_M,
    HZ_7022_CAR_SPACING_M,
    HZ_7022_HALF_LENGTH_M,
    HZ_7022_HALF_WIDTH_M,
} from '../models/vehicles/hz-7022.js';
import {
    createDogCoatMaterial,
    createPedestrianAndDogAssets,
    createPedestrianStyleMaterial,
    DOG_COAT_PALETTE,
    PED_ADULT_OUTFIT_PALETTE,
    PED_CHILD_OUTFIT_PALETTE,
    PED_HAIR_PALETTE,
    PED_SKIN_PALETTE,
} from './baked-pedestrians-geometry.js';

const MAX_TRAMS = 26;
const TRAM_ACTIVE_RADIUS_M = 480;
const TRAM_SPAWN_MIN_M = 210;
const TRAM_SPOT_STEP_M = 10;
const TRAM_LOOK_M = 16.5; // for road vehicles; other trams are looked for as far as it takes to stop
const STREET_LEVEL_M = 3;
const TRAM_LEAVES_MIN_M = 40;
const OVER_STOP_LINE_M = 5;
const TRAM_WIDTH_M = 2.42;
const TRAM_BRAKE_MPS2 = 2.6;
// A car needs about this long to get across the tracks at a junction.
const TRAM_WAY_AHEAD_S = 4.5;
const TRAM_RAIL_TOP_LIFT_M = 0.03;
const HEAVY_RAIL_TOP_LIFT_M = 0.05;

const MAX_CARS = 110;
const CAR_ACTIVE_RADIUS_M = 360;
const CAR_DETAIL_RADIUS_M = 148;
const CAR_SPAWN_MIN_M = 195;

const MAX_PEDS = 200;
const PED_ACTIVE_RADIUS_M = 175;
const PED_SPAWN_MIN_M = 95;

const MAX_CYCLISTS = 24;
const CYCLIST_ACTIVE_RADIUS_M = 210;
const MAX_TRAFFIC_SIGNALS = 96;
const MAX_BENCH_SITTERS = 24;
const MAX_TRAINS = 6;
const MAX_PARKED_CARS = 56;
const PARKED_LEFT_BEHIND_M = 800;
const AREA_KEEP_M = 1300; // paths this near the player stay when another area joins
const TRAIN_UNSEEN_M = 600;
const SAME_RAILS_M = 0.5;
const EVEN_RAILS_M = 4;
const TRAM_CHASE_BACK_M = 12; // the outside view follows the tram this far behind its tail, over the track
const MAX_CAR_SILHOUETTES = 24;
const DOORS_MAX_MPS = 0.3;
const SIGNAL_CYCLE_S = 35.0; // 0..15 green, 15..17.5 yellow, 17.5..35 red

const ROAD_FLEET_SPECS = [
    { id: 'sedan', study: 'sedan', lengthM: 4.65, widthM: 1.84, weight: 0.26, isBus: false, wheelBaseM: 2.85, maxYawRate: 1.85, roofH: 1.44 },
    { id: 'hatchback', study: 'hatchback', lengthM: 4.10, widthM: 1.78, weight: 0.20, isBus: false, wheelBaseM: 2.55, maxYawRate: 1.95, roofH: 1.46 },
    { id: 'suv', study: 'suv', lengthM: 4.70, widthM: 1.94, weight: 0.16, isBus: false, wheelBaseM: 2.85, maxYawRate: 1.75, roofH: 1.72 },
    { id: 'van', study: 'van', lengthM: 5.35, widthM: 2.02, weight: 0.10, isBus: false, wheelBaseM: 3.30, maxYawRate: 1.55, roofH: 2.18 },
    { id: 'taxi', study: 'taxi', lengthM: 4.65, widthM: 1.84, weight: 0.08, isBus: false, wheelBaseM: 2.85, maxYawRate: 1.85, livery: 'taxi', roofH: 1.48 },
    { id: 'boxtruck', study: 'boxtruck', lengthM: 7.40, widthM: 2.38, weight: 0.07, isBus: false, wheelBaseM: 4.40, maxYawRate: 1.25, livery: 'truck', roofH: 3.05 },
    { id: 'citybus', study: 'citybus', lengthM: 12.0, widthM: 2.55, weight: 0.07, isBus: true, wheelBaseM: 6.50, maxYawRate: 1.05, livery: 'bus', roofH: 2.95 },
    { id: 'police', study: 'sedan', lengthM: 4.68, widthM: 1.84, weight: 0.03, isBus: false, wheelBaseM: 2.85, maxYawRate: 1.95, livery: 'police', roofH: 1.50 },
    { id: 'ambulance', study: 'van', lengthM: 5.45, widthM: 2.04, weight: 0.03, isBus: false, wheelBaseM: 3.30, maxYawRate: 1.65, livery: 'ambulance', roofH: 2.24 },
];

const CAR_PALETTE = [
    0xd8dce0, 0x3b4048, 0xf2f4f6, 0x264166, 0x8f2c2c,
    0x6e7782, 0x2e4a3e, 0xb8b2a6, 0x34495e, 0x4e5b6e,
    0x22262b, 0xc4cad0,
].map(c => new THREE.Color(c));

const BUS_PALETTE = [
    0x0a4994, 0x1055a6, 0x0d4f9c, 0xe8edf2,
].map(c => new THREE.Color(c));

const TAXI_PALETTE = [0xf2c228, 0xf5f5f2, 0xe8b920].map(c => new THREE.Color(c));
const TRUCK_PALETTE = [0xf0f2f4, 0xdce2e8, 0xc8d0d8, 0xe8e4dc].map(c => new THREE.Color(c));
const POLICE_COLOR = new THREE.Color(0xeef2f8);
const AMBULANCE_COLOR = new THREE.Color(0xf7f5f2);
const CYCLIST_PALETTE = [0xd93838, 0x2563eb, 0xe8a825, 0x16a34a, 0x7c3aed, 0xf97316, 0x0ea5e9].map(c => new THREE.Color(c));
const SIGNAL_RED = new THREE.Color(0xff3828);
const SIGNAL_YELLOW = new THREE.Color(0xffc820);
const SIGNAL_GREEN = new THREE.Color(0x22f068);
const LIGHTBAR_BLUE = new THREE.Color(0x2884ff);
const LIGHTBAR_RED = new THREE.Color(0xff2c24);

const UP_AXIS = new THREE.Vector3(0, 1, 0);
const Z_AXIS = new THREE.Vector3(0, 0, 1);

function createColoredBox(w, h, d, tx, ty, tz, hexColor) {
    const g = new THREE.BoxGeometry(w, h, d);
    g.translate(tx, ty, tz);
    return [g, hexColor];
}

function createColoredCyl(rt, rb, h, segs, tx, ty, tz, hexColor, rotX = 0) {
    const g = new THREE.CylinderGeometry(rt, rb, h, segs);
    if (rotX) g.rotateX(rotX);
    g.translate(tx, ty, tz);
    return [g, hexColor];
}

function mergeColoredParts(parts) {
    let totalVerts = 0;
    let totalIdx = 0;
    for (const [g] of parts) {
        totalVerts += g.attributes.position.count;
        totalIdx += g.index ? g.index.count : g.attributes.position.count;
    }
    const pos = new Float32Array(totalVerts * 3);
    const norm = new Float32Array(totalVerts * 3);
    const col = new Float32Array(totalVerts * 3);
    const idx = totalVerts > 65535 ? new Uint32Array(totalIdx) : new Uint16Array(totalIdx);
    const tmpColor = new THREE.Color();
    let vOff = 0;
    let iOff = 0;
    for (const [g, hex] of parts) {
        const count = g.attributes.position.count;
        pos.set(g.attributes.position.array, vOff * 3);
        norm.set(g.attributes.normal.array, vOff * 3);
        tmpColor.setHex(hex);
        for (let i = 0; i < count; i += 1) {
            const c = (vOff + i) * 3;
            col[c] = tmpColor.r;
            col[c + 1] = tmpColor.g;
            col[c + 2] = tmpColor.b;
        }
        if (g.index) {
            const gi = g.index.array;
            for (let i = 0; i < gi.length; i += 1) idx[iOff + i] = gi[i] + vOff;
            iOff += gi.length;
        } else {
            for (let i = 0; i < count; i += 1) idx[iOff + i] = i + vOff;
            iOff += count;
        }
        vOff += count;
        g.dispose();
    }
    const merged = new THREE.BufferGeometry();
    merged.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    merged.setAttribute('normal', new THREE.BufferAttribute(norm, 3));
    merged.setAttribute('color', new THREE.BufferAttribute(col, 3));
    merged.setIndex(new THREE.BufferAttribute(idx, 1));
    return merged;
}

function mergeLinearColoredParts(parts) {
    let totalVerts = 0;
    let totalIdx = 0;
    for (const [g] of parts) {
        totalVerts += g.attributes.position.count;
        totalIdx += g.index ? g.index.count : g.attributes.position.count;
    }
    const pos = new Float32Array(totalVerts * 3);
    const norm = new Float32Array(totalVerts * 3);
    const col = new Float32Array(totalVerts * 3);
    const idx = totalVerts > 65535 ? new Uint32Array(totalIdx) : new Uint16Array(totalIdx);
    let vOff = 0;
    let iOff = 0;
    for (const [g, rgb] of parts) {
        const count = g.attributes.position.count;
        pos.set(g.attributes.position.array, vOff * 3);
        norm.set(g.attributes.normal.array, vOff * 3);
        for (let i = 0; i < count; i += 1) {
            const c = (vOff + i) * 3;
            col[c] = rgb[0];
            col[c + 1] = rgb[1];
            col[c + 2] = rgb[2];
        }
        if (g.index) {
            const gi = g.index.array;
            for (let i = 0; i < gi.length; i += 1) idx[iOff + i] = gi[i] + vOff;
            iOff += gi.length;
        } else {
            for (let i = 0; i < count; i += 1) idx[iOff + i] = i + vOff;
            iOff += count;
        }
        vOff += count;
        g.dispose();
    }
    const merged = new THREE.BufferGeometry();
    merged.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    merged.setAttribute('normal', new THREE.BufferAttribute(norm, 3));
    merged.setAttribute('color', new THREE.BufferAttribute(col, 3));
    merged.setIndex(new THREE.BufferAttribute(idx, 1));
    return merged;
}

function fromBase64(text) {
    const raw = atob(text);
    const out = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i += 1) out[i] = raw.charCodeAt(i);
    return out;
}

function matchPaletteRgb(rgb, tr, tg, tb) {
    return Math.abs(rgb[0] - tr) < 0.006 && Math.abs(rgb[1] - tg) < 0.006 && Math.abs(rgb[2] - tb) < 0.006;
}

function wrapAngle(rad) {
    let a = rad;
    while (a > Math.PI) a -= Math.PI * 2;
    while (a < -Math.PI) a += Math.PI * 2;
    return a;
}

// Point-to-segment squared distance in XZ plane (zero allocations).
// Decodes articulated tram models and aligns wheel/bogie treads precisely to tramGaugeM
// so every wheel flange rides dead-center on top of the city's steel rails.
function decodeArticulatedTramModels(body, tramGaugeM = 1.0) {
    if (!body || typeof body !== 'object' || !body.models || typeof body.models !== 'object') return [];
    const scale = body.units === 'mm' ? 0.001 : 1;
    const targetHalfGauge = Math.max(0.35, Math.min(0.85, Number(tramGaugeM) * 0.5 || 0.5));
    const out = [];

    for (const [id, model] of Object.entries(body.models)) {
        if (!Array.isArray(model?.sections) || !model.sections.length || !Array.isArray(model.palette)) continue;
        const palette = model.palette;
        const emitByTone = new Float32Array(palette.length);
        const wheelTone = new Uint8Array(palette.length);
        const bogieTone = new Uint8Array(palette.length);
        for (let i = 0; i < palette.length; i += 1) {
            const c = palette[i];
            if (!Array.isArray(c) || c.length < 3) continue;
            if (matchPaletteRgb(c, 0.025, 0.035, 0.045)) emitByTone[i] = 1.0;
            else if (matchPaletteRgb(c, 0.9, 0.9, 0.86)) emitByTone[i] = 2.0;
            else if (matchPaletteRgb(c, 0.46, 0.03, 0.03)) emitByTone[i] = 3.0;
            if (matchPaletteRgb(c, 0.42, 0.43, 0.45)) wheelTone[i] = 1;
            if (matchPaletteRgb(c, 0.075, 0.078, 0.082)) bogieTone[i] = 1;
        }

        // First decode raw section positions so we can measure the model's authored wheel gauge.
        const decodedRaw = [];
        let wheelZSum = 0;
        let wheelZCount = 0;
        let valid = true;
        for (const section of model.sections) {
            if (!section?.positions || !section?.tones || !(Number(section.lengthM) > 0)) {
                valid = false;
                break;
            }
            const posBytes = fromBase64(section.positions);
            const raw = new Int16Array(posBytes.buffer, posBytes.byteOffset, posBytes.byteLength / 2);
            const positions = new Float32Array(raw.length);
            for (let i = 0; i < raw.length; i += 1) positions[i] = raw[i] * scale;
            const tones = fromBase64(section.tones);
            if (tones.length * 9 !== positions.length) {
                valid = false;
                break;
            }
            for (let tri = 0; tri < tones.length; tri += 1) {
                if (!wheelTone[tones[tri]]) continue;
                for (let k = 0; k < 3; k += 1) {
                    const b = tri * 9 + k * 3;
                    const y = positions[b + 1];
                    const az = Math.abs(positions[b + 2]);
                    if (y >= 0 && y <= 0.78 && az >= 0.35 && az <= 0.95) {
                        wheelZSum += az;
                        wheelZCount += 1;
                    }
                }
            }
            decodedRaw.push({ lengthM: Number(section.lengthM), positions, tones });
        }
        if (!valid || !decodedRaw.length) continue;

        const authoredHalfGauge = wheelZCount > 0 ? (wheelZSum / wheelZCount) : targetHalfGauge;
        const gaugeDelta = authoredHalfGauge - targetHalfGauge;

        const sections = [];
        for (const rawSec of decodedRaw) {
            const { positions, tones, lengthM } = rawSec;
            const vertCount = positions.length / 3;
            const colors = new Float32Array(positions.length);
            const emit = new Float32Array(vertCount);

            for (let tri = 0; tri < tones.length; tri += 1) {
                const tone = tones[tri];
                const rgb = palette[tone] || [0.5, 0.5, 0.5];
                const em = emitByTone[tone] || 0;
                const isWheel = wheelTone[tone] === 1;
                const isBogie = bogieTone[tone] === 1;
                const vBase = tri * 3;
                emit[vBase] = em;
                emit[vBase + 1] = em;
                emit[vBase + 2] = em;
                const cBase = tri * 9;
                for (let k = 0; k < 3; k += 1) {
                    const pBase = cBase + k * 3;
                    colors[pBase] = rgb[0];
                    colors[pBase + 1] = rgb[1];
                    colors[pBase + 2] = rgb[2];
                    // Fit wheel rims and outer bogie sideframes to exact track gauge.
                    if (Math.abs(gaugeDelta) > 0.015) {
                        const y = positions[pBase + 1];
                        const z = positions[pBase + 2];
                        const az = Math.abs(z);
                        if ((isWheel && y <= 0.78 && az >= 0.35)
                            || (isBogie && y <= 0.68 && az >= 0.48 && az <= 0.98)) {
                            const sign = z >= 0 ? 1 : -1;
                            const newAz = Math.max(0.25, az - gaugeDelta);
                            positions[pBase + 2] = sign * newAz;
                        }
                    }
                }
            }

            const geometry = new THREE.BufferGeometry();
            geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
            geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3));
            geometry.setAttribute('aTramEmit', new THREE.BufferAttribute(emit, 1));
            geometry.computeVertexNormals();
            sections.push({ lengthM, geometry });
        }

        const couplingGapM = sections.length === 2 && sections[0].lengthM >= 12.5 ? 1.0 : 0;
        const totalLength = sections.reduce((sum, s) => sum + s.lengthM, 0)
            + couplingGapM * Math.max(0, sections.length - 1);
        out.push({ id, sections, couplingGapM, totalLength });
    }
    return out;
}

// Builds detailed Blender road-fleet meshes with wheels cleanly extracted into a
// centered `wheelGeo` so all 4 wheels spin and front wheels visibly steer into corners.
function buildRoadFleetGeometries(doc, spec) {
    if (!doc || !Array.isArray(doc.groups) || !(doc.length > 0) || !doc.materials) return null;
    let bodyHalfWidth = 0;
    let bottom = Infinity;
    for (const grp of doc.groups) {
        const p = grp.positions;
        if (!Array.isArray(p) || !p.length || !Array.isArray(grp.indices)) return null;
        const shell = /^(Paint_|White$|RoofGrey$)/.test(grp.material);
        for (let i = 0; i < p.length; i += 3) {
            if (shell) bodyHalfWidth = Math.max(bodyHalfWidth, Math.abs(p[i]));
            if (p[i + 2] < bottom) bottom = p[i + 2];
        }
    }
    if (!(bodyHalfWidth > 0) || !Number.isFinite(bottom)) return null;
    const widthScale = spec.widthM / (bodyHalfWidth * 2);
    const lengthScale = spec.lengthM / doc.length;

    // Locate front/rear wheel well centers from Rubber vertices (transformed to +X fwd, +Y up, +Z right).
    let frontXSum = 0, frontCount = 0;
    let rearXSum = 0, rearCount = 0;
    let trackZSum = 0, trackZCount = 0;
    let maxWheelY = 0;
    const rubGrp = doc.groups.find(g => g.material === 'Rubber');
    if (rubGrp) {
        const rp = rubGrp.positions;
        for (let i = 0; i < rp.length; i += 3) {
            const x = rp[i + 1] * lengthScale;
            const y = (rp[i + 2] - bottom) * lengthScale;
            const z = rp[i] * widthScale;
            if (y > maxWheelY) maxWheelY = y;
            trackZSum += Math.abs(z);
            trackZCount += 1;
            if (x > 0) { frontXSum += x; frontCount += 1; }
            else { rearXSum += x; rearCount += 1; }
        }
    }
    const hasWheels = frontCount > 0 && rearCount > 0 && maxWheelY > 0.25;
    const wheelRadius = hasWheels ? maxWheelY * 0.5 : 0.34;
    const frontAxleX = hasWheels ? frontXSum / frontCount : spec.wheelBaseM * 0.5;
    const rearAxleX = hasWheels ? rearXSum / rearCount : -spec.wheelBaseM * 0.5;
    const wheelHalfTrack = hasWheels ? trackZSum / trackZCount : spec.widthM * 0.43;

    const inWheelWell = (cx, cy, cz) => {
        if (!hasWheels) return false;
        if (cy > maxWheelY + 0.05) return false;
        if (Math.abs(cz) < wheelHalfTrack - 0.22) return false;
        return Math.abs(cx - frontAxleX) <= wheelRadius + 0.08
            || Math.abs(cx - rearAxleX) <= wheelRadius + 0.08;
    };
    const isFrontLeftWheel = (cx, cy, cz) => (
        hasWheels
        && cy <= maxWheelY + 0.05
        && cz < -(wheelHalfTrack - 0.22)
        && Math.abs(cx - frontAxleX) <= wheelRadius + 0.08
    );

    const bodyParts = [];
    const detailParts = [];
    const lightParts = [];
    const wheelParts = [];

    for (const grp of doc.groups) {
        const srcPos = grp.positions;
        const srcIdx = grp.indices;
        const name = grp.material;
        const rgb = doc.materials[name]?.color || [0.5, 0.5, 0.5];
        const canContainWheel = hasWheels && (name === 'Rubber' || name === 'Chrome' || name === 'Steel' || name === 'Trim');

        // Proper rotation (det = +1, preserves outward winding):
        // Blender +Y nose / +Z up / +X right -> BakedLife +X nose / +Y up / +Z right.
        const transformed = new Float32Array(srcPos.length);
        for (let i = 0; i < srcPos.length; i += 3) {
            transformed[i] = srcPos[i + 1] * lengthScale;
            transformed[i + 1] = (srcPos[i + 2] - bottom) * lengthScale;
            transformed[i + 2] = srcPos[i] * widthScale;
        }

        if (canContainWheel) {
            const keepIdx = [];
            const flWheelIdx = [];
            for (let t = 0; t < srcIdx.length; t += 3) {
                const i0 = srcIdx[t] * 3;
                const i1 = srcIdx[t + 1] * 3;
                const i2 = srcIdx[t + 2] * 3;
                const cx = (transformed[i0] + transformed[i1] + transformed[i2]) / 3;
                const cy = (transformed[i0 + 1] + transformed[i1 + 1] + transformed[i2 + 1]) / 3;
                const cz = (transformed[i0 + 2] + transformed[i1 + 2] + transformed[i2 + 2]) / 3;
                if (inWheelWell(cx, cy, cz)) {
                    if (isFrontLeftWheel(cx, cy, cz)) {
                        flWheelIdx.push(srcIdx[t], srcIdx[t + 1], srcIdx[t + 2]);
                    }
                } else {
                    keepIdx.push(srcIdx[t], srcIdx[t + 1], srcIdx[t + 2]);
                }
            }
            if (flWheelIdx.length >= 3) {
                const wg = buildCompactSubsetGeometry(transformed, flWheelIdx, -frontAxleX, -wheelRadius, wheelHalfTrack);
                wheelParts.push([wg, rgb]);
            }
            if (keepIdx.length >= 3) {
                const kg = buildCompactSubsetGeometry(transformed, keepIdx, 0, 0, 0);
                detailParts.push([kg, rgb]);
            }
            continue;
        }

        const g = new THREE.BufferGeometry();
        g.setAttribute('position', new THREE.BufferAttribute(transformed, 3));
        g.setIndex(srcIdx);
        g.computeVertexNormals();
        if (name.startsWith('Paint_')) bodyParts.push([g, [1, 1, 1]]);
        else if (name === 'Lamp') lightParts.push([g, [1.0, 0.96, 0.84]]);
        else if (name === 'TailLamp') lightParts.push([g, [0.95, 0.12, 0.10]]);
        else if (name === 'Glass') detailParts.push([g, [0.055, 0.085, 0.125]]);
        else detailParts.push([g, rgb]);
    }

    if (!bodyParts.length || !detailParts.length) {
        for (const [g] of [...bodyParts, ...detailParts, ...lightParts, ...wheelParts]) g.dispose();
        return null;
    }
    const bodyGeo = mergeLinearColoredParts(bodyParts);
    const detailsGeo = mergeLinearColoredParts(detailParts);
    const lightsGeo = lightParts.length ? mergeLinearColoredParts(lightParts) : null;
    const wheelGeo = wheelParts.length ? mergeLinearColoredParts(wheelParts) : null;

    return {
        bodyGeo,
        detailsGeo,
        lightsGeo,
        wheelGeo,
        wheelMeta: {
            frontAxleX,
            rearAxleX,
            wheelRadius,
            wheelHalfTrack,
        },
        dispose() {
            bodyGeo.dispose();
            detailsGeo.dispose();
            lightsGeo?.dispose();
            wheelGeo?.dispose();
        },
    };
}

function buildCompactSubsetGeometry(posArray, triIndices, offX, offY, offZ) {
    const remap = new Map();
    const outPos = [];
    const outIdx = [];
    for (let i = 0; i < triIndices.length; i += 1) {
        const oldV = triIndices[i];
        let newV = remap.get(oldV);
        if (newV == null) {
            newV = outPos.length / 3;
            remap.set(oldV, newV);
            outPos.push(
                posArray[oldV * 3] + offX,
                posArray[oldV * 3 + 1] + offY,
                posArray[oldV * 3 + 2] + offZ,
            );
        }
        outIdx.push(newV);
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(outPos, 3));
    g.setIndex(outIdx);
    g.computeVertexNormals();
    return g;
}

function createFarCarGeometries() {
    const carBodyGeo = mergeColoredParts([
        createColoredBox(4.25, 0.64, 1.82, 0, 0.62, 0, 0xffffff),
        createColoredBox(2.25, 0.56, 1.56, -0.22, 1.18, 0, 0xf2f4f6),
        createColoredBox(2.32, 0.44, 1.60, -0.22, 1.16, 0, 0x26323e),
        createColoredBox(4.32, 0.22, 1.76, 0, 0.28, 0, 0x282c30),
        createColoredCyl(0.32, 0.32, 0.22, 8, 1.28, 0.32, -0.88, 0x1d2024, Math.PI / 2),
        createColoredCyl(0.32, 0.32, 0.22, 8, 1.28, 0.32, 0.88, 0x1d2024, Math.PI / 2),
        createColoredCyl(0.32, 0.32, 0.22, 8, -1.28, 0.32, -0.88, 0x1d2024, Math.PI / 2),
        createColoredCyl(0.32, 0.32, 0.22, 8, -1.28, 0.32, 0.88, 0x1d2024, Math.PI / 2),
    ]);
    const carLightsGeo = mergeColoredParts([
        createColoredBox(0.08, 0.16, 0.28, 2.14, 0.66, -0.60, 0xfff5d6),
        createColoredBox(0.08, 0.16, 0.28, 2.14, 0.66, 0.60, 0xfff5d6),
        createColoredBox(0.08, 0.15, 0.28, -2.14, 0.68, -0.62, 0xe82820),
        createColoredBox(0.08, 0.15, 0.28, -2.14, 0.68, 0.62, 0xe82820),
    ]);
    return {
        carBodyGeo,
        carLightsGeo,
        dispose() {
            carBodyGeo.dispose();
            carLightsGeo.dispose();
        },
    };
}

// Lanes inside a junction are often only a metre or two long. They carry no
// spawns, but every route through the junction runs over them.
const ROAD_EDGE_MIN_M = 0.5;

export function projectNetworkPaths(rawList, anchorLon, anchorLat, { minLenM = 12 } = {}) {
    const out = [];
    for (const item of rawList || []) {
        const coords = item?.coords;
        if (!Array.isArray(coords) || coords.length < 2) {
            out.push(null);
            continue;
        }
        const pts = new Float32Array(coords.length * 2);
        const cum = new Float32Array(coords.length);
        let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
        let total = 0;
        for (let i = 0; i < coords.length; i += 1) {
            const p = geoToLocal(coords[i][0], coords[i][1], anchorLon, anchorLat);
            pts[i * 2] = p.x;
            pts[i * 2 + 1] = p.z;
            if (p.x < minX) minX = p.x;
            if (p.x > maxX) maxX = p.x;
            if (p.z < minZ) minZ = p.z;
            if (p.z > maxZ) maxZ = p.z;
            if (i > 0) {
                total += Math.hypot(p.x - pts[(i - 1) * 2], p.z - pts[(i - 1) * 2 + 1]);
            }
            cum[i] = total;
        }
        if (total >= minLenM) {
            out.push({
                pts,
                cum,
                total,
                minX,
                maxX,
                minZ,
                maxZ,
                next: Array.isArray(item.next) ? item.next : [],
                nextMeta: item.nextMeta && typeof item.nextMeta === 'object' ? item.nextMeta : null,
                stops: Array.isArray(item.stops) ? item.stops : [],
                hw: item.hw || 'residential',
                oneway: item.oneway === true,
                isBridge: item.isBridge === true,
                isRoundabout: item.isRoundabout === true,
                key: item.key ?? null,
                osmId: item.osmId || null,
                laneId: item.laneId || null,
                sectionId: item.sectionId || null,
                widthM: finiteOrNull(item.widthM) ?? 3.2,
                speedKph: finiteOrNull(item.speedKph),
                leftClearM: finiteOrNull(item.leftClearM) ?? 0,
                rightClearM: finiteOrNull(item.rightClearM) ?? 0,
                turn: item.turn || null,
                tunnelFlags: Array.isArray(item.tunnelFlags) && item.tunnelFlags.length === coords.length
                    ? Uint8Array.from(item.tunnelFlags)
                    : null,
                bridgeFlags: Array.isArray(item.bridgeFlags) && item.bridgeFlags.length === coords.length
                    ? Uint8Array.from(item.bridgeFlags)
                    : null,
            });
        } else {
            out.push(null);
        }
    }
    // A path dropped above must not stay reachable: a vehicle sent to a missing
    // path never leaves the end of the one it is on.
    for (const path of out) {
        if (path) path.next = path.next.filter(item => out[Array.isArray(item) ? item[0] : item]);
    }
    return out;
}

function mulberry32(seed) {
    let a = seed >>> 0;
    return () => {
        a |= 0;
        a = (a + 0x6d2b79f5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

function pathNearPoint(p, x, z, radius) {
    return p && x >= p.minX - radius && x <= p.maxX + radius && z >= p.minZ - radius && z <= p.maxZ + radius;
}

function nearestOnPath({ pts, cum }, x, z) {
    let best = { distanceM: Infinity };
    for (let k = 0; k + 1 < cum.length; k += 1) {
        const ax = pts[k * 2], az = pts[k * 2 + 1];
        const dx = pts[k * 2 + 2] - ax, dz = pts[k * 2 + 3] - az;
        const lengthM = Math.hypot(dx, dz);
        if (!lengthM) continue;
        const t = Math.max(0, Math.min(1, ((x - ax) * dx + (z - az) * dz) / (lengthM * lengthM)));
        const distanceM = Math.hypot(ax + dx * t - x, az + dz * t - z);
        if (distanceM < best.distanceM) best = { distanceM, alongM: cum[k] + lengthM * t, tx: dx / lengthM, tz: dz / lengthM };
    }
    return best;
}

function pickWeightedTramModelIndex(count, r) {
    if (count <= 1) return 0;
    if (count === 2) return r < 0.65 ? 0 : 1;
    if (r < 0.42) return 0;
    if (r < 0.64) return 1;
    if (r < 0.78) return 2;
    const rem = count - 3;
    if (rem <= 0) return count - 1;
    return 3 + Math.min(rem - 1, Math.floor(((r - 0.78) / 0.22) * rem));
}

function pickRoadFleetSpecIndex(r) {
    let acc = 0;
    for (let i = 0; i < ROAD_FLEET_SPECS.length; i += 1) {
        acc += ROAD_FLEET_SPECS[i].weight;
        if (r <= acc) return i;
    }
    return 0;
}

// Samples a position across a chain of up to 3 connected directed edges (prev -> cur -> next)
// so articulated multi-section trams glide smoothly across junction switches without snapping.
function sampleTramChain(edges, prevIdx, curIdx, nextIdx, distOnCur, out) {
    const cur = edges[curIdx];
    if (!cur) return false;
    if (distOnCur < 0) {
        const prev = prevIdx >= 0 ? edges[prevIdx] : null;
        if (prev) return sampleLocalPolyline(prev, Math.max(0, prev.total + distOnCur), out);
        return sampleLocalPolyline(cur, 0, out);
    }
    if (distOnCur > cur.total) {
        const next = nextIdx >= 0 ? edges[nextIdx] : null;
        if (next) return sampleLocalPolyline(next, Math.min(next.total, distOnCur - cur.total), out);
        return sampleLocalPolyline(cur, cur.total, out);
    }
    return sampleLocalPolyline(cur, distOnCur, out);
}

// Builds a smooth 7-point turn connector bridging edgeA end into edgeB(targetDist),
// preferring exact compiled lane-topology connection geometry when present.
function buildTurnConnector(edgeA, edgeB, targetDist, outArc, targetEdgeIdx = -1) {
    const topoPts = targetEdgeIdx >= 0 ? edgeA?.nextMeta?.[targetEdgeIdx]?.points : null;
    if (Array.isArray(topoPts) && topoPts.length >= 2) {
        const cumSrc = [0];
        let srcTotal = 0;
        for (let i = 1; i < topoPts.length; i += 1) {
            srcTotal += Math.hypot(topoPts[i][0] - topoPts[i - 1][0], topoPts[i][1] - topoPts[i - 1][1]);
            cumSrc.push(srcTotal);
        }
        if (srcTotal >= 0.4 && srcTotal <= 85) {
            const steps = 6;
            const pts = outArc.pts;
            const cum = outArc.cum;
            let total = 0;
            for (let k = 0; k <= steps; k += 1) {
                const targetS = (srcTotal * k) / steps;
                let lo = 1;
                while (lo < cumSrc.length - 1 && cumSrc[lo] < targetS) lo += 1;
                const span = cumSrc[lo] - cumSrc[lo - 1] || 1;
                const f = Math.max(0, Math.min(1, (targetS - cumSrc[lo - 1]) / span));
                const x = topoPts[lo - 1][0] + (topoPts[lo][0] - topoPts[lo - 1][0]) * f;
                const z = topoPts[lo - 1][1] + (topoPts[lo][1] - topoPts[lo - 1][1]) * f;
                pts[k * 2] = x;
                pts[k * 2 + 1] = z;
                if (k > 0) total += Math.hypot(x - pts[(k - 1) * 2], z - pts[(k - 1) * 2 + 1]);
                cum[k] = total;
            }
            outArc.total = total;
            outArc.resumeDist = targetDist;
            outArc.isBridge = Boolean(edgeA.isBridge || edgeB.isBridge);
            return total >= 0.4;
        }
    }
    const aSample = { x: 0, z: 0, tx: 1, tz: 0 };
    const bSample = { x: 0, z: 0, tx: 1, tz: 0 };
    const setbackA = Math.min(5.0, edgeA.total * 0.28);
    const startA = Math.max(0, edgeA.total - setbackA);
    const endB = Math.min(edgeB.total - 2.0, targetDist + Math.min(5.0, (edgeB.total - targetDist) * 0.28));
    if (!sampleLocalPolyline(edgeA, startA, aSample) || !sampleLocalPolyline(edgeB, Math.max(targetDist, endB), bSample)) {
        return false;
    }
    const p0x = aSample.x, p0z = aSample.z;
    const p2x = bSample.x, p2z = bSample.z;
    const chord = Math.hypot(p2x - p0x, p2z - p0z);
    if (chord < 0.8 || chord > 34) return false;

    // Intersect incoming and outgoing tangent rays for a natural smooth corner control point.
    const det = aSample.tx * bSample.tz - aSample.tz * bSample.tx;
    let cx = (p0x + p2x) * 0.5;
    let cz = (p0z + p2z) * 0.5;
    if (Math.abs(det) > 0.08) {
        const dx = p2x - p0x;
        const dz = p2z - p0z;
        const s = (dx * bSample.tz - dz * bSample.tx) / det;
        if (s > 0.5 && s < chord * 1.4) {
            cx = p0x + aSample.tx * s;
            cz = p0z + aSample.tz * s;
        }
    }

    const steps = 6;
    const pts = outArc.pts;
    const cum = outArc.cum;
    let total = 0;
    for (let k = 0; k <= steps; k += 1) {
        const u = k / steps;
        const mu = 1 - u;
        const x = mu * mu * p0x + 2 * mu * u * cx + u * u * p2x;
        const z = mu * mu * p0z + 2 * mu * u * cz + u * u * p2z;
        pts[k * 2] = x;
        pts[k * 2 + 1] = z;
        if (k > 0) total += Math.hypot(x - pts[(k - 1) * 2], z - pts[(k - 1) * 2 + 1]);
        cum[k] = total;
    }
    outArc.total = total;
    outArc.resumeDist = Math.max(targetDist, endB);
    outArc.isBridge = Boolean(edgeA.isBridge || edgeB.isBridge);
    return total >= 0.8;
}

function createInstancedStyleMesh(geometry, material, maxCount, name) {
    const geo = geometry.clone();
    const skinAttr = new THREE.InstancedBufferAttribute(new Float32Array(maxCount * 3), 3);
    const hairAttr = new THREE.InstancedBufferAttribute(new Float32Array(maxCount * 3), 3);
    geo.setAttribute('aSkinRgb', skinAttr);
    geo.setAttribute('aHairRgb', hairAttr);
    const mesh = new THREE.InstancedMesh(geo, material, maxCount);
    mesh.name = name;
    mesh.frustumCulled = false;
    mesh.castShadow = false;
    mesh.receiveShadow = true;
    mesh.count = 0;
    return { mesh, geo, skinAttr, hairAttr };
}

// The middle of a train keeps half its length from the end of the track, so every car stays on it.
const trainDistWithin = (path, dist) => (path.total <= HZ_7022_HALF_LENGTH_M * 2
    ? path.total * 0.5
    : Math.max(HZ_7022_HALF_LENGTH_M, Math.min(path.total - HZ_7022_HALF_LENGTH_M, dist)));

// How far from a boat the nearest shore is looked for; the widest lake and river are narrower.
const BOAT_SHORE_REACH_M = 300;

export function createBakedCityLife({
    network,
    projectTracks = [],
    tramModels = null,
    tramGaugeM = null,
    anchorLon,
    anchorLat,
    root,
    facadeUniforms,
    sampleGroundY,
    sampleBridgeY = null,
    sampleRailY = null,
    sampleWaterY = null,
    getNearbyProps = null,
    getExternalVehiclesNear = null,
    conversationCityId = null,
    signal = null,
}) {
    if (!network) return null;
    const conversations = pedestrianConversationsForCity(conversationCityId);
    const sampleTrainRailY = typeof sampleRailY === 'function' ? sampleRailY : sampleGroundY;
    // Unified surface-height sampler for cars, trams, cyclists, pedestrians, and dogs.
    // Keeps traffic riding/walking solidly on overpass bridgeDecks (including turn arcs
    // and bridge approach seams) without pulling traffic passing underneath upward.
    const sampleRoadSurfaceY = (x, z, isBridge, prevY, fallbackX = x, fallbackZ = z) => {
        const maxY = Number.isFinite(prevY) ? prevY + 2.8 : Infinity;
        const bY = sampleBridgeY
            ? (sampleBridgeY(x, z, maxY)
                ?? ((fallbackX !== x || fallbackZ !== z) ? sampleBridgeY(fallbackX, fallbackZ, maxY) : null))
            : null;
        const gY = sampleGroundY(x, z);
        if (isBridge) {
            if (Number.isFinite(bY)) return bY;
            // One who got onto the ground or the river below goes back up to the deck.
            const deckY = Number.isFinite(gY) && Number.isFinite(maxY) ? sampleBridgeY?.(x, z) : null;
            if (Number.isFinite(deckY)) return deckY;
            // Never plunge > 2.5 m off an overpass onto lower tracks if one probe grazes a joint.
            if (Number.isFinite(prevY) && Number.isFinite(gY) && prevY - gY > 2.5) return prevY;
            return gY;
        }
        if (Number.isFinite(bY)) {
            // Beneath an abutment/deck overhang where headroom < 4.2 m, `gY` is the sloped
            // under-girder earth bank, not a separate lower roadway — always ride the deck!
            if (!Number.isFinite(gY) || (bY >= gY - 0.25 && bY - gY < 4.2)) return bY;
            // Across full-clearance spans, stay on the deck if it continues our current elevation.
            if (Number.isFinite(prevY)) {
                const db = Math.abs(bY - prevY);
                const dg = Math.abs(gY - prevY);
                if (db < 2.5 && db + 0.35 < dg) return bY;
            }
        }
        return gY;
    };

    // The network in scene metres. Prefers the v2 directed tramGraph / roadGraph over v1 polylines.
    function projectArea(area) {
        const rawTramEdges = area.tramGraph?.edges?.length ? area.tramGraph.edges : (area.trams || []);
        const rawRoadEdges = area.roadGraph?.edges?.length ? area.roadGraph.edges : (area.roads || []);
        return {
            trams: alignTramPaths(
                projectNetworkPaths(rawTramEdges, anchorLon, anchorLat, { minLenM: 2 }),
                projectTracks,
                { anchorLon, anchorLat, gaugeM: Number(tramGaugeM) || Number(area.tramGaugeM) || 1 },
            ),
            trains: projectTrainPaths(area.trains),
            roads: projectNetworkPaths(rawRoadEdges, anchorLon, anchorLat, { minLenM: ROAD_EDGE_MIN_M }),
            walks: projectNetworkPaths(area.walks, anchorLon, anchorLat, { minLenM: 18 }).filter(Boolean),
        };
    }

    function projectTrainPaths(routes) {
        const trainPaths = projectNetworkPaths(routes, anchorLon, anchorLat, { minLenM: HZ_7022_HALF_LENGTH_M * 2 + 10 }).filter(Boolean);
        // Smooth live train trajectories with the exact same quadratic Bézier curve fillets as the baked rails!
        for (const tp of trainPaths) {
            const n = tp.cum.length;
            if (n < 3) continue;
            const rawPts = [];
            for (let i = 0; i < n; i += 1) rawPts.push([tp.pts[i * 2], tp.pts[i * 2 + 1]]);
            const { pts: sPts, flags: sFlags } = smoothRailPolyline(rawPts, {
                maxFilletM: 14.0,
                minTurnDeg: 2.0,
                sampleSpacingM: 1.8,
                flags: [tp.tunnelFlags, tp.bridgeFlags],
            });
            if (sPts.length >= 2) {
                const newPts = new Float32Array(sPts.length * 2);
                const newCum = new Float32Array(sPts.length);
                let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity, tot = 0;
                for (let i = 0; i < sPts.length; i += 1) {
                    const [x, z] = sPts[i];
                    newPts[i * 2] = x;
                    newPts[i * 2 + 1] = z;
                    if (x < minX) minX = x;
                    if (x > maxX) maxX = x;
                    if (z < minZ) minZ = z;
                    if (z > maxZ) maxZ = z;
                    if (i > 0) tot += Math.hypot(x - sPts[i - 1][0], z - sPts[i - 1][1]);
                    newCum[i] = tot;
                }
                tp.pts = newPts;
                tp.cum = newCum;
                tp.total = tot;
                tp.minX = minX; tp.maxX = maxX; tp.minZ = minZ; tp.maxZ = maxZ;
                if (sFlags?.[0]) tp.tunnelFlags = Uint8Array.from(sFlags[0]);
                if (sFlags?.[1]) tp.bridgeFlags = Uint8Array.from(sFlags[1]);
            }
        }
        enforceRightHandDoubleTrack(trainPaths);
        return trainPaths;
    }

    const roadbedOf = (edges) => {
        const segments = [];
        for (const e of edges) {
            if (!e || e.cum.length < 2) continue;
            const points = Array.from(e.cum, (_, k) => [e.pts[k * 2], e.pts[k * 2 + 1]]);
            const widthM = Math.max(
                3.4,
                (Number(e.widthM) || 3.2) + (Number(e.leftClearM) || 0) + (Number(e.rightClearM) || 0),
            );
            segments.push({ points, widthM });
        }
        return segments.length ? new RoadbedSpace(segments) : null;
    };

    // These lists are changed in place when an area joins the network (joinArea), and a path keeps
    // its index while it exists; one that was dropped is null.
    const { trams: tramEdges, trains: trainPaths, roads: roadEdges, walks: walkPaths } = projectArea(network);
    let tramEdgesInto = incomingEdges(tramEdges);
    let roadbedSpace = roadbedOf(roadEdges);

    const validTramIndices = [];
    const connectedTramIndices = [];
    const validRoadIndices = [];
    const connectedRoadIndices = [];
    const listUsable = (edges, minConnectedM, valid, connected) => {
        valid.length = 0;
        connected.length = 0;
        edges.forEach((edge, i) => {
            if (!edge || edge.retired) return;
            valid.push(i);
            if (edge.next.length > 0 && edge.total >= minConnectedM) connected.push(i);
        });
    };
    const listUsableEdges = () => {
        listUsable(tramEdges, 12, validTramIndices, connectedTramIndices);
        listUsable(roadEdges, 25, validRoadIndices, connectedRoadIndices);
    };
    listUsableEdges();

    if (!validTramIndices.length && !validRoadIndices.length && !walkPaths.length) return null;

    const resolvedTramGaugeM = Number(tramGaugeM) || Number(network.tramGaugeM) || 1.0;
    // Models and meshes do not depend on what this area holds: one that joins later may have the rest.
    const decodedTrams = decodeArticulatedTramModels(tramModels, resolvedTramGaugeM);
    const geos = createFarCarGeometries();
    const pedDogAssets = createPedestrianAndDogAssets();
    const rng = mulberry32(20261223);

    // Preload recorded CC0 dog barks, car horns, emergency sirens, street conversations,
    // and enable synthesized tram bell cues cleanly once audio unlocks.
    preloadDogSfx();
    preloadHonkSfx();
    preloadSirens();
    preloadPedestrianConversations();
    startTramSounds();

    const opaqueMat = new THREE.MeshLambertMaterial({ vertexColors: true });
    opaqueMat.name = 'BakedLifeOpaque';
    const pedStyleMat = createPedestrianStyleMaterial();
    const dogCoatMat = createDogCoatMaterial();
    const leashMat = new THREE.MeshLambertMaterial({ color: 0x26211e });
    leashMat.name = 'BakedDogLeash';

    // Shared material for articulated multi-section trams (windows glow warm at night,
    // headlights glow warm white, taillights glow red, all synced to uBakedNight).
    const tramArticMat = new THREE.MeshStandardMaterial({
        vertexColors: true,
        roughness: 0.40,
        metalness: 0.16,
        side: THREE.DoubleSide,
    });
    tramArticMat.name = 'BakedArticulatedTram';
    tramArticMat.onBeforeCompile = (shader) => {
        shader.uniforms.uBakedNight = facadeUniforms.uBakedNight;
        shader.vertexShader = shader.vertexShader
            .replace('#include <common>', '#include <common>\nattribute float aTramEmit;\nvarying float vTramEmit;')
            .replace('#include <begin_vertex>', '#include <begin_vertex>\nvTramEmit = aTramEmit;');
        shader.fragmentShader = shader.fragmentShader
            .replace('#include <common>', '#include <common>\nuniform float uBakedNight;\nvarying float vTramEmit;')
            .replace(
                '#include <roughnessmap_fragment>',
                `#include <roughnessmap_fragment>
                if (vTramEmit > 0.5 && vTramEmit < 1.5) {
                    roughnessFactor = 0.14;
                }`,
            )
            .replace(
                '#include <emissivemap_fragment>',
                `#include <emissivemap_fragment>
                if (vTramEmit > 0.5 && vTramEmit < 1.5) {
                    totalEmissiveRadiance += vec3(0.95, 0.78, 0.45) * (0.04 + 0.78 * uBakedNight);
                } else if (vTramEmit >= 1.5 && vTramEmit < 2.5) {
                    totalEmissiveRadiance += vec3(1.0, 0.95, 0.80) * (0.28 + 1.35 * uBakedNight);
                } else if (vTramEmit >= 2.5) {
                    totalEmissiveRadiance += vec3(0.95, 0.10, 0.08) * (0.25 + 1.20 * uBakedNight);
                }`,
            );
    };
    tramArticMat.customProgramCacheKey = () => 'baked-artic-tram-v1';

    const fleetBodyMat = new THREE.MeshStandardMaterial({
        vertexColors: true,
        roughness: 0.28,
        metalness: 0.20,
    });
    fleetBodyMat.name = 'BakedRoadFleetBody';

    const fleetDetailsMat = new THREE.MeshStandardMaterial({
        vertexColors: true,
        roughness: 0.42,
        metalness: 0.18,
    });
    fleetDetailsMat.name = 'BakedRoadFleetDetails';

    const lightsMat = new THREE.MeshBasicMaterial({ vertexColors: true });
    lightsMat.name = 'BakedLifeLights';
    lightsMat.onBeforeCompile = (shader) => {
        shader.uniforms.uBakedNight = facadeUniforms.uBakedNight;
        shader.fragmentShader = shader.fragmentShader
            .replace('#include <common>', '#include <common>\nuniform float uBakedNight;')
            .replace('#include <dithering_fragment>', 'gl_FragColor.rgb *= (0.45 + 1.15 * uBakedNight);\n#include <dithering_fragment>');
    };
    lightsMat.customProgramCacheKey = () => 'baked-life-lights-v1';

    const group = new THREE.Group();
    group.name = 'BakedCityLife';
    root.add(group);

    // Rail vehicles the player's own passes through are drawn by a twin of each of their meshes.
    const createSilhouetteTwin = (source, maxCount) => {
        const twin = new THREE.InstancedMesh(source.geometry, passThroughSilhouetteMaterial(), maxCount);
        twin.name = `${source.name}:pass-through`;
        twin.frustumCulled = false;
        twin.count = 0;
        group.add(twin);
        return twin;
    };

    // 1. Articulated tram InstancedMeshes (1 per model section)
    const articTramPools = [];
    for (const model of decodedTrams) {
        const sectionMeshes = model.sections.map((sec, sIdx) => {
            sec.geometry.computeBoundingBox();
            const bb = sec.geometry.boundingBox;
            sec.roofH = bb ? Math.max(2.6, Math.min(3.8, bb.max.y)) : 3.25;
            sec.halfW = bb ? Math.max(1.05, Math.min(1.35, Math.max(Math.abs(bb.min.z), Math.abs(bb.max.z)))) : 1.16;
            const m = new THREE.InstancedMesh(sec.geometry, tramArticMat, MAX_TRAMS);
            m.name = `BakedTram:${model.id}:s${sIdx}`;
            m.frustumCulled = false;
            m.castShadow = false;
            m.receiveShadow = true;
            m.count = 0;
            group.add(m);
            return m;
        });
        articTramPools.push({
            id: model.id,
            sections: model.sections,
            couplingGapM: model.couplingGapM,
            totalLength: model.totalLength,
            longestM: Math.max(...model.sections.map(sec => sec.lengthM)),
            meshes: sectionMeshes,
            drawn: 0,
            silhouettes: sectionMeshes.map(m => createSilhouetteTwin(m, MAX_TRAMS)),
            silhouettesDrawn: 0,
        });
    }

    const carMesh = new THREE.InstancedMesh(geos.carBodyGeo, opaqueMat, MAX_CARS + MAX_PARKED_CARS);
    const carLightsMesh = new THREE.InstancedMesh(geos.carLightsGeo, lightsMat, MAX_CARS + MAX_PARKED_CARS);
    const carSilhouettes = createSilhouetteTwin(Object.assign(carMesh, { name: 'BakedCarsFar' }), MAX_CAR_SILHOUETTES);

    // Elaborated 3-car articulated HŽ 7022 regional commuter train (3 GPU InstancedMeshes:
    // rear cab, middle coach, lead cab — built lazily on the next frame so startup never
    // stacks pedestrian, tram, and heavy-rail geometry generation into a single tick).
    const trainCarMeshes = [];
    const trainCarSilhouettes = [];
    let trainMeshesPending = trainPaths.length > 0 && typeof document !== 'undefined';
    function ensureTrainCarMeshes() {
        if (!trainMeshesPending) return;
        trainMeshesPending = false;
        try {
            const proto = createHz7022Mesh({ railY: 0, articulated: true });
            const cars = proto?.userData?.cars || [];
            for (let ci = 0; ci < HZ_7022_CAR_COUNT && ci < cars.length; ci += 1) {
                const srcMesh = cars[ci]?.children?.find(c => c.isMesh);
                if (!srcMesh?.geometry || !srcMesh?.material) continue;
                const inst = new THREE.InstancedMesh(srcMesh.geometry, srcMesh.material, MAX_TRAINS);
                inst.name = `BakedTrainCar:${ci}`;
                inst.frustumCulled = false;
                inst.castShadow = true;
                inst.receiveShadow = true;
                inst.count = 0;
                group.add(inst);
                trainCarMeshes.push(inst);
                trainCarSilhouettes.push(createSilhouetteTwin(inst, MAX_TRAINS));
            }
        } catch (err) {
            console.warn('[baked-city-life] failed to build elaborated train instancing:', err?.message || err);
        }
    }

    for (const m of [carMesh, carLightsMesh].filter(Boolean)) {
        m.frustumCulled = false;
        m.castShadow = false;
        m.receiveShadow = true;
        m.count = 0;
        group.add(m);
    }
    if (carLightsMesh) carLightsMesh.name = 'BakedCarLightsFar';

    // 2. Diverse pedestrian InstancedMeshes (4 archetypes + shared trousers/skirt legs + shoulder arms)
    const disposableClonedGeos = [];
    const pedArchetypeMeshes = [];
    let pedLegA = null, pedLegB = null, pedSkirtLegA = null, pedSkirtLegB = null;
    let pedArmA = null, pedArmB = null;
    const dogBreedPools = [];
    let leashMesh = null;

    const PED_POOL_CAP = MAX_PEDS + MAX_BENCH_SITTERS + 32;
    if (pedDogAssets) {
        for (const arch of pedDogAssets.archetypes) {
            const built = createInstancedStyleMesh(arch.bodyGeo, pedStyleMat, PED_POOL_CAP, `BakedPed:${arch.id}`);
            group.add(built.mesh);
            disposableClonedGeos.push(built.geo);
            pedArchetypeMeshes.push({ ...built, skirtLegs: arch.skirtLegs, isChild: arch.isChild, drawn: 0 });
        }
        pedLegA = createInstancedStyleMesh(pedDogAssets.legAGeo, pedStyleMat, PED_POOL_CAP, 'BakedPedLegsA');
        pedLegB = createInstancedStyleMesh(pedDogAssets.legBGeo, pedStyleMat, PED_POOL_CAP, 'BakedPedLegsB');
        pedSkirtLegA = createInstancedStyleMesh(pedDogAssets.skirtLegAGeo, pedStyleMat, PED_POOL_CAP, 'BakedPedSkirtLegsA');
        pedSkirtLegB = createInstancedStyleMesh(pedDogAssets.skirtLegBGeo, pedStyleMat, PED_POOL_CAP, 'BakedPedSkirtLegsB');
        pedArmA = createInstancedStyleMesh(pedDogAssets.armAGeo, pedStyleMat, PED_POOL_CAP, 'BakedPedArmsA');
        pedArmB = createInstancedStyleMesh(pedDogAssets.armBGeo, pedStyleMat, PED_POOL_CAP, 'BakedPedArmsB');
        for (const slot of [pedLegA, pedLegB, pedSkirtLegA, pedSkirtLegB, pedArmA, pedArmB]) {
            group.add(slot.mesh);
            disposableClonedGeos.push(slot.geo);
        }

        const MAX_DOGS = 48;
        for (const breed of pedDogAssets.dogBreeds) {
            const bodyMesh = new THREE.InstancedMesh(breed.bodyGeo, dogCoatMat, MAX_DOGS);
            const legsAMesh = new THREE.InstancedMesh(breed.legsAGeo, dogCoatMat, MAX_DOGS);
            const legsBMesh = new THREE.InstancedMesh(breed.legsBGeo, dogCoatMat, MAX_DOGS);
            bodyMesh.name = `BakedDog:${breed.id}:body`;
            legsAMesh.name = `BakedDog:${breed.id}:legsA`;
            legsBMesh.name = `BakedDog:${breed.id}:legsB`;
            for (const m of [bodyMesh, legsAMesh, legsBMesh]) {
                m.frustumCulled = false;
                m.castShadow = false;
                m.receiveShadow = true;
                m.count = 0;
                group.add(m);
            }
            dogBreedPools.push({
                id: breed.id,
                collarLocal: breed.collarLocal,
                hipY: breed.hipY,
                bodyMesh,
                legsAMesh,
                legsBMesh,
                drawn: 0,
            });
        }
        leashMesh = new THREE.InstancedMesh(pedDogAssets.leashGeo, leashMat, MAX_DOGS);
        leashMesh.name = 'BakedDogLeashes';
        leashMesh.frustumCulled = false;
        leashMesh.castShadow = false;
        leashMesh.receiveShadow = false;
        leashMesh.count = 0;
        group.add(leashMesh);
    }

    // Seated bench legs, animated cyclists, traffic-signal lenses & emergency lightbars
    const pedSeatedLegs = pedDogAssets
        ? createInstancedStyleMesh(pedDogAssets.seatedLegsGeo, pedStyleMat, MAX_BENCH_SITTERS, 'BakedPedSeatedLegs')
        : null;
    const cyclistMesh = pedDogAssets
        ? createInstancedStyleMesh(pedDogAssets.bikeGeo, pedStyleMat, MAX_CYCLISTS, 'BakedCyclists')
        : null;
    const cyclistWheelMesh = pedDogAssets
        ? new THREE.InstancedMesh(pedDogAssets.bikeWheelGeo, opaqueMat, MAX_CYCLISTS * 2)
        : null;
    for (const slot of [pedSeatedLegs, cyclistMesh].filter(Boolean)) {
        group.add(slot.mesh);
        disposableClonedGeos.push(slot.geo);
    }
    if (cyclistWheelMesh) {
        cyclistWheelMesh.name = 'BakedCyclistWheels';
        cyclistWheelMesh.frustumCulled = false;
        cyclistWheelMesh.castShadow = false;
        cyclistWheelMesh.receiveShadow = true;
        cyclistWheelMesh.count = 0;
        group.add(cyclistWheelMesh);
    }

    const signalLensGeo = new THREE.BoxGeometry(0.08, 0.21, 0.21);
    const signalLensMat = new THREE.MeshBasicMaterial({ color: 0xffffff });
    signalLensMat.name = 'BakedTrafficSignalLens';
    const signalLensMesh = new THREE.InstancedMesh(signalLensGeo, signalLensMat, MAX_TRAFFIC_SIGNALS);
    signalLensMesh.name = 'BakedTrafficSignalLenses';
    signalLensMesh.frustumCulled = false;
    signalLensMesh.count = 0;
    group.add(signalLensMesh);

    const lightbarGeo = new THREE.BoxGeometry(0.24, 0.14, 0.56);
    const lightbarMat = new THREE.MeshBasicMaterial({ color: 0xffffff });
    lightbarMat.name = 'BakedEmergencyLightbar';
    const lightbarMesh = new THREE.InstancedMesh(lightbarGeo, lightbarMat, 32);
    lightbarMesh.name = 'BakedEmergencyLightbars';
    lightbarMesh.frustumCulled = false;
    lightbarMesh.count = 0;
    group.add(lightbarMesh);

    const npcBlinkerGeo = new THREE.BoxGeometry(0.14, 0.11, 0.16);
    const npcBlinkerMat = new THREE.MeshBasicMaterial({ color: 0xffaa00 });
    npcBlinkerMat.name = 'BakedNpcBlinkers';
    const npcBlinkerMesh = new THREE.InstancedMesh(npcBlinkerGeo, npcBlinkerMat, MAX_CARS * 2);
    npcBlinkerMesh.name = 'BakedNpcBlinkerLamps';
    npcBlinkerMesh.frustumCulled = false;
    npcBlinkerMesh.count = 0;
    group.add(npcBlinkerMesh);

    const npcBrakeGeo = new THREE.BoxGeometry(0.08, 0.12, 0.28);
    const npcBrakeMat = new THREE.MeshBasicMaterial({ color: 0xff1e1e });
    npcBrakeMat.name = 'BakedNpcBrakeLamps';
    const npcBrakeMesh = new THREE.InstancedMesh(npcBrakeGeo, npcBrakeMat, MAX_CARS * 2);
    npcBrakeMesh.name = 'BakedNpcBrakeLampMeshes';
    npcBrakeMesh.frustumCulled = false;
    npcBrakeMesh.count = 0;
    group.add(npcBrakeMesh);

    // 3. Detailed Blender road fleet (near-field <= 148 m) with spinning & steering wheels.
    // Fetched docs queue into pendingFleetBuilds and compile at most 1 model per frame
    // inside update() so all 9 fleet models never stall a single microtask frame.
    const roadFleetSlots = ROAD_FLEET_SPECS.map(spec => ({
        spec,
        ready: false,
        geos: null,
        bodyMesh: null,
        detailsMesh: null,
        lightsMesh: null,
        wheelMesh: null,
        drawn: 0,
        wheelsDrawn: 0,
    }));
    const pendingFleetBuilds = [];
    let pendingFleetFetches = 0;
    let disposed = false;

    function buildNextPendingFleetModel() {
        if (pendingFleetBuilds.length === 0 || disposed || signal?.aborted) return false;
        const { slot, doc } = pendingFleetBuilds.shift();
        const built = buildRoadFleetGeometries(doc, slot.spec);
        if (!built) return true;
        if (disposed || signal?.aborted) {
            built.dispose();
            return true;
        }
        const maxFleet = MAX_CARS + MAX_PARKED_CARS;
        const bodyMesh = new THREE.InstancedMesh(built.bodyGeo, fleetBodyMat, maxFleet);
        const detailsMesh = new THREE.InstancedMesh(built.detailsGeo, fleetDetailsMat, maxFleet);
        const lightsMesh = built.lightsGeo
            ? new THREE.InstancedMesh(built.lightsGeo, lightsMat, maxFleet) : null;
        const wheelMesh = built.wheelGeo
            ? new THREE.InstancedMesh(built.wheelGeo, fleetDetailsMat, maxFleet * 4) : null;
        bodyMesh.name = `BakedFleet:${slot.spec.id}:body`;
        detailsMesh.name = `BakedFleet:${slot.spec.id}:details`;
        if (lightsMesh) lightsMesh.name = `BakedFleet:${slot.spec.id}:lights`;
        if (wheelMesh) wheelMesh.name = `BakedFleet:${slot.spec.id}:wheels`;
        for (const m of [bodyMesh, detailsMesh, lightsMesh, wheelMesh].filter(Boolean)) {
            m.frustumCulled = false;
            m.castShadow = false;
            m.receiveShadow = true;
            m.count = 0;
            group.add(m);
        }
        slot.geos = built;
        slot.bodyMesh = bodyMesh;
        slot.detailsMesh = detailsMesh;
        slot.lightsMesh = lightsMesh;
        slot.wheelMesh = wheelMesh;
        slot.ready = true;
        return true;
    }

    {
        const studyFetches = new Map();
        const fetchStudyDoc = (study) => {
            if (!studyFetches.has(study)) {
                const url = station3dAssetUrl(`models/vehicles/fleet/${study}.json`);
                studyFetches.set(study, fetch(url, { signal }).then(r => (r.ok ? r.json() : null)).catch(() => null));
            }
            return studyFetches.get(study);
        };
        for (const slot of roadFleetSlots) {
            pendingFleetFetches += 1;
            fetchStudyDoc(slot.spec.study || slot.spec.id)
                .then((doc) => {
                    if (disposed || signal?.aborted || !doc) return;
                    pendingFleetBuilds.push({ slot, doc });
                })
                .catch(() => {})
                .finally(() => {
                    pendingFleetFetches = Math.max(0, pendingFleetFetches - 1);
                });
        }
    }

    // 4. Helpers for picking edges/walkways (outer-ring recycling so nothing pops in!)
    const nearbyEdgeCandidates = [];
    function closestDistOnPath(path, x, z) {
        const pts = path.pts;
        const cum = path.cum;
        const n = cum.length;
        let bestIdx = 0;
        let bestDistSq = Infinity;
        for (let k = 0; k < n; k += 1) {
            const dSq = (pts[k * 2] - x) ** 2 + (pts[k * 2 + 1] - z) ** 2;
            if (dSq < bestDistSq) { bestDistSq = dSq; bestIdx = k; }
        }
        return { dist: cum[bestIdx], distSq: bestDistSq };
    }

    function pickEdge(edges, indices, playerX, playerZ, minR, maxR, spawnGuard = null) {
        nearbyEdgeCandidates.length = 0;
        const minRSq = minR * minR;
        const maxRSq = maxR * maxR;
        for (let k = 0; k < indices.length; k += 1) {
            const idx = indices[k];
            const e = edges[idx];
            if (!pathNearPoint(e, playerX, playerZ, maxR)) continue;
            const c = closestDistOnPath(e, playerX, playerZ);
            if (c.distSq <= maxRSq) {
                nearbyEdgeCandidates.push({ idx, closestDist: c.dist, distSq: c.distSq });
            }
        }
        if (!nearbyEdgeCandidates.length) return null;

        const maxAttempts = spawnGuard?.obbIndex ? 14 : 1;
        const outer = minR > 0 ? nearbyEdgeCandidates.filter(c => c.distSq >= minRSq) : null;
        const pool = (outer && outer.length) ? outer : nearbyEdgeCandidates;
        for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
            const chosen = pool[Math.floor(rng() * pool.length)];
            const edge = edges[chosen.idx];
            let dist;
            if (minR > 0) {
                dist = Math.min(edge.total * 0.2, rng() * 12);
                if (sampleLocalPolyline(edge, dist, sample)) {
                    if ((sample.x - playerX) ** 2 + (sample.z - playerZ) ** 2 < minRSq) {
                        const alt = Math.min(edge.total * 0.85, chosen.closestDist + (rng() < 0.5 ? 1 : -1) * (minR + rng() * 60));
                        dist = Math.max(0, Math.min(edge.total, alt));
                    }
                }
            } else {
                const spread = Math.min(edge.total * 0.5, maxR * 0.8);
                dist = Math.max(0, Math.min(edge.total, chosen.closestDist + (rng() * 2 - 1) * spread));
            }
            if (spawnGuard?.obbIndex && sampleLocalPolyline(edge, dist, sample)) {
                const candPose = {
                    x: sample.x,
                    z: sample.z,
                    fwdX: sample.tx,
                    fwdZ: sample.tz,
                    heading: Math.atan2(sample.tx, sample.tz),
                    lengthM: spawnGuard.lengthM || 4.5,
                    widthM: spawnGuard.widthM || 1.9,
                };
                if (spawnGuard.obbIndex.blocked('spawn', candPose, candPose, null, 0.55)) {
                    continue;
                }
            }
            return { edgeIdx: chosen.idx, dist };
        }
        return null;
    }

    function pickWalkPathAndDist(playerX, playerZ, minR, maxR) {
        nearbyEdgeCandidates.length = 0;
        const minRSq = minR * minR;
        const maxRSq = maxR * maxR;
        for (let k = 0; k < walkPaths.length; k += 1) {
            const p = walkPaths[k];
            if (!pathNearPoint(p, playerX, playerZ, maxR)) continue;
            const c = closestDistOnPath(p, playerX, playerZ);
            if (c.distSq <= maxRSq) {
                nearbyEdgeCandidates.push({ idx: k, closestDist: c.dist, distSq: c.distSq });
            }
        }
        if (!nearbyEdgeCandidates.length) return null;
        if (minR > 0) {
            const outer = nearbyEdgeCandidates.filter(c => c.distSq >= minRSq);
            const pool = outer.length ? outer : nearbyEdgeCandidates;
            const chosen = pool[Math.floor(rng() * pool.length)];
            const p = walkPaths[chosen.idx];
            const side = rng() < 0.5 ? 1 : -1;
            const dist = Math.max(0, Math.min(p.total, chosen.closestDist + side * (minR + rng() * (maxR - minR) * 0.5)));
            return { pathIdx: chosen.idx, dist };
        }
        const chosen = nearbyEdgeCandidates[Math.floor(rng() * nearbyEdgeCandidates.length)];
        const p = walkPaths[chosen.idx];
        const spread = Math.min(p.total * 0.5, maxR * 0.78);
        const dist = Math.max(0, Math.min(p.total, chosen.closestDist + (rng() * 2 - 1) * spread));
        return { pathIdx: chosen.idx, dist };
    }

    // Where the player's tram goes at the end of this edge: over the points as set, or straight on.
    function nextEdgeOfPlayer(t, edgeIdx) {
        const armed = t.armedSwitch && selectPermittedSwitchBranch(edgeIdx, t.armedSwitch);
        if (armed != null && armed !== 0) return armed;
        const end = {};
        const start = {};
        const edge = tramEdges[edgeIdx];
        if (!edge?.next.length || !sampleLocalPolyline(edge, edge.total, end)) return -1;
        const straightness = (idx) => {
            sampleLocalPolyline(tramEdges[idx], 0, start);
            return start.tx * end.tx + start.tz * end.tz + (tramEdges[idx].next.length ? 1 : 0);
        };
        return edge.next.filter(idx => tramEdges[idx]).reduce((a, b) => (a < 0 || straightness(b) > straightness(a) ? b : a), -1);
    }

    function pickNextTramEdge(edgeIdx) {
        const next = tramEdges[edgeIdx]?.next;
        if (!next || !next.length) return -1;
        const valid = next.filter(idx => tramEdges[idx]);
        if (!valid.length) return -1;
        // Prefer outgoing edges that themselves have outgoing continuations (avoid short stubs).
        const continuing = valid.filter(idx => tramEdges[idx].next.length > 0);
        const pool = continuing.length ? continuing : valid;
        return pool[Math.floor(rng() * pool.length)];
    }

    const crossingsOf = edges => new TramCrossings(edges, (tramEdge, distanceM) => {
        const point = { x: 0, z: 0, tx: 1, tz: 0 };
        sampleLocalPolyline(tramEdge, distanceM, point);
        return point;
    });
    let tramCrossings = crossingsOf(tramEdges);

    // The edges a tram will follow for the given distance. Choices made here stay
    // made, so a crossing is claimed on the line the tram then takes.
    function tramRouteAhead(t, aheadM) {
        if (!t.plannedEdges || t.plannedEdges[0] !== t.nextEdgeIdx) {
            t.plannedEdges = t.nextEdgeIdx >= 0 ? [t.nextEdgeIdx] : [];
        }
        let lengthM = tramEdges[t.edgeIdx].total - t.dist;
        for (let i = 0; lengthM < aheadM; i += 1) {
            if (i === t.plannedEdges.length) {
                const onward = t.takesNoTurns ? nextEdgeOfPlayer(t, t.plannedEdges[i - 1]) : null;
                const next = i ? onward ?? pickNextTramEdge(t.plannedEdges[i - 1]) : -1;
                if (next < 0) break;
                t.plannedEdges.push(next);
            }
            lengthM += tramEdges[t.plannedEdges[i]].total;
        }
        return [t.edgeIdx, ...t.plannedEdges];
    }

    // Height of the ground under the rails at a place along the tram's way. For the player's tram it
    // is evened out over a few metres: the road and the trackbed differ by a hand's breadth, which
    // from the cab looks like a jolt.
    const railPoint = {};
    function railHeightOf(t, isBridge, trackAt, distM, evened) {
        const reachM = evened ? EVEN_RAILS_M : 0;
        const heights = [];
        for (let offM = -reachM; offM <= reachM; offM += 1) {
            if (!trackAt(distM + offM, railPoint)) continue;
            heights.push([offM, sampleRoadSurfaceY(railPoint.x, railPoint.z, isBridge, t.lastGroundY)]);
        }
        return evenedHeight(heights, reachM) ?? t.lastGroundY;
    }

    // Samples the rails under, behind and ahead of a tram by distance along its present edge.
    function tramTrackSampler(t, route) {
        t.trail = followTramTrail(t.trail, {
            edges: tramEdges, incoming: tramEdgesInto,
            edgeIdx: t.edgeIdx, prevEdgeIdx: t.prevEdgeIdx, distM: t.dist,
            lengthM: t.totalLength + (t.takesNoTurns ? TRAM_CHASE_BACK_M + 2 : 0),
        });
        return (distM, out) => {
            if (distM < 0) return sampleTramTrail(tramEdges, t.trail, distM, out);
            let pastM = distM;
            let k = 0;
            while (k < route.length - 1 && pastM > tramEdges[route[k]].total) {
                pastM -= tramEdges[route[k]].total;
                k += 1;
            }
            return sampleTramChain(tramEdges, k ? route[k - 1] : t.prevEdgeIdx, route[k], -1, pastM, out);
        };
    }

    // The course of a tram's nose over the next seconds, and over any crossing it has
    // been given even if it still stands, for cars that want to cross.
    function tramWayAhead(t) {
        const reachM = Math.max(t.curSpeed * TRAM_WAY_AHEAD_S, tramCrossings.claimedAheadM(t));
        if (reachM < 1) return [];
        const trackAt = tramTrackSampler(t, tramRouteAhead(t, reachM));
        const way = [];
        for (let k = 0; k <= Math.ceil(reachM / 4); k += 1) {
            const at = {};
            if (!trackAt(t.dist + Math.min(reachM, k * 4), at)) break;
            way.push([at.x, at.z]);
        }
        return way;
    }

    // Where a tram section of this length will stand as the nose moves ahead. In a
    // bend its corners swing out, so the look-out goes by the section, not the rails.
    function sampleTramRoute(t, aheadM, sectionLengthM) {
        const route = tramRouteAhead(t, aheadM);
        const trackAt = tramTrackSampler(t, route);
        const routeM = route.reduce((sum, edgeIdx) => sum + tramEdges[edgeIdx].total, 0) - t.dist;
        const samples = [];
        for (let arcM = 0; arcM <= Math.min(aheadM, routeM); arcM += 1.2) {
            const at = placeOnBogies(sectionLengthM, t.dist + arcM - sectionLengthM * 0.5, trackAt);
            samples.push({ arcM, ...at, heading: Math.atan2(at.fwdX, at.fwdZ) });
        }
        return samples;
    }

    const outgoingRoadEdges = idx => (roadEdges[idx]?.next || []).map(item => (Array.isArray(item) ? item[0] : item));
    let roadCirculationRegions = computeCirculationRegions(validRoadIndices, outgoingRoadEdges);
    let endlessRoadEdges = computeEndlessEdges(validRoadIndices, outgoingRoadEdges);

    function pickNextRoadTransition(edgeIdx, car = null, allowed = null) {
        const curEdge = roadEdges[edgeIdx];
        const next = curEdge?.next;
        if (!next || !next.length) return null;
        const valid = [];
        const curEndSample = { x: 0, z: 0, tx: 1, tz: 0 };
        const hasCurEnd = sampleLocalPolyline(curEdge, curEdge.total, curEndSample);
        const inHeading = hasCurEnd ? Math.atan2(curEndSample.tx, curEndSample.tz) : 0;
        const candSample = { x: 0, z: 0, tx: 1, tz: 0 };

        for (const item of next) {
            const targetIdx = Array.isArray(item) ? item[0] : item;
            const targetDist = Array.isArray(item) ? item[1] : 0;
            const targetEdge = roadEdges[targetIdx];
            if (!targetEdge || (allowed && !allowed(targetIdx))) continue;
            sampleLocalPolyline(targetEdge, targetDist, candSample);
            const outHeading = Math.atan2(candSample.tx, candSample.tz);
            const endPtIdx = Math.max(0, targetEdge.pts.length - 2);
            valid.push({
                id: targetIdx,
                edgeIdx: targetIdx,
                dist: targetDist,
                endX: targetEdge.pts[endPtIdx],
                endZ: targetEdge.pts[endPtIdx + 1],
                turnAngleRad: Math.atan2(Math.sin(outHeading - inHeading), Math.cos(outHeading - inHeading)),
                hasContinuation: targetEdge.next.length > 0,
            });
        }
        if (!valid.length) return null;
        const endless = valid.filter(option => endlessRoadEdges.has(option.edgeIdx));
        const candidates = endless.length ? endless : valid;
        const policy = getNpcDriverPolicy(car?.npcPolicyId || null, { domain: 'road' });
        const picked = policy.chooseNextEdge({
            currentEdgeId: edgeIdx,
            candidates,
            regions: roadCirculationRegions,
            isBus: Boolean(car?.isBus),
            driver: car?.npcDriver || null,
            sampleRandomDestination: (r) => {
                const idx = validRoadIndices[Math.floor(r() * validRoadIndices.length)];
                const e = roadEdges[idx];
                if (!e || e.pts.length < 2) return null;
                return { x: e.pts[e.pts.length - 2], z: e.pts[e.pts.length - 1] };
            },
        }, rng);
        return picked || candidates[Math.floor(rng() * candidates.length)];
    }

    // 5. Initialize agent pools
    let tramSeedPool = [];
    const trams = [];
    function createTrams() {
        if (trams.length || !tramSeedPool.length || !articTramPools.length) return;
        for (let i = 0; i < MAX_TRAMS; i += 1) {
            const edgeIdx = tramSeedPool[i % tramSeedPool.length];
            const modelIdx = pickWeightedTramModelIndex(articTramPools.length, rng());
            const totalLength = articTramPools[modelIdx].totalLength;
            trams.push({
                id: i,
                edgeIdx,
                prevEdgeIdx: -1,
                nextEdgeIdx: pickNextTramEdge(edgeIdx),
                modelIdx,
                totalLength,
                dist: rng() * tramEdges[edgeIdx].total,
                speed: 7.2 + rng() * 2.4,
                curSpeed: 5.5,
                dwellLeft: 0,
                lastStoppedDist: -999,
                active: false,
                headX: 0, headZ: 0,
                tailX: 0, tailZ: 0,
                fwdX: 1, fwdZ: 0,
                heading: 0,
                lastGroundY: NaN,
                bellCooldown: 4 + rng() * 10,
            });
        }
    }

    let roadSeedPool = [];
    // A car starts on a lane it fits on, never across a junction.
    const carSeedPools = new Map();
    const carSeedPool = lengthM => {
        let pool = carSeedPools.get(lengthM);
        if (!pool) {
            pool = roadSeedPool.filter(idx => laneHoldsVehicle(roadEdges[idx].total, lengthM));
            carSeedPools.set(lengthM, pool = pool.length ? pool : roadSeedPool);
        }
        return pool;
    };
    function chooseSeedPools() {
        const endlessSeedIndices = connectedRoadIndices.filter(idx => endlessRoadEdges.has(idx));
        roadSeedPool = [endlessSeedIndices, connectedRoadIndices, validRoadIndices].find(pool => pool.length) || [];
        tramSeedPool = connectedTramIndices.length ? connectedTramIndices : validTramIndices;
        carSeedPools.clear();
    }
    chooseSeedPools();

    const cars = [];
    function createCars() {
        if (cars.length || !roadSeedPool.length) return;
        for (let i = 0; i < MAX_CARS; i += 1) {
            const specIdx = pickRoadFleetSpecIndex(rng());
            const spec = ROAD_FLEET_SPECS[specIdx];
            const seedPool = carSeedPool(spec.lengthM);
            const edgeIdx = seedPool[Math.floor(rng() * seedPool.length)];
            const color = spec.livery === 'bus' ? BUS_PALETTE[Math.floor(rng() * BUS_PALETTE.length)]
                : spec.livery === 'taxi' ? TAXI_PALETTE[Math.floor(rng() * TAXI_PALETTE.length)]
                : spec.livery === 'truck' ? TRUCK_PALETTE[Math.floor(rng() * TRUCK_PALETTE.length)]
                : spec.livery === 'police' ? POLICE_COLOR
                : spec.livery === 'ambulance' ? AMBULANCE_COLOR
                : CAR_PALETTE[Math.floor(rng() * CAR_PALETTE.length)];
            const isEmergency = spec.livery === 'police' || spec.livery === 'ambulance';
            const baseSpeed = isEmergency ? (11.5 + rng() * 3.0)
                : spec.isBus ? (6.8 + rng() * 2.4)
                : spec.livery === 'truck' ? (7.2 + rng() * 2.5)
                : (8.5 + rng() * 4.2);
            cars.push({
                id: i,
                edgeIdx,
                dist: rng() * roadEdges[edgeIdx].total,
                inTurn: false,
                turnDist: 0,
                turnNextEdge: -1,
                turnArc: { pts: new Float32Array(14), cum: new Float32Array(7), total: 0, resumeDist: 0 },
                specIdx,
                lengthM: spec.lengthM,
                widthM: spec.widthM,
                wheelBaseM: spec.wheelBaseM,
                maxYawRate: spec.maxYawRate,
                isBus: spec.isBus,
                livery: spec.livery || null,
                isEmergency,
                roofH: spec.roofH || 1.5,
                speed: baseSpeed,
                curSpeed: baseSpeed,
                yaw: 0,
                yawInit: false,
                steerRad: 0,
                wheelSpin: rng() * Math.PI * 2,
                honkCooldown: 0,
                usesBlinkers: rng() < 0.85,
                blinkerDir: 0, // -1 left, 0 off, +1 right
                isBraking: false,
                waitingAtRed: false,
                waitsForJunction: false,
                blockedByCarId: null,
                blockedByTramId: null,
                routeHold: {},
                queueHops: 0,
                travelledM: 0,
                pullThroughUntilS: 0,
                wedged: false,
                stuckAtFrameStartS: 0,
                needsSpawn: false,
                placed: false,
                plannedNextTr: null,
                crossingRoute: [], // transitions already chosen beyond plannedNextTr
                active: false,
                x: 0, y: 0, z: 0,
                fwdX: 1, fwdZ: 0,
                lastGroundY: NaN,
                color,
            });
        }
    }

    createTrams();
    createCars();

    const junctions = new JunctionReservations((from, to) => {
        const authored = roadEdges[from]?.nextMeta?.[to]?.points;
        if (Array.isArray(authored) && authored.length >= 2) return authored;
        const a = roadEdges[from].pts;
        const b = roadEdges[to].pts;
        return [[a[a.length - 2], a[a.length - 1]], [b[0], b[1]]];
    });
    // Rearmost car on every lane, refreshed each frame.
    const laneTails = new Map();
    // Who a car or tram waits for. Cars go by their number, trams by tramNode().
    const tramNode = id => `tram:${id}`;
    const blockerOf = id => {
        if (typeof id === 'string') {
            const waitsFor = trams[Number(id.slice(5))]?.waitsForVehicleId || '';
            if (waitsFor.startsWith('tram:')) return waitsFor;
            return waitsFor.startsWith('car:') ? Number(waitsFor.slice(4)) : null;
        }
        const c = cars[id];
        if (!c?.active) return null;
        return c.blockedByCarId ?? (c.blockedByTramId === null ? junctions.refusedBy(id) : tramNode(c.blockedByTramId));
    };
    const noteLaneTail = (edgeIdx, rearM, car) => {
        let tail = laneTails.get(edgeIdx);
        if (!tail) laneTails.set(edgeIdx, tail = { rearM: Infinity, speedMps: 0, carId: null, queueM: 0 });
        if (rearM < tail.rearM) Object.assign(tail, { rearM, speedMps: car.curSpeed, carId: car.id });
        if (!junctions.holdsFrom(car.id, edgeIdx)) tail.queueM += queuedLengthM(car.lengthM);
    };

    // While a car pulls out of a knot it passes the cars standing across its way,
    // never the ones ahead of it in the same direction.
    function deadlockIgnore(c, simSec) {
        if (simSec >= c.pullThroughUntilS) return null;
        return (id, other) => blocksAcross(c, id, other);
    }

    function blocksAcross(c, id, other) {
        if (!id.startsWith('car:') || !standsAcross(c, other)) return false;
        const lanes = [c.edgeIdx];
        if (c.inTurn) lanes.push(c.turnNextEdge);
        else if (c.plannedNextTr) lanes.push(c.plannedNextTr.edgeIdx);
        for (const transition of c.crossingRoute) lanes.push(transition.edgeIdx);
        return !aheadOnRoute(c, lanes, cars[Number(id.slice(4))]);
    }

    function deadlockView(c) {
        return { id: c.id, x: c.x, z: c.z, wedged: c.wedged, stuckForS: c.stuckAtFrameStartS };
    }

    // The connectors from the car's lane to the first lane that can hold it. The
    // choice of route through the short lanes in between is fixed here.
    function planJunctionCrossing(c) {
        const legs = [[c.edgeIdx, c.plannedNextTr.edgeIdx]];
        c.crossingRoute.length = 0;
        let at = c.plannedNextTr.edgeIdx;
        const holdsCar = lane => laneHoldsVehicle(roadEdges[lane].total, c.lengthM);
        const used = new Set([c.edgeIdx, at]);
        while (!holdsCar(at)) {
            const onward = pickNextRoadTransition(at, c, lane => (
                leadsOutOfJunction(lane, { nextOf: outgoingRoadEdges, holdsCar, used })
            ));
            if (!onward) break;
            used.add(onward.edgeIdx);
            c.crossingRoute.push(onward);
            legs.push([at, onward.edgeIdx]);
            at = onward.edgeIdx;
        }
        return legs;
    }

    // The way a car will take as far as it has been chosen, junction curves included.
    function routeAhead(c) {
        const stretches = [];
        let at = c.edgeIdx;
        let onward = c.crossingRoute;
        if (c.inTurn) {
            stretches.push({ path: c.turnArc, fromM: c.turnDist });
            at = c.turnNextEdge;
            if (roadEdges[at]) stretches.push({ path: roadEdges[at], fromM: c.turnArc.resumeDist });
        } else {
            stretches.push({ path: roadEdges[at], fromM: c.dist });
            onward = c.plannedNextTr ? [c.plannedNextTr, ...c.crossingRoute] : [];
        }
        for (const transition of onward) {
            const next = roadEdges[transition.edgeIdx];
            if (!next) break;
            stretches.push(
                { path: pathOfPoints(junctions.connector(at, transition.edgeIdx).points), fromM: 0 },
                { path: next, fromM: transition.dist },
            );
            at = transition.edgeIdx;
        }
        return stretches;
    }

    function bendsAhead(c) {
        const bend = (from, to, startM) => ({ path: pathOfPoints(junctions.connector(from, to).points), startM });
        if (c.inTurn) return [bend(c.edgeIdx, c.turnNextEdge, 0)];
        return c.plannedNextTr
            ? [bend(c.edgeIdx, c.plannedNextTr.edgeIdx, roadEdges[c.edgeIdx].total - c.dist)]
            : [];
    }

    // A car keeps its spot from the moment it is placed, also in the frames before
    // it is first drawn.
    function placeWaitingCar(c) {
        c.active = false;
        c.placed = sampleLocalPolyline(roadEdges[c.edgeIdx], c.dist, sample);
        if (!c.placed) return;
        c.x = sample.x;
        c.z = sample.z;
        c.fwdX = sample.tx;
        c.fwdZ = sample.tz;
    }

    function waitingCarPose(c) {
        return {
            x: c.x,
            z: c.z,
            fwdX: c.fwdX,
            fwdZ: c.fwdZ,
            lengthM: c.lengthM,
            widthM: c.widthM,
            heightM: c.roofH || 1.5,
            speedMps: c.curSpeed,
        };
    }

    // Every stretch of an edge where a tram of this model fits without standing on a crossing.
    const tramSpots = new Map();
    function tramSpotsOn(edgeIdx, modelIdx) {
        const key = `${modelIdx}:${edgeIdx}`;
        let spots = tramSpots.get(key);
        if (spots) return spots;
        tramSpots.set(key, spots = []);
        const { totalLength } = articTramPools[modelIdx];
        for (let dist = 2; dist < tramEdges[edgeIdx].total; dist += TRAM_SPOT_STEP_M) {
            const trail = followTramTrail(null, {
                edges: tramEdges, incoming: tramEdgesInto, edgeIdx, distM: dist, lengthM: totalLength,
            });
            if (tramCrossings.standsOnCrossing(trail, dist, totalLength)) continue;
            const nose = {};
            if (sampleLocalPolyline(tramEdges[edgeIdx], dist, nose)) spots.push({ edgeIdx, dist, trail, nose });
        }
        return spots;
    }

    // Moves a tram to a stretch of track that is free for its whole length, by default
    // outside close view.
    function respawnTram(t, playerX, playerZ, minM = TRAM_SPAWN_MIN_M) {
        const others = trams.filter(o => o !== t && o.placed);
        others.push(...heedlessTrams);
        const maxM = TRAM_ACTIVE_RADIUS_M * 0.9;
        const nearby = tramSeedPool.filter(edgeIdx => pathNearPoint(tramEdges[edgeIdx], playerX, playerZ, maxM));
        const pool = nearby.flatMap(edgeIdx => tramSpotsOn(edgeIdx, t.modelIdx)).filter(({ nose }) => {
            const distSq = (nose.x - playerX) ** 2 + (nose.z - playerZ) ** 2;
            return distSq >= minM * minM && distSq <= maxM * maxM;
        });
        for (let attempt = 0; pool.length && attempt < 8; attempt += 1) {
            const { edgeIdx, dist, trail, nose } = pool[Math.floor(rng() * pool.length)];
            const trackAt = (distM, out) => sampleTramTrail(tramEdges, trail, distM, out);
            const { sections, couplingGapM } = articTramPools[t.modelIdx];
            let noseM = dist;
            const bodies = sections.map((sec) => {
                const at = placeOnBogies(sec.lengthM, noseM - sec.lengthM * 0.5, trackAt);
                noseM -= sec.lengthM + couplingGapM;
                return { ...at, lengthM: sec.lengthM };
            });
            if (tramSpotTaken(bodies, others)) continue;
            t.trail = trail;
            t.roofSections = bodies.map(body => ({
                cx: body.x, cz: body.z, fx: body.fwdX, fz: body.fwdZ, halfLen: body.lengthM * 0.5, halfW: TRAM_WIDTH_M * 0.5,
            }));
            tramCrossings.release(t.id);
            t.plannedEdges = null;
            t.travelledM = 0;
            t.edgeIdx = edgeIdx;
            t.prevEdgeIdx = -1;
            t.nextEdgeIdx = pickNextTramEdge(edgeIdx);
            t.dist = dist;
            t.lastStoppedDist = dist;
            t.curSpeed = t.speed * 0.7;
            t.headX = nose.x;
            t.headZ = nose.z;
            t.fwdX = nose.tx;
            t.fwdZ = nose.tz;
            t.tailX = nose.x - nose.tx * t.totalLength;
            t.tailZ = nose.z - nose.tz * t.totalLength;
            // One that starts just before a crossing starts slowly enough to wait for it.
            t.curSpeed = Math.min(t.curSpeed, tramStopSpeedLimitMps(
                tramCrossings.distanceToHold(t, tramRouteAhead(t, 260), others, simTimeAccumSec),
            ));
            t.placed = true;
            t.needsSpawn = false;
            return true;
        }
        tramCrossings.release(t.id);
        t.placed = false;
        t.needsSpawn = true;
        return false;
    }

    // Moves a car to a free spot in the outer ring. The spot is taken at once, so
    // two cars recycled in the same frame cannot land on each other.
    function respawnCar(c, playerX, playerZ) {
        junctions.release(c.id);
        roadObbIndex.delete(`car:${c.id}`);
        const pick = pickEdge(roadEdges, carSeedPool(c.lengthM), playerX, playerZ, CAR_SPAWN_MIN_M, CAR_ACTIVE_RADIUS_M * 0.92, {
            obbIndex: roadObbIndex,
            lengthM: c.lengthM,
            widthM: c.widthM,
        });
        if (!pick) return false;
        c.edgeIdx = pick.edgeIdx;
        c.dist = pick.dist;
        c.inTurn = false;
        c.plannedNextTr = null;
        c.crossingRoute.length = 0;
        c.blinkerDir = 0;
        c.yawInit = false;
        c.lateralBypassM = 0;
        c.blockedByCarId = null;
        c.blockedByTramId = null;
        c.waitsForJunction = false;
        c.queueHops = 0;
        c.needsSpawn = false;
        if (c.npcDriver) {
            c.npcDriver.stuckForS = 0;
            c.npcDriver.bypassOffsetM = 0;
            c.npcDriver.bypassTargetM = 0;
            c.npcDriver.reverseDistanceLeftM = 0;
        }
        placeWaitingCar(c);
        roadObbIndex.set(`car:${c.id}`, waitingCarPose(c));
        return true;
    }

    // Heavy-rail articulated 3-car regional trains (follow track curves, grades & running direction)
    const TRAIN_ID_OFFSET = 10000;
    const trains = [];
    const trainCountFor = routeCount => (routeCount ? Math.min(MAX_TRAINS, Math.max(2, routeCount * 2)) : 0);
    function addTrain(pathIdx, dist, speed) {
        trains.push({
            id: TRAIN_ID_OFFSET + trains.length,
            pathIdx,
            dist: trainDistWithin(trainPaths[pathIdx], dist),
            dir: trainPaths[pathIdx].oneway ? 1 : (rng() < 0.5 ? 1 : -1),
            speed,
            curSpeed: speed,
            active: false,
            x: 0, y: 0, z: 0,
            headX: 0, headY: 0, headZ: 0,
            tailX: 0, tailY: 0, tailZ: 0,
            fwdX: 1, fwdZ: 0,
            pitch: 0,
            inTunnel: false,
            tripM: 0,
            heading: 0,
            blockedSec: 0,
            turnedBack: false,
            lastGroundY: NaN,
            carBoxes: [],
        });
    }
    if (trainPaths.length) {
        const perPathCount = new Map();
        const trainCount = trainCountFor(trainPaths.length);
        // Find the closest point along trainPaths[0] to the spawn anchor (0, 0) so the first train
        // starts conveniently nearby (e.g. outside a station/tunnel portal) and ready to board.
        let anchorTrainPathIdx = 0;
        let anchorTrainDist = null;
        let anchorBestD2 = Infinity;
        for (let pi = 0; pi < trainPaths.length; pi += 1) {
            const p = trainPaths[pi];
            for (let si = 0; si < p.cum.length; si += 1) {
                const px = p.pts[si * 2];
                const pz = p.pts[si * 2 + 1];
                const d2 = px * px + pz * pz;
                if (d2 < anchorBestD2) {
                    anchorBestD2 = d2;
                    anchorTrainPathIdx = pi;
                    anchorTrainDist = p.cum[si];
                }
            }
        }
        for (let i = 0; i < trainCount; i += 1) {
            const pathIdx = i === 0 ? anchorTrainPathIdx : (i % trainPaths.length);
            const path = trainPaths[pathIdx];
            const slotOnPath = perPathCount.get(pathIdx) || 0;
            perPathCount.set(pathIdx, slotOnPath + 1);
            const countOnPath = Math.ceil((trainCount - pathIdx) / trainPaths.length);
            let dist = ((slotOnPath + rng() * 0.35) / Math.max(1, countOnPath)) * path.total;
            let initSpeed = 14.0 + rng() * 5.0;
            if (i === 0 && anchorTrainDist !== null && anchorBestD2 < 240 * 240) {
                dist = anchorTrainDist;
                initSpeed = 6.5;
            }
            addTrain(pathIdx, dist, initSpeed);
        }
    }

    // The routes of an area that joined lie on the same rails as those before, cut elsewhere. A
    // train moves over to the one it stands on, and one that is left behind out of sight starts
    // again somewhere on them.
    function moveTrainsOver(routes, playerX, playerZ) {
        const first = trainPaths.length;
        trainPaths.push(...routes);
        const unseen = () => {
            for (let tries = 0; routes.length && tries < 12; tries += 1) {
                const pathIdx = first + Math.floor(rng() * routes.length);
                const dist = trainDistWithin(trainPaths[pathIdx], rng() * trainPaths[pathIdx].total);
                sampleLocalPolyline(trainPaths[pathIdx], dist, sample);
                if (Math.hypot(sample.x - playerX, sample.z - playerZ) > TRAIN_UNSEEN_M) return { pathIdx, dist };
            }
            return null;
        };
        trains.forEach((tr, i) => {
            const path = trainPaths[tr.pathIdx];
            if (path && sampleLocalPolyline(path, tr.dist, sample)) {
                const { x, z, tx, tz } = sample;
                for (let k = first; k < trainPaths.length; k += 1) {
                    const at = nearestOnPath(trainPaths[k], x, z);
                    const dot = at.tx * tx + at.tz * tz;
                    if (at.distanceM > SAME_RAILS_M || Math.abs(dot) < 0.99) continue;
                    if (trainPaths[k].oneway && dot * tr.dir < 0) continue;
                    Object.assign(tr, { pathIdx: k, dist: at.alongM, dir: dot < 0 ? -tr.dir : tr.dir });
                    return;
                }
            }
            if (tr.active || i === controlledTrainIdx) return;
            const spot = unseen();
            if (spot) Object.assign(tr, spot, { lastGroundY: NaN, dir: trainPaths[spot.pathIdx].oneway ? 1 : tr.dir });
        });
        while (trains.length < trainCountFor(routes.length)) {
            const spot = unseen();
            if (!spot) break;
            addTrain(spot.pathIdx, spot.dist, 14.0 + rng() * 5.0);
        }
        const used = new Set(trains.map(tr => tr.pathIdx));
        for (let k = 0; k < first; k += 1) if (!used.has(k)) trainPaths[k] = null;
        trainMeshesPending ||= trains.length > 0 && !trainCarMeshes.length && typeof document !== 'undefined';
    }

    // Curbside parked cars along residential/tertiary streets (0 extra draw calls — reuses roadFleetSlots!)
    const parkedCurbCars = [];
    const nearestLaneCentreM = (x, z, withinM) => {
        let nearestSq = Infinity;
        for (const idx of validRoadIndices) {
            const edge = roadEdges[idx];
            if (!pathNearPoint(edge, x, z, withinM)) continue;
            const { pts } = edge;
            for (let k = 2; k < pts.length; k += 2) {
                nearestSq = Math.min(nearestSq, pointToSegmentDistSqXZ(x, z, pts[k - 2], pts[k - 1], pts[k], pts[k + 1]));
            }
        }
        return Math.sqrt(nearestSq);
    };
    let parkPool = [];
    function chooseParkPool() {
        const quiet = validRoadIndices.filter(idx => (
            ['residential', 'tertiary', 'unclassified'].includes(roadEdges[idx].hw) && roadEdges[idx].total >= 40));
        parkPool = quiet.length ? quiet : validRoadIndices;
    }
    chooseParkPool();

    // The kerb beside this place on a lane, for a car parked there, or null.
    function kerbCarAt(edgeIdx, dist) {
        const e = roadEdges[edgeIdx];
        const at = { x: 0, z: 0, tx: 1, tz: 0 };
        if (!sampleLocalPolyline(e, dist, at)) return null;
        const specIdx = Math.floor(rng() * 4); // sedan, hatchback, suv, van
        const { lengthM, widthM } = ROAD_FLEET_SPECS[specIdx];
        const spot = kerbParkingSpot({
            lane: at,
            laneWidthM: e.widthM || 3,
            carWidthM: widthM,
            carLengthM: lengthM,
            centreDistanceM: nearestLaneCentreM,
        });
        if (!spot || parkedCurbCars.some(s => (s.x - spot.x) ** 2 + (s.z - spot.z) ** 2 < 9.5 * 9.5)) return null;
        return {
            specIdx,
            x: spot.x,
            z: spot.z,
            yaw: Math.atan2(-at.tz, at.tx),
            fwdX: at.tx,
            fwdZ: at.tz,
            lengthM,
            widthM,
            color: CAR_PALETTE[Math.floor(rng() * CAR_PALETTE.length)],
            lastGroundY: NaN,
            hijacked: false,
        };
    }

    function createParkedCars() {
        if (parkedCurbCars.length || !parkPool.length) return;
        for (let i = 0; i < MAX_PARKED_CARS; i += 1) {
            for (let tries = 0; tries < 10; tries += 1) {
                const edgeIdx = parkPool[Math.floor(rng() * parkPool.length)];
                const car = kerbCarAt(edgeIdx, 12 + rng() * Math.max(4, roadEdges[edgeIdx].total - 24));
                if (!car) continue;
                parkedCurbCars.push({ id: 1000 + i, ...car });
                break;
            }
        }
    }
    createParkedCars();

    // One parked car a frame is looked at; left far behind, it parks again on the way ahead, out of sight.
    let parkedTurn = 0;
    function reparkOne(playerX, playerZ) {
        if (!parkedCurbCars.length || !parkPool.length) return;
        parkedTurn = (parkedTurn + 1) % parkedCurbCars.length;
        const pc = parkedCurbCars[parkedTurn];
        if (pc.hijacked || Math.hypot(pc.x - playerX, pc.z - playerZ) < PARKED_LEFT_BEHIND_M) return;
        const pick = pickEdge(roadEdges, parkPool, playerX, playerZ, CAR_ACTIVE_RADIUS_M + 5, PARKED_LEFT_BEHIND_M - 50);
        const car = pick && kerbCarAt(pick.edgeIdx, pick.dist);
        if (car && Math.hypot(car.x - playerX, car.z - playerZ) > CAR_ACTIVE_RADIUS_M) Object.assign(pc, car);
    }

    // Animated cyclists riding along road right edges
    const cyclists = [];
    function createCyclists() {
        if (cyclists.length || !roadSeedPool.length) return;
        for (let i = 0; i < MAX_CYCLISTS; i += 1) {
            const edgeIdx = roadSeedPool[Math.floor(rng() * roadSeedPool.length)];
            cyclists.push({
                edgeIdx,
                dist: rng() * roadEdges[edgeIdx].total,
                speed: 4.5 + rng() * 1.9,
                curSpeed: 4.8,
                wheelSpin: rng() * Math.PI * 2,
                lastGroundY: NaN,
                color: CYCLIST_PALETTE[Math.floor(rng() * CYCLIST_PALETTE.length)],
                skinColor: PED_SKIN_PALETTE[Math.floor(rng() * PED_SKIN_PALETTE.length)],
                helmetColor: CYCLIST_PALETTE[Math.floor(rng() * CYCLIST_PALETTE.length)],
            });
        }
    }

    createCyclists();

    // Bench sitters & conversing pedestrian pairs (static/ambient social life)
    const benchSitters = [];
    for (let i = 0; i < MAX_BENCH_SITTERS; i += 1) {
        const archIdx = i % 3; // adults sitting on benches
        benchSitters.push({
            archIdx,
            scale: archIdx === 0 ? (0.96 + rng() * 0.10) : (0.89 + rng() * 0.08),
            color: PED_ADULT_OUTFIT_PALETTE[Math.floor(rng() * PED_ADULT_OUTFIT_PALETTE.length)],
            skinColor: PED_SKIN_PALETTE[Math.floor(rng() * PED_SKIN_PALETTE.length)],
            hairColor: PED_HAIR_PALETTE[Math.floor(rng() * PED_HAIR_PALETTE.length)],
            seatSide: rng() < 0.5 ? -0.35 : 0.35,
            phase: rng() * Math.PI * 2,
        });
    }

    // Pick 12 pairs of adult walkers (indices 0..23) as conversing sidewalk pairs
    const convPairCount = 12;

    const peds = [];
    function createPeds() {
        if (peds.length || !walkPaths.length) return;
        for (let i = 0; i < MAX_PEDS; i += 1) {
            const pathIdx = Math.floor(rng() * walkPaths.length);
            const path = walkPaths[pathIdx];
            const rArch = rng();
            // 32% man, 26% womanSkirt, 24% womanPonytail, 18% child
            const archIdx = rArch < 0.32 ? 0 : rArch < 0.58 ? 1 : rArch < 0.82 ? 2 : 3;
            const isChild = archIdx === 3;
            const isWoman = archIdx === 1 || archIdx === 2;
            const scale = isChild
                ? (0.62 + rng() * 0.14)
                : isWoman
                    ? (0.88 + rng() * 0.10)
                    : (0.96 + rng() * 0.12);
            const outfitPalette = isChild ? PED_CHILD_OUTFIT_PALETTE : PED_ADULT_OUTFIT_PALETTE;
            const hasDog = !isChild && rng() < 0.19;
            const dogBreedIdx = hasDog ? Math.floor(rng() * 3) : -1;
            const dogCoat = hasDog ? DOG_COAT_PALETTE[Math.floor(rng() * DOG_COAT_PALETTE.length)] : null;
            peds.push({
                id: `baked-ped-${i}`,
                pathIdx,
                archIdx: i < convPairCount * 2 ? (i % 3) : archIdx,
                isChild: i < convPairCount * 2 ? false : isChild,
                isConversing: i < convPairCount * 2,
                convPartner: i < convPairCount * 2 ? (i % 2 === 0 ? i + 1 : i - 1) : -1,
                convSide: i % 2 === 0 ? 1 : -1,
                dist: rng() * path.total,
                dir: rng() < 0.5 ? 1 : -1,
                speed: isChild ? (1.20 + rng() * 0.38) : (1.08 + rng() * 0.42),
                phase: rng() * Math.PI * 2,
                scale,
                lateralOff: (rng() - 0.5) * 1.35,
                color: outfitPalette[Math.floor(rng() * outfitPalette.length)],
                skinColor: PED_SKIN_PALETTE[Math.floor(rng() * PED_SKIN_PALETTE.length)],
                hairColor: PED_HAIR_PALETTE[Math.floor(rng() * PED_HAIR_PALETTE.length)],
                lastGroundY: NaN,
                hasDog: i < convPairCount * 2 ? false : hasDog,
                dogBreedIdx: i < convPairCount * 2 ? -1 : dogBreedIdx,
                dogCoat: i < convPairCount * 2 ? null : dogCoat,
                dogSide: rng() < 0.5 ? 1 : -1,
                dogLeadM: 1.05 + rng() * 0.55,
                dogActive: false,
                dogHeld: false,
                dogPetUntilMs: 0,
                dogX: 0, dogY: 0, dogZ: 0,
            });
        }
    }

    createPeds();

    // 6. Per-frame scratch objects (zero GC allocations)
    const sample = { x: 0, z: 0, tx: 1, tz: 0 };
    const bogieFront = { x: 0, z: 0, tx: 1, tz: 0 };
    const bogieRear = { x: 0, z: 0, tx: 1, tz: 0 };
    const probePt = { x: 0, z: 0, tx: 1, tz: 0 };
    const mat4 = new THREE.Matrix4();
    const wheelMat = new THREE.Matrix4();
    const localWheelMat = new THREE.Matrix4();
    const pos = new THREE.Vector3();
    const quat = new THREE.Quaternion();
    const pitchQuat = new THREE.Quaternion();
    const limbQuat = new THREE.Quaternion();
    const wheelQuat = new THREE.Quaternion();
    const wheelSteerQuat = new THREE.Quaternion();
    const wheelSpinQuat = new THREE.Quaternion();
    const leashDir = new THREE.Vector3();
    const leashQuat = new THREE.Quaternion();
    const scaleVec = new THREE.Vector3(1, 1, 1);

    let lastTimeMs = performance.now();
    let initializedAroundPlayer = false;
    let drawnTramTotal = 0;
    let drawnCarTotal = 0;
    let drawnCyclistTotal = 0;
    let drawnPedTotal = 0;
    let drawnDogTotal = 0;
    let drawnBenchSitters = 0;
    let nextDogBarkAtS = nextDogBarkDelayS({ first: true, foundDog: true, randomValue: rng() });
    let dogBarkTimerS = 0;
    let convAudioTimerS = 0;
    let nextConvAudioAtS = 6 + rng() * 8;
    let convScriptIdx = Math.floor(rng() * Math.max(1, conversations.length));
    let convLineIdx = 0;

    // Cached nearby baked props (traffic lights & benches), refreshed when player moves > 25 m
    let cachedSignals = [];
    let cachedBenches = [];
    let lastPropQueryX = Infinity;
    let lastPropQueryZ = Infinity;
    let lastPropQueryMs = 0;
    const activeSirens = [];

    // Player-controlled baked tram or train state (on-demand boarding via E)
    let controlledTramIdx = -1;
    let controlledTrainIdx = -1;
    const tramInput = { throttle: false, brake: false, doorsOpen: false, cameraMode: 'front' };
    const roadObbIndex = new VehicleSpatialIndex();

    function selectPermittedSwitchBranch(edgeIdx, directionSign) {
        const edge = tramEdges[edgeIdx];
        if (!edge || edge.next.length < 2) return null;
        const valid = edge.next.filter(idx => tramEdges[idx]);
        if (valid.length < 2) return null;
        const endSample = { x: 0, z: 0, tx: 1, tz: 0 };
        const candSample = { x: 0, z: 0, tx: 1, tz: 0 };
        if (!sampleLocalPolyline(edge, edge.total, endSample)) return null;
        const scored = valid.map((idx) => {
            sampleLocalPolyline(tramEdges[idx], 0, candSample);
            // Cross product in XZ (+X east, +Z south): negative = left, positive = right
            const cross = endSample.tx * candSample.tz - endSample.tz * candSample.tx;
            return { idx, cross };
        }).sort((a, b) => a.cross - b.cross);
        return directionSign < 0 ? scored[0].idx : scored[scored.length - 1].idx;
    }

    function signalStateForYaw(yaw, simSec) {
        // Poles facing roughly N-S vs E-W alternate by half a signal cycle
        const axisShift = Math.abs(Math.cos(yaw)) > Math.abs(Math.sin(yaw)) ? 0 : SIGNAL_CYCLE_S * 0.5;
        const phase = (simSec + axisShift) % SIGNAL_CYCLE_S;
        if (phase < 15.0) return 2; // GREEN
        if (phase < 17.5) return 1; // YELLOW
        return 0; // RED
    }

    function writeStyleSlot(slot, idx, matrix, color, skinColor, hairColor) {
        slot.mesh.setMatrixAt(idx, matrix);
        slot.mesh.setColorAt(idx, color);
        const sa = slot.skinAttr.array;
        const ha = slot.hairAttr.array;
        const b = idx * 3;
        sa[b] = skinColor.r; sa[b + 1] = skinColor.g; sa[b + 2] = skinColor.b;
        ha[b] = hairColor.r; ha[b + 1] = hairColor.g; ha[b + 2] = hairColor.b;
    }

    // Paths a vehicle is on or about to take.
    function pathsInUse() {
        const tramPaths = new Set();
        const roadPaths = new Set();
        for (const t of trams) {
            for (const idx of [t.edgeIdx, t.prevEdgeIdx, t.nextEdgeIdx, ...(t.trail || []), ...(t.plannedEdges || [])]) tramPaths.add(idx);
        }
        for (const c of cars) {
            for (const idx of [c.edgeIdx, c.turnNextEdge, c.plannedNextTr?.edgeIdx, ...c.crossingRoute.map(tr => tr.edgeIdx)]) roadPaths.add(idx);
        }
        return { tramPaths, roadPaths };
    }

    const coveredWayIds = new Set(network.coveredWayIds || []);
    const joiningAreas = [];
    let joining = null;
    const replaceContents = (list, items) => {
        list.length = 0;
        for (const item of items) list.push(item);
    };

    // Adds the network of another area, a step a frame, and drops what the player left far behind.
    function* joinArea(area, playerX, playerZ) {
        const added = projectArea(area);
        yield;
        for (const id of area.coveredWayIds || []) coveredWayIds.add(id);
        const near = path => pathNearPoint(path, playerX, playerZ, AREA_KEEP_M);
        const { tramPaths, roadPaths } = pathsInUse();
        const joinedTrams = joinPaths(tramEdges, added.trams, { keeps: (path, i) => near(path) || tramPaths.has(i) });
        const joinedRoads = joinPaths(roadEdges, added.roads, {
            keeps: (path, i) => near(path) || roadPaths.has(i),
            // The solved lanes of a street replace its plain centre line.
            retires: path => coveredWayIds.has(path.osmId),
        });
        const joinedWalks = joinPaths(walkPaths, added.walks, { keeps: near });
        yield;
        const crossings = crossingsOf(joinedTrams);
        yield;
        const roadbed = roadbedOf(joinedRoads);
        yield;
        replaceContents(tramEdges, joinedTrams);
        replaceContents(roadEdges, joinedRoads);
        replaceContents(walkPaths, joinedWalks);
        tramEdgesInto = incomingEdges(tramEdges);
        crossings.takeOver(tramCrossings);
        tramCrossings = crossings;
        roadbedSpace = roadbed;
        tramSpots.clear();
        listUsableEdges();
        roadCirculationRegions = computeCirculationRegions(validRoadIndices, outgoingRoadEdges);
        endlessRoadEdges = computeEndlessEdges(validRoadIndices, outgoingRoadEdges);
        chooseSeedPools();
        chooseParkPool();
        // A tram that had come to the end of the known track goes on.
        for (const t of trams) {
            if (t.nextEdgeIdx < 0) t.nextEdgeIdx = t.takesNoTurns ? nextEdgeOfPlayer(t, t.edgeIdx) : pickNextTramEdge(t.edgeIdx);
        }
        moveTrainsOver(added.trains, playerX, playerZ);
        for (const [list, create] of [[trams, createTrams], [cars, createCars]]) {
            if (list.length) continue;
            create();
            for (const vehicle of list) vehicle.needsSpawn = true;
        }
        createParkedCars();
        createCyclists();
        createPeds();
    }

    let simTimeAccumSec = 0;
    let playerStoppedS = 0;
    // Rail vehicles that wait for no city tram: the player's and those of a timetable.
    let heedlessTrams = [];
    const heedlessTram = (id, { x, z, fwdX, fwdZ, lengthM, speedMps, bodies }) => ({
        id,
        placed: true,
        takesNoTurns: true,
        y: bodies[0].y,
        headX: x + fwdX * lengthM * 0.5,
        headZ: z + fwdZ * lengthM * 0.5,
        fwdX,
        fwdZ,
        totalLength: lengthM,
        curSpeed: speedMps || 0,
        roofSections: bodies.map(body => ({
            cx: body.x, cz: body.z, fx: body.fwdX, fz: body.fwdZ, halfLen: body.lengthM * 0.5,
        })),
    });

    // Not in a tunnel under the city's tracks nor on a viaduct over them.
    const onTheStreet = ({ headX, headZ, y }, playerX, playerZ) => {
        if (Math.hypot(headX - playerX, headZ - playerZ) > TRAM_ACTIVE_RADIUS_M + 2 * TRAM_LOOK_M) return false;
        const groundY = sampleGroundY(headX, headZ);
        return !Number.isFinite(y) || !Number.isFinite(groundY) || Math.abs(y - groundY) < STREET_LEVEL_M;
    };

    // `riddenRail` is the tram or train the player rides, when they do, with its `bodies`,
    // and `scheduledRail` those of the project's timetable:
    // traffic yields to it like to any other vehicle.
    function update(playerX, playerZ, simDt = null, playerY = null, riddenRail = null, scheduledRail = []) {
        const now = performance.now();
        const wallDt = Math.min(0.05, Math.max(0.001, (now - lastTimeMs) * 0.001));
        lastTimeMs = now;
        const dt = Number.isFinite(simDt) ? Math.max(0, Math.min(0.05, simDt)) : wallDt;
        simTimeAccumSec += dt;
        heedlessTrams = [
            ...(riddenRail ? [heedlessTram('ridden', riddenRail)] : []),
            ...scheduledRail.map(vehicle => heedlessTram(vehicle.id, vehicle)),
        ].filter(tram => onTheStreet(tram, playerX, playerZ));
        const allTrams = [...trams, ...heedlessTrams];

        if (!joining && joiningAreas.length) joining = joinArea(joiningAreas.shift(), playerX, playerZ);
        if (joining?.next().done) joining = null;
        reparkOne(playerX, playerZ);

        // Stagger heavy vehicle-model builds to at most 1 per frame (zero microtask bursts).
        if (trainMeshesPending) {
            ensureTrainCarMeshes();
        } else if (pendingFleetBuilds.length > 0) {
            buildNextPendingFleetModel();
        }

        if (!initializedAroundPlayer) {
            initializedAroundPlayer = true;
            // Seed initial agents cleanly spaced around the player's starting neighborhood.
            for (const t of trams) respawnTram(t, playerX, playerZ, 0);
            const usedCarSpots = [];
            for (const c of cars) {
                let picked = null;
                for (let tries = 0; tries < 10; tries += 1) {
                    const cand = pickEdge(roadEdges, roadSeedPool, playerX, playerZ, 0, CAR_ACTIVE_RADIUS_M * 0.85);
                    if (!cand) break;
                    if (!sampleLocalPolyline(roadEdges[cand.edgeIdx], cand.dist, sample)) continue;
                    const minSep = c.isBus ? 22 : 15;
                    const tooClose = usedCarSpots.some(s => (s.x - sample.x) ** 2 + (s.z - sample.z) ** 2 < minSep * minSep);
                    if (!tooClose) {
                        picked = cand;
                        usedCarSpots.push({ x: sample.x, z: sample.z });
                        break;
                    }
                }
                if (picked) {
                    c.edgeIdx = picked.edgeIdx;
                    c.dist = picked.dist;
                    c.inTurn = false;
                    c.yawInit = false;
                }
                c.needsSpawn = !picked;
                if (picked) placeWaitingCar(c);
            }
            for (const p of peds) {
                const pick = pickWalkPathAndDist(playerX, playerZ, 0, PED_ACTIVE_RADIUS_M * 0.88);
                if (pick) {
                    p.pathIdx = pick.pathIdx;
                    p.dist = pick.dist;
                }
            }
            // Snap conversing pair partners together onto the same walkway spot
            for (let i = 0; i < convPairCount * 2 && i + 1 < peds.length; i += 2) {
                peds[i + 1].pathIdx = peds[i].pathIdx;
                peds[i + 1].dist = peds[i].dist;
                peds[i + 1].lateralOff = peds[i].lateralOff;
            }
            for (const cy of cyclists) {
                const pick = pickEdge(roadEdges, roadSeedPool, playerX, playerZ, 0, CYCLIST_ACTIVE_RADIUS_M * 0.85);
                if (pick) { cy.edgeIdx = pick.edgeIdx; cy.dist = pick.dist; }
            }
        }

        // Refresh cached traffic signals & park benches periodically as tiles stream in
        const simSec = simTimeAccumSec;
        if (getNearbyProps && (Math.hypot(playerX - lastPropQueryX, playerZ - lastPropQueryZ) > 25 || now - lastPropQueryMs > 3000)) {
            lastPropQueryX = playerX;
            lastPropQueryZ = playerZ;
            lastPropQueryMs = now;
            cachedSignals = coordinateSignalProps(
                getNearbyProps(PROP_KINDS.TRAFFIC_LIGHT, playerX, playerZ, 220),
            );
            cachedBenches = getNearbyProps(PROP_KINDS.BENCH, playerX, playerZ, 165);
        }

        // Rebuild shared road/parked/player OBB spatial index BEFORE tram & car passes
        // so both trams and road vehicles yield to each other and to the player's car.
        roadObbIndex.clear();
        for (let j = 0; j < cars.length; j += 1) {
            const o = cars[j];
            if (o.hijacked) continue;
            if (!o.active) {
                if (o.placed && !o.needsSpawn) roadObbIndex.set(`car:${o.id}`, waitingCarPose(o));
                continue;
            }
            o.stuckAtFrameStartS = o.npcDriver?.stuckForS || 0;
            const ox = o.physicsControlled && Number.isFinite(o.physicsX) ? o.physicsX : o.x;
            const oy = o.physicsControlled && Number.isFinite(o.physicsY) ? o.physicsY : o.y;
            const oz = o.physicsControlled && Number.isFinite(o.physicsZ) ? o.physicsZ : o.z;
            const ofx = o.physicsControlled && Number.isFinite(o.physicsHeading)
                ? Math.sin(o.physicsHeading)
                : o.fwdX;
            const ofz = o.physicsControlled && Number.isFinite(o.physicsHeading)
                ? Math.cos(o.physicsHeading)
                : o.fwdZ;
            roadObbIndex.set(`car:${o.id}`, {
                x: ox,
                y: oy,
                z: oz,
                fwdX: ofx,
                fwdZ: ofz,
                lengthM: o.lengthM,
                widthM: o.widthM,
                heightM: o.roofH || 1.5,
                speedMps: o.physicsControlled ? (o.physicsSpeed || 0) : o.curSpeed,
                isStatic: false,
                stuckForS: o.stuckAtFrameStartS,
                priority: o.npcDriver?.priority ?? 0.5,
                isRoundabout: Boolean(roadEdges[o.edgeIdx]?.isRoundabout),
                waitingAtRed: Boolean(o.waitingAtRed || o.waitsForJunction || o.queueHops > 0),
                queueHops: o.queueHops,
            });
        }
        laneTails.clear();
        for (let j = 0; j < cars.length; j += 1) {
            const o = cars[j];
            if (!o.active || o.hijacked) continue;
            const rearM = -o.lengthM * 0.5;
            if (o.inTurn) {
                noteLaneTail(o.turnNextEdge, o.turnArc.resumeDist - (o.turnArc.total - o.turnDist) + rearM, o);
            } else {
                noteLaneTail(o.edgeIdx, o.dist + rearM, o);
            }
        }
        for (let j = 0; j < parkedCurbCars.length; j += 1) {
            const pc = parkedCurbCars[j];
            if (pc.hijacked || !Number.isFinite(pc.lastGroundY)) continue;
            if ((pc.x - playerX) ** 2 + (pc.z - playerZ) ** 2 > 165 * 165) continue;
            roadObbIndex.set(`parked:${pc.id}`, {
                x: pc.x,
                y: pc.lastGroundY,
                z: pc.z,
                fwdX: pc.fwdX,
                fwdZ: pc.fwdZ,
                lengthM: pc.lengthM,
                widthM: pc.widthM,
                heightM: 1.5,
                speedMps: 0,
                isStatic: true,
            });
        }
        const externalVehicles = typeof getExternalVehiclesNear === 'function'
            ? getExternalVehiclesNear(playerX, playerZ, 175)
            : [];
        for (let j = 0; j < externalVehicles.length; j += 1) {
            const ext = externalVehicles[j];
            if (ext.controlled) {
                playerStoppedS = ext.speedMps < 0.3 ? playerStoppedS + dt : 0;
                ext.stuckForS = playerStoppedS;
                const reachM = ext.lengthM * 0.5 + 14;
                const wayAhead = [[ext.x, ext.z], [ext.x + ext.fwdX * reachM, ext.z + ext.fwdZ * reachM]];
                // Others queue behind a player at a red light, in a queue or before a
                // passing tram instead of going round.
                // A nose a little over the stop line is still waiting at the light.
                const atRed = [0, OVER_STOP_LINE_M].some(backM => coordinatedSignalBrakeFactor({
                    vehicleX: ext.x - ext.fwdX * backM,
                    vehicleZ: ext.z - ext.fwdZ * backM,
                    fwdX: ext.fwdX,
                    fwdZ: ext.fwdZ,
                    signals: cachedSignals,
                    elapsedSeconds: simSec,
                }) < 0.32);
                ext.waitingAtRed = atRed || standsInQueue(ext, roadObbIndex)
                    || trams.some(t => t.active && tramGround(t).some(body => crossingMeetsApproach(wayAhead, body)));
            }
            roadObbIndex.set(`ext:${ext.id}`, ext);
        }
        riddenRail?.bodies.forEach((body, index) => {
            roadObbIndex.set(`ridden-rail:${index}`, { ...body, speedMps: riddenRail.speedMps });
        });

        // Update active glowing traffic-light lenses (1 shared InstancedMesh)
        if (cachedSignals.length > 0) {
            let lensesDrawn = 0;
            for (let i = 0; i < cachedSignals.length && lensesDrawn < MAX_TRAFFIC_SIGNALS; i += 1) {
                const sig = cachedSignals[i];
                const state = coordinatedSignalStateCode(sig, simSec);
                sig.state = state;
                const lensY = state === 0 ? 3.92 : state === 1 ? 3.65 : 3.38;
                const col = state === 0 ? SIGNAL_RED : state === 1 ? SIGNAL_YELLOW : SIGNAL_GREEN;
                const cosY = Math.cos(sig.yaw);
                const sinY = Math.sin(sig.yaw);
                pos.set(sig.x + cosY * 0.31, sig.y + lensY, sig.z - sinY * 0.31);
                quat.setFromAxisAngle(UP_AXIS, sig.yaw);
                scaleVec.set(1, 1, 1);
                mat4.compose(pos, quat, scaleVec);
                signalLensMesh.setMatrixAt(lensesDrawn, mat4);
                signalLensMesh.setColorAt(lensesDrawn, col);
                lensesDrawn += 1;
            }
            signalLensMesh.count = lensesDrawn;
            if (lensesDrawn > 0) {
                signalLensMesh.instanceMatrix.needsUpdate = true;
                if (signalLensMesh.instanceColor) signalLensMesh.instanceColor.needsUpdate = true;
            }
        } else {
            signalLensMesh.count = 0;
        }

        // Bodies are those of the last frame, which is one frame behind at most.
        const tramBodies = t => (t?.active ? t.roofSections || [] : []).map(s => ({
            x: s.cx, y: t.lastGroundY, z: s.cz, fwdX: s.fx, fwdZ: s.fz,
            lengthM: s.halfLen * 2, widthM: s.halfW * 2, heightM: 3.3,
        }));
        const trainBodies = tr => (tr?.active ? tr.carBoxes : []).map(c => ({
            x: c.cx, y: tr.lastGroundY, z: c.cz, fwdX: c.fx, fwdZ: c.fz,
            lengthM: HZ_7022_CAR_LENGTH_M, widthM: HZ_7022_HALF_WIDTH_M * 2, heightM: 3.85,
        }));
        const riddenBodies = riddenRail ? riddenRail.bodies
            : [...tramBodies(trams[controlledTramIdx]), ...trainBodies(trains[controlledTrainIdx])];

        // ─── 1. Directed Switch-Respecting Articulated Trams ────────────────
        drawnTramTotal = 0;
        if (trams.length) {
            for (const pool of articTramPools) { pool.drawn = 0; pool.silhouettesDrawn = 0; }
            const rSq = TRAM_ACTIVE_RADIUS_M * TRAM_ACTIVE_RADIUS_M;

            for (let i = 0; i < trams.length; i += 1) {
                const t = trams[i];
                let edge = tramEdges[t.edgeIdx];

                // Only recycle trams far outside close view so nothing ever pops or vanishes.
                const isDriven = i === controlledTramIdx;
                t.takesNoTurns = isDriven;
                if (!isDriven && (t.needsSpawn || !pathNearPoint(edge, playerX, playerZ, TRAM_ACTIVE_RADIUS_M))) {
                    if (!respawnTram(t, playerX, playerZ)) { t.active = false; continue; }
                    edge = tramEdges[t.edgeIdx];
                }

                let targetSpeed = isDriven
                    ? (tramInput.doorsOpen ? 0 : (tramInput.throttle ? 16.5 : tramInput.brake ? -3.0 : 0))
                    : t.speed;
                t.waitsForVehicleId = null;
                // The player drives through other trams on purpose (core/rail-pass-through.js).
                const { longestM } = articTramPools[t.modelIdx];
                let routeSamples = null;
                if (!isDriven && t.placed) {
                    const lookM = tramLookAheadM(t.curSpeed);
                    const nearby = allTrams.filter(o => o !== t && o.placed && (
                        (o.headX - t.headX) ** 2 + (o.headZ - t.headZ) ** 2 < (lookM + longestM + o.totalLength) ** 2
                    ));
                    if (nearby.length) routeSamples = sampleTramRoute(t, Math.max(lookM, TRAM_LOOK_M), longestM);
                    const ahead = nearby.length ? tramOnRoute(t, routeSamples, longestM, nearby) : null;
                    if (ahead) {
                        targetSpeed = Math.min(targetSpeed, ahead.limitMps);
                        if (targetSpeed < 0.3) t.waitsForVehicleId = tramNode(ahead.id);
                    }
                }

                if (isDriven) tramCrossings.release(t.id);
                else if (t.placed) {
                    t.travelledM ||= 0;
                    targetSpeed = Math.min(targetSpeed, tramStopSpeedLimitMps(
                        tramCrossings.distanceToHold(t, tramRouteAhead(t, 260), allTrams, simSec),
                    ));
                }

                // Real transit stops along edge (AI trams stop automatically; player controls manually)
                if (!isDriven && edge.stops.length > 0 && t.dwellLeft <= 0) {
                    for (let sIdx = 0; sIdx < edge.stops.length; sIdx += 1) {
                        const stopD = edge.stops[sIdx];
                        if (Math.abs(stopD - t.lastStoppedDist) < 20) continue;
                        const rem = stopD - t.dist;
                        if (rem > 0 && rem < 26) {
                            targetSpeed = Math.min(targetSpeed, Math.max(0.8, (rem / 26) * t.speed));
                            if (rem < 1.2) {
                                t.dwellLeft = 4.2 + rng() * 2.2;
                                t.lastStoppedDist = stopD;
                                targetSpeed = 0;
                                const sp = computeSpatialSound({
                                    x: t.headX,
                                    y: Number.isFinite(t.lastGroundY) ? t.lastGroundY + 1.4 : null,
                                    z: t.headZ,
                                    refDistM: 5,
                                    maxDistM: 42,
                                    baseGain: 0.9,
                                });
                                if (sp.audible) playDoorOpen(sp);
                            }
                            break;
                        }
                    }
                }

                // Subtle bell when starting from a stop near the player
                t.bellCooldown = Math.max(0, t.bellCooldown - dt);
                if (!isDriven && t.active && targetSpeed > 0) {
                    const tramPolicy = getNpcDriverPolicy(null, { domain: 'tram' });
                    if (typeof tramPolicy?.decideTramMotion === 'function') {
                        const tramDecision = tramPolicy.decideTramMotion({
                            tramX: t.headX,
                            tramY: Number.isFinite(t.lastGroundY) ? t.lastGroundY + TRAM_RAIL_TOP_LIFT_M : null,
                            tramZ: t.headZ,
                            fwdX: t.fwdX,
                            fwdZ: t.fwdZ,
                            cruiseSpeedMps: targetSpeed,
                            currentSpeedMps: t.curSpeed,
                            signals: cachedSignals,
                            elapsedSeconds: simSec,
                            obbIndex: roadObbIndex,
                            pathSamples: (routeSamples || sampleTramRoute(t, TRAM_LOOK_M, longestM))
                                .filter(at => at.arcM <= TRAM_LOOK_M),
                            sectionLengthM: longestM,
                            headSection: tramAsVehicles(t)[0],
                            selfId: `tram:${t.id}`,
                            tramWidthM: TRAM_WIDTH_M,
                            bellCooldownS: t.bellCooldown,
                        });
                        targetSpeed = Math.min(targetSpeed, tramDecision.targetSpeedMps);
                        t.waitsForVehicleId = tramDecision.obstacleId ?? t.waitsForVehicleId;
                        if (tramDecision.shouldRingBell) {
                            const sp = computeSpatialSound({
                                x: t.headX,
                                y: Number.isFinite(t.lastGroundY) ? t.lastGroundY + 1.6 : null,
                                z: t.headZ,
                                vx: t.fwdX * t.curSpeed,
                                vz: t.fwdZ * t.curSpeed,
                                refDistM: 7,
                                maxDistM: 72,
                                baseGain: 0.9,
                            });
                            if (sp.audible) {
                                playTramBell(sp);
                                t.bellCooldown = 7.5;
                            }
                        }
                    }
                }
                // The look-out ahead starts at the nose. The player may also stand beside
                // the tram, where its other sections still have to pass.
                if (!isDriven && t.active && targetSpeed > 0) {
                    const beside = externalVehicles.filter(ext => (
                        (ext.x - t.headX) ** 2 + (ext.z - t.headZ) ** 2 < (t.totalLength + 20) ** 2
                    ));
                    const pool = articTramPools[t.modelIdx];
                    const aheadM = 2.4 + (t.curSpeed * t.curSpeed) / (2 * TRAM_BRAKE_MPS2);
                    const swept = beside.length ? vehicleSweptByTram({
                        noseM: t.dist,
                        aheadM,
                        sections: pool.sections,
                        couplingGapM: pool.couplingGapM,
                        widthM: TRAM_WIDTH_M,
                        y: Number.isFinite(t.lastGroundY) ? t.lastGroundY + TRAM_RAIL_TOP_LIFT_M : null,
                        sampleTrack: tramTrackSampler(t, tramRouteAhead(t, aheadM)),
                    }, beside) : null;
                    if (swept) {
                        targetSpeed = 0;
                        t.waitsForVehicleId = `ext:${swept.id}`;
                    }
                }
                if (!isDriven && t.dwellLeft > 0) {
                    t.dwellLeft -= dt;
                    targetSpeed = 0;
                    if (t.dwellLeft <= 0 && t.bellCooldown <= 0) {
                        const sp = computeSpatialSound({
                            x: t.headX,
                            y: Number.isFinite(t.lastGroundY) ? t.lastGroundY + 1.5 : null,
                            z: t.headZ,
                            refDistM: 6,
                            maxDistM: 44,
                            baseGain: 0.85,
                        });
                        if (sp.audible) {
                            playDoorClose(sp);
                            playTramBell(sp);
                            t.bellCooldown = 14;
                        }
                    }
                }

                // Smooth acceleration / coasting / service braking
                if (isDriven) {
                    if (tramInput.doorsOpen) {
                        t.curSpeed = Math.max(0, t.curSpeed - 4.5 * dt);
                    } else if (tramInput.throttle) {
                        t.curSpeed = Math.min(targetSpeed, t.curSpeed + 3.4 * dt);
                    } else if (tramInput.brake) {
                        if (t.curSpeed > 0) t.curSpeed = Math.max(0, t.curSpeed - 5.2 * dt);
                        else if (t.reversing) t.curSpeed = Math.max(-3.2, t.curSpeed - 2.2 * dt);
                    } else {
                        // Gentle rail coasting drag
                        const drag = 0.75 * dt;
                        if (Math.abs(t.curSpeed) <= drag) t.curSpeed = 0;
                        else t.curSpeed -= Math.sign(t.curSpeed) * drag;
                    }
                } else {
                    const accel = targetSpeed < t.curSpeed ? TRAM_BRAKE_MPS2 : 1.4;
                    if (t.curSpeed < targetSpeed) t.curSpeed = Math.min(targetSpeed, t.curSpeed + accel * dt);
                    else t.curSpeed = Math.max(targetSpeed, t.curSpeed - accel * dt);
                }
                t.dist += t.curSpeed * dt;
                t.travelledM = (t.travelledM || 0) + t.curSpeed * dt;
                if (isDriven) t.tripM = (t.tripM || 0) + Math.abs(t.curSpeed * dt);
                if (t.dist < 0) {
                    const behind = t.trail ? t.trail[t.trail.indexOf(t.edgeIdx) + 1] ?? t.prevEdgeIdx : t.prevEdgeIdx;
                    if (tramEdges[behind]) {
                        t.nextEdgeIdx = t.edgeIdx;
                        t.edgeIdx = behind;
                        t.prevEdgeIdx = -1;
                        edge = tramEdges[t.edgeIdx];
                        t.dist = Math.max(0, edge.total + t.dist);
                    } else {
                        t.dist = 0;
                        if (t.curSpeed < 0) t.curSpeed = 0;
                    }
                }

                // Transition across permitted switch junction
                if (t.dist >= edge.total) {
                    if (t.nextEdgeIdx >= 0 && tramEdges[t.nextEdgeIdx]) {
                        t.dist -= edge.total;
                        t.prevEdgeIdx = t.edgeIdx;
                        t.edgeIdx = t.nextEdgeIdx;
                        const planned = t.plannedEdges?.[0] === t.edgeIdx ? t.plannedEdges[1] : undefined;
                        t.plannedEdges = planned === undefined ? null : t.plannedEdges.slice(1);
                        if (isDriven) {
                            if (tramEdges[t.prevEdgeIdx].next.length > 1) t.armedSwitch = 0;
                            t.nextEdgeIdx = nextEdgeOfPlayer(t, t.edgeIdx);
                        } else {
                            t.nextEdgeIdx = planned ?? pickNextTramEdge(t.edgeIdx);
                        }
                        t.lastStoppedDist = -999;
                        edge = tramEdges[t.edgeIdx];
                    } else if (isDriven) {
                        t.dist = edge.total;
                        t.curSpeed = 0;
                    } else {
                        // End of the known track. A tram that stood here for good would hold up
                        // the whole line behind it, so it leaves unless the player is right beside it.
                        const besideM = Math.sqrt(pointToSegmentDistSqXZ(
                            playerX, playerZ, t.tailX, t.tailZ, t.headX, t.headZ,
                        ));
                        if (besideM > TRAM_LEAVES_MIN_M && respawnTram(t, playerX, playerZ)) {
                            edge = tramEdges[t.edgeIdx];
                        } else {
                            t.dist = edge.total;
                            t.curSpeed = 0;
                        }
                    }
                }

                if (!sampleTramChain(tramEdges, t.prevEdgeIdx, t.edgeIdx, t.nextEdgeIdx, t.dist, sample)) {
                    t.active = false;
                    continue;
                }
                const dSq = (sample.x - playerX) ** 2 + (sample.z - playerZ) ** 2;
                if (dSq > rSq) {
                    respawnTram(t, playerX, playerZ);
                    t.active = false;
                    continue;
                }

                const sampledGy = sampleRoadSurfaceY(sample.x, sample.z, edge.isBridge, t.lastGroundY);
                if (Number.isFinite(sampledGy)) t.lastGroundY = sampledGy;
                if (!Number.isFinite(t.lastGroundY)) { t.active = false; continue; }

                t.headX = sample.x;
                t.headZ = sample.z;
                t.fwdX = sample.tx;
                t.fwdZ = sample.tz;
                t.heading = Math.atan2(sample.tx, -sample.tz);
                t.active = true;

                const pool = articTramPools[t.modelIdx];
                t.passedThrough = !isDriven && riddenBodies.length > 0
                    && isPassingThrough(riddenBodies, tramBodies(t), t.passedThrough);
                const sectionMeshes = t.passedThrough ? pool.silhouettes : pool.meshes;
                const idx = t.passedThrough ? pool.silhouettesDrawn : pool.drawn;
                const trackAt = tramTrackSampler(t, t.nextEdgeIdx >= 0 ? [t.edgeIdx, t.nextEdgeIdx] : [t.edgeIdx]);
                let cursor = t.dist;
                // The sections meet at the same height, so the tram follows a gradient without steps.
                let frontY = railHeightOf(t, edge.isBridge, trackAt, cursor, isDriven);
                t.roofSections ||= [];
                t.roofSections.length = 0;
                t.wayAhead = tramWayAhead(t);
                for (let sIdx = 0; sIdx < pool.sections.length; sIdx += 1) {
                    const sec = pool.sections[sIdx];
                    const at = placeOnBogies(sec.lengthM, cursor - sec.lengthM * 0.5, trackAt);
                    const rearY = railHeightOf(t, edge.isBridge, trackAt, cursor - sec.lengthM, isDriven);
                    const y = (frontY + rearY) * 0.5 + TRAM_RAIL_TOP_LIFT_M;
                    const pitch = Math.atan2(frontY - rearY, sec.lengthM);
                    const hideSection = isDriven && (
                        (tramInput.cameraMode === 'front' && sIdx === 0)
                        || (tramInput.cameraMode === 'rear' && sIdx === pool.sections.length - 1)
                    );
                    if (hideSection) {
                        mat4.makeScale(0, 0, 0);
                    } else {
                        pos.set(at.x, y, at.z);
                        quat.setFromAxisAngle(UP_AXIS, Math.atan2(-at.fwdZ, at.fwdX))
                            .multiply(pitchQuat.setFromAxisAngle(Z_AXIS, pitch));
                        scaleVec.set(1, 1, 1);
                        mat4.compose(pos, quat, scaleVec);
                    }
                    if (sIdx === 0) {
                        t.cab = {
                            x: at.x + at.fwdX * sec.lengthM * 0.5,
                            y: frontY + TRAM_RAIL_TOP_LIFT_M,
                            z: at.z + at.fwdZ * sec.lengthM * 0.5,
                            fwdX: at.fwdX,
                            fwdZ: at.fwdZ,
                            pitch,
                        };
                    }
                    t.rearCab = { y: rearY + TRAM_RAIL_TOP_LIFT_M, fwdX: at.fwdX, fwdZ: at.fwdZ, pitch };
                    frontY = rearY;
                    sectionMeshes[sIdx].setMatrixAt(idx, mat4);
                    t.roofSections.push({
                        cx: at.x, cz: at.z,
                        roofY: y + (sec.roofH || 3.25),
                        fx: at.fwdX, fz: at.fwdZ,
                        halfLen: sec.lengthM * 0.5 + 0.14,
                        halfW: (sec.halfW || 1.16) + 0.08,
                    });
                    t.tailX = at.x - at.fwdX * sec.lengthM * 0.5;
                    t.tailZ = at.z - at.fwdZ * sec.lengthM * 0.5;
                    cursor -= sec.lengthM + pool.couplingGapM;
                }
                if (isDriven && trackAt(cursor - TRAM_CHASE_BACK_M, railPoint)) t.chase = { x: railPoint.x, z: railPoint.z };
                if (t.passedThrough) pool.silhouettesDrawn += 1;
                else pool.drawn += 1;
                drawnTramTotal += 1;
            }

            for (const pool of articTramPools) {
                for (const m of pool.meshes) {
                    m.count = pool.drawn;
                    if (pool.drawn > 0) m.instanceMatrix.needsUpdate = true;
                }
                for (const m of pool.silhouettes) {
                    m.count = pool.silhouettesDrawn;
                    if (pool.silhouettesDrawn > 0) m.instanceMatrix.needsUpdate = true;
                }
            }
        }

        // ─── 2. Smooth Turning 2-LOD Road Fleet with Steering Front Wheels ──
        drawnCarTotal = 0;
        activeSirens.length = 0;
        let lightbarsDrawn = 0;
        let blinkersDrawn = 0;
        let brakeLampsDrawn = 0;
        const flashPhase = Math.floor(simSec * 7.5) % 2 === 0;
        const npcBlinkPhase = Math.floor(simSec * 2.6) % 2 === 0;
        if (carMesh) {
            let drawnFar = 0;
            carSilhouettes.count = 0;
            // A car that the player's tram or train drives through turns into an outline like a tram.
            const drawnAsSilhouette = (car, x, y, z, lengthScale, heightScale) => {
                car.passedThrough = riddenBodies.length > 0
                    && riddenBodies.some(body => Math.hypot(body.x - x, body.z - z) < 30)
                    && isPassingThrough(riddenBodies, [{
                        x, y, z, fwdX: car.fwdX, fwdZ: car.fwdZ,
                        lengthM: car.lengthM, widthM: car.widthM, heightM: car.roofH || 1.5,
                    }], car.passedThrough);
                if (!car.passedThrough || carSilhouettes.count >= MAX_CAR_SILHOUETTES) return false;
                mat4.compose(pos, quat, scaleVec.set(lengthScale, heightScale, car.widthM / 1.82));
                carSilhouettes.setMatrixAt(carSilhouettes.count, mat4);
                carSilhouettes.count += 1;
                carSilhouettes.instanceMatrix.needsUpdate = true;
                return true;
            };
            for (const slot of roadFleetSlots) {
                slot.drawn = 0;
                slot.wheelsDrawn = 0;
            }
            const rSq = CAR_ACTIVE_RADIUS_M * CAR_ACTIVE_RADIUS_M;
            const detailRSq = CAR_DETAIL_RADIUS_M * CAR_DETAIL_RADIUS_M;
            const roadPolicy = getNpcDriverPolicy(null, { domain: 'road' });
            const LOOKAHEAD_ARCS = [2.2, 4.4, 6.8, 9.4, 12.2, 15.4, 19];
            const pathSamples = LOOKAHEAD_ARCS.map(arcM => ({ arcM, x: 0, y: 0, z: 0, fwdX: 1, fwdZ: 0, heading: 0 }));

            for (let i = 0; i < cars.length; i += 1) {
                const c = cars[i];
                if (c.hijacked) { c.active = false; junctions.release(c.id); continue; }
                let edge = roadEdges[c.edgeIdx];

                // Only recycle far-away cars into outer spawn ring [195..340 m] (never pop-in or overlap!).
                if (!edge || c.needsSpawn || (!c.physicsControlled && !c.inTurn
                    && !pathNearPoint(edge, playerX, playerZ, CAR_ACTIVE_RADIUS_M))) {
                    if (!respawnCar(c, playerX, playerZ)) { c.active = false; continue; }
                    edge = roadEdges[c.edgeIdx];
                }

                // Pre-plan upcoming intersection transition ~50 m before the end of an edge
                // so blinkers activate realistically ahead of turns and topology curves are ready.
                if (!c.inTurn && !c.plannedNextTr && edge.next.length > 0 && (edge.total - c.dist) <= 52) {
                    c.plannedNextTr = pickNextRoadTransition(c.edgeIdx, c);
                }

                // Slow down realistically for curves & intersections + yield to cars/trams ahead
                const edgeSpeedCap = Number.isFinite(edge.speedKph) ? (edge.speedKph / 3.6) : c.speed;
                const cruiseCap = Math.min(c.speed, edgeSpeedCap * 1.08);
                let targetSpeed = Math.min(cruiseCap, bendApproachSpeedMps(bendsAhead(c)) * (c.isBus ? 0.8 : 1));

                if (c.active) {
                    if (!c.npcDriver && typeof roadPolicy.createDriverState === 'function') {
                        c.npcDriver = roadPolicy.createDriverState(c, rng, simSec);
                    }
                    const egoPose = {
                        x: c.x,
                        y: c.y,
                        z: c.z,
                        fwdX: c.fwdX,
                        fwdZ: c.fwdZ,
                        lengthM: c.lengthM,
                        widthM: c.widthM,
                        heightM: c.roofH || 1.5,
                        heading: Math.atan2(c.fwdX, c.fwdZ),
                        stuckForS: c.npcDriver?.stuckForS || 0,
                        priority: c.npcDriver?.priority ?? 0.5,
                        isRoundabout: Boolean(edge.isRoundabout),
                    };
                    if (c.wedged && simSec >= c.pullThroughUntilS && mayPullThroughDeadlock(
                        deadlockView(c),
                        cars.filter(o => o.active && !o.hijacked && o.wedged).map(deadlockView),
                    )) c.pullThroughUntilS = simSec + 4;
                    const ignoreConflict = deadlockIgnore(c, simSec);
                    // 1) Straight oriented-OBB conflict check, used where the route ahead is unknown
                    const straightConflict = roadObbIndex.nearestForwardConflict(egoPose, {
                        selfId: `car:${c.id}`,
                        lookaheadM: 11.5,
                        lateralMarginM: 0.24,
                        ignore: ignoreConflict,
                    });
                    // 2) Curved path-swept OBB lookahead along current curve / roundabout / turnArc
                    const latOff = Number(c.lateralBypassM) || 0;
                    let sampled = 0;
                    const sampleCount = sampleRouteAhead(routeAhead(c), LOOKAHEAD_ARCS, point => {
                        const ps = pathSamples[sampled];
                        ps.x = point.x - point.tz * latOff;
                        ps.y = c.y;
                        ps.z = point.z + point.tx * latOff;
                        ps.fwdX = point.tx;
                        ps.fwdZ = point.tz;
                        ps.heading = Math.atan2(point.tx, point.tz);
                        sampled += 1;
                    });
                    const curveConflict = sampleCount > 0
                        ? roadObbIndex.nearestPathConflict(
                            egoPose,
                            sampleCount === pathSamples.length ? pathSamples : pathSamples.slice(0, sampleCount),
                            { selfId: `car:${c.id}`, lateralMarginM: 0.14, ignore: ignoreConflict },
                        )
                        : null;
                    // The route itself is known this far ahead: a car standing straight
                    // ahead of the bonnet but off that route is not in the way.
                    const routeKnown = sampleCount >= 5;
                    const conflict = routeKnown ? curveConflict : (straightConflict && curveConflict)
                        ? (curveConflict.gapM < straightConflict.gapM ? curveConflict : straightConflict)
                        : (curveConflict || straightConflict);
                    // Traffic that stands still is a queue to join. Swinging out is for
                    // things that will not move: parked cars, wrecks, a stopped player.
                    const blockingCar = conflict?.id.startsWith('car:') ? roadObbIndex.positions.get(conflict.id) : null;
                    if (blockingCar) conflict.isStalledBypassable = false;
                    c.wedged = Boolean(blockingCar && blocksAcross(c, blockingCar.id, blockingCar));

                    const decision = roadPolicy.decideMotion({
                        vehicleId: `car:${c.id}`,
                        pose: egoPose,
                        bodyPose: c.physicsControlled ? { ...egoPose, x: c.physicsX, z: c.physicsZ } : null,
                        cruiseSpeedMps: targetSpeed,
                        currentSpeedMps: c.curSpeed,
                        signals: c.inTurn ? null : cachedSignals,
                        elapsedSeconds: simSec,
                        forwardConflict: conflict,
                        obbIndex: roadObbIndex,
                        roadbedSpace,
                        isEmergency: c.isEmergency,
                        driver: c.npcDriver,
                        rng,
                        nowS: simSec,
                    }, dt);
                    targetSpeed = Math.min(targetSpeed, decision.targetSpeedMps);
                    c.lateralBypassM = decision.lateralOffsetM || 0;
                    c.reverseStepMps = decision.reverseSpeedMps || 0;
                    c.waitingAtRed = Boolean(decision.waitingAtRedSignal);
                    c.waitsForJunction = false;
                    let waitsForExitOf = null;
                    if (!c.inTurn && c.plannedNextTr && !junctions.holds(c.id, c.edgeIdx, c.plannedNextTr.edgeIdx)) {
                        const stopGapM = stopLineDistanceM({
                            laneLengthM: edge.total,
                            distanceM: c.dist,
                            vehicleLengthM: c.lengthM,
                        });
                        // Cars claim in the order they stand in the lane. A claim held
                        // from behind a waiting car would block the crossing for nobody.
                        const claimsInTurn = !cars.some(o => o !== c && o.active && !o.hijacked && !o.inTurn
                            && o.edgeIdx === c.edgeIdx && o.dist > c.dist
                            && !(o.plannedNextTr && junctions.holds(o.id, o.edgeIdx, o.plannedNextTr.edgeIdx)));
                        if (shouldRequestJunction(stopGapM, c.curSpeed)) {
                            const legs = planJunctionCrossing(c);
                            const fullLeg = legs.find(([, to], k) => !exitHasRoom(laneTails.get(to), {
                                entryM: k === 0 ? c.plannedNextTr.dist : 0,
                                vehicleLengthM: c.lengthM,
                                laneLengthM: roadEdges[to].total,
                            }));
                            waitsForExitOf = fullLeg ? laneTails.get(fullLeg[1]).carId : null;
                            let granted = false;
                            // The player and trams have no claim. Let one that is already on
                            // its way through pass, unless it comes from behind on the same lane.
                            const givesWay = legs.some(([from, to]) => externalVehicles.some(ext => (
                                ext.fwdX * c.fwdX + ext.fwdZ * c.fwdZ < 0.7
                                && crossingMeetsApproach(junctions.connector(from, to).points, ext)
                            )) || trams.some(t => (
                                t.active && !isHeldUpBy(tramNode(t.id), c.id, blockerOf)
                                && tramGround(t).some(body => body.fwdX * c.fwdX + body.fwdZ * c.fwdZ < 0.7
                                    && crossingMeetsApproach(junctions.connector(from, to).points, body))
                            )));
                            if (c.waitingAtRed || fullLeg || !claimsInTurn || givesWay) junctions.stopWaiting(c.id);
                            else granted = junctions.request(c.id, legs, simSec, otherId => isHeldUpBy(otherId, c.id, blockerOf));
                            if (!granted) {
                                targetSpeed = Math.min(targetSpeed, stopLineSpeedLimitMps(stopGapM));
                                c.waitsForJunction = claimsInTurn && c.curSpeed < 0.5;
                                // Held back by the stop line, so it has no say in the knot beyond it.
                                c.wedged = false;
                            }
                        } else {
                            junctions.stopWaiting(c.id);
                        }
                    }
                    c.blockedByCarId = c.curSpeed < 0.5
                        ? (blockingCar ? Number(blockingCar.id.slice(4)) : waitsForExitOf)
                        : null;
                    c.queueHops = junctionQueueHops({
                        first: c.waitingAtRed || c.waitsForJunction,
                        leader: c.curSpeed < 0.5 ? conflict : null,
                    });
                    if (decision.shouldHonk && c.honkCooldown <= 0) {
                        const sp = computeSpatialSound({
                            x: c.x,
                            y: Number.isFinite(c.lastGroundY) ? c.lastGroundY + 1.0 : null,
                            z: c.z,
                            vx: c.fwdX * c.curSpeed,
                            vz: c.fwdZ * c.curSpeed,
                            refDistM: 7,
                            maxDistM: 82,
                            baseGain: 0.85,
                            basePitch: c.isBus ? 0.78 : (0.92 + rng() * 0.16),
                        });
                        if (sp.audible) {
                            c.honkCooldown = 5.5 + rng() * 3.0;
                            playHonk({
                                gain: sp.gain,
                                pan: sp.pan,
                                playbackRate: sp.playbackRate,
                                lowpassHz: sp.lowpassHz,
                                allowSynth: true,
                            });
                        }
                    }
                    // Yield cleanly to crossing/adjacent trams
                    c.blockedByTramId = null;
                    const noseOwner = c.physicsControlled ? { ...c, x: c.physicsX, z: c.physicsZ } : c;
                    for (let j = 0; j < trams.length; j += 1) {
                        const t = trams[j];
                        if (!t.active) continue;
                        // It already stands and waits for this car to get off the track.
                        if (t.curSpeed < 0.1 && t.waitsForVehicleId === `car:${c.id}`) continue;
                        if (tramInFrontOfCar(noseOwner, t)) {
                            targetSpeed = 0;
                            c.blockedByTramId = t.id;
                            break;
                        }
                    }
                    // Brake and honk if player steps directly into the lane ahead at street level!
                    // (Never brake/honk at an airplane or jetpack overhead or an overpass above/below.)
                    c.honkCooldown = Math.max(0, c.honkCooldown - dt);
                    const sameVerticalLevel = !Number.isFinite(playerY)
                        || !Number.isFinite(c.lastGroundY)
                        || Math.abs(playerY - c.lastGroundY) <= 3.5;
                    const pdx = playerX - c.x;
                    const pdz = playerZ - c.z;
                    const pFwd = pdx * c.fwdX + pdz * c.fwdZ;
                    const pLat = Math.abs(-pdx * c.fwdZ + pdz * c.fwdX);
                    const noseClear = c.lengthM * 0.5;
                    if (sameVerticalLevel && pFwd > noseClear && pFwd < noseClear + 11.5 && pLat < c.widthM * 0.5 + 0.9) {
                        targetSpeed = pFwd < noseClear + 4.5 ? 0 : Math.min(targetSpeed, 2.0);
                        if (c.honkCooldown <= 0 && c.curSpeed > 1.8) {
                            const sp = computeSpatialSound({
                                x: c.x,
                                y: Number.isFinite(c.lastGroundY) ? c.lastGroundY + 1.0 : null,
                                z: c.z,
                                vx: c.fwdX * c.curSpeed,
                                vz: c.fwdZ * c.curSpeed,
                                refDistM: 7,
                                maxDistM: 75,
                                baseGain: 0.9,
                                basePitch: c.isBus ? 0.78 : (0.92 + rng() * 0.16),
                            });
                            if (sp.audible) {
                                c.honkCooldown = 5.5 + rng() * 3.0;
                                playHonk({
                                    gain: sp.gain,
                                    pan: sp.pan,
                                    playbackRate: sp.playbackRate,
                                    lowpassHz: sp.lowpassHz,
                                    allowSynth: true,
                                });
                            }
                        }
                    }
                    // Update NPC brake lamps & turn-signal blinkers (~85% compliant drivers)
                    c.isBraking = targetSpeed < c.curSpeed - 0.6
                        || (c.curSpeed < 0.35 && (c.waitingAtRed || Boolean(conflict)));
                    if (c.usesBlinkers) {
                        if (Math.abs(c.lateralBypassM) > 0.35) {
                            c.blinkerDir = c.lateralBypassM > 0 ? -1 : 1;
                        } else if (c.inTurn && Number.isFinite(c.turnBlinkerDir)) {
                            c.blinkerDir = c.turnBlinkerDir;
                        } else if (!c.inTurn && c.plannedNextTr && (edge.total - c.dist) <= 45) {
                            const ang = Number(c.plannedNextTr.turnAngleRad) || 0;
                            c.blinkerDir = Math.abs(ang) > 0.28 ? (ang > 0 ? -1 : 1) : 0;
                        } else {
                            c.blinkerDir = 0;
                        }
                    } else {
                        c.blinkerDir = 0;
                    }
                }

                const accel = targetSpeed < c.curSpeed ? 6.8 : 2.6;
                if (c.curSpeed < targetSpeed) c.curSpeed = Math.min(targetSpeed, c.curSpeed + accel * dt);
                else c.curSpeed = Math.max(targetSpeed, c.curSpeed - accel * dt);

                const prevEdgeIdx = c.edgeIdx;
                const prevDist = c.dist;
                const prevInTurn = c.inTurn;
                const prevTurnDist = c.turnDist;
                const prevTravelledM = c.travelledM;
                const prevPlannedTr = c.plannedNextTr;
                const prevCrossing = c.crossingRoute.length ? c.crossingRoute.slice() : null;
                const prevX = c.x;
                const prevZ = c.z;
                const prevYaw = c.yaw;
                const wasActive = c.active;

                const wantedStepM = c.reverseStepMps > 0 ? -c.reverseStepMps * dt : c.curSpeed * dt;
                const signedStepM = c.physicsControlled
                    ? promotedTrafficRouteStepM({
                        hold: c.routeHold,
                        stepM: wantedStepM,
                        dt,
                        actual: { x: c.physicsX, z: c.physicsZ, speedMps: c.physicsSpeed ?? c.curSpeed },
                        target: { x: c.x, z: c.z, heading: Math.atan2(c.fwdX, c.fwdZ) },
                        tuning: GTA_TRAFFIC_TUNING,
                    })
                    : wantedStepM;
                c.travelledM += signedStepM;
                junctions.advance(c.id, c.travelledM);
                if (c.inTurn) {
                    c.turnDist = Math.max(0, c.turnDist + signedStepM);
                    if (c.turnDist >= c.turnArc.total) {
                        const overflow = c.turnDist - c.turnArc.total;
                        junctions.leave(c.id, c.edgeIdx, c.turnNextEdge, c.travelledM - overflow + c.lengthM * 0.5);
                        c.edgeIdx = c.turnNextEdge;
                        c.dist = c.turnArc.resumeDist + overflow;
                        c.inTurn = false;
                        c.plannedNextTr = c.crossingRoute.shift() || null;
                        c.turnBlinkerDir = 0;
                        edge = roadEdges[c.edgeIdx];
                    }
                } else {
                    c.dist = Math.max(0, c.dist + signedStepM);
                    const hasTopoConn = c.plannedNextTr
                        && Array.isArray(edge.nextMeta?.[c.plannedNextTr.edgeIdx]?.points);
                    const turnTrigger = hasTopoConn
                        ? Math.max(0, edge.total - 0.5)
                        : Math.max(0, edge.total - Math.min(5.0, edge.total * 0.28));
                    if (c.dist >= turnTrigger && edge.next.length > 0) {
                        const nextTr = c.plannedNextTr || pickNextRoadTransition(c.edgeIdx, c);
                        c.plannedNextTr = nextTr;
                        if (nextTr && buildTurnConnector(edge, roadEdges[nextTr.edgeIdx], nextTr.dist, c.turnArc, nextTr.edgeIdx)) {
                            c.inTurn = true;
                            c.plannedNextTr = null;
                            c.turnDist = Math.max(0, c.dist - turnTrigger);
                            c.turnNextEdge = nextTr.edgeIdx;
                            const ang = Number(nextTr.turnAngleRad) || 0;
                            c.turnBlinkerDir = Math.abs(ang) > 0.28 ? (ang > 0 ? -1 : 1) : 0;
                        } else if (c.dist >= edge.total && nextTr) {
                            junctions.leave(c.id, c.edgeIdx, nextTr.edgeIdx, c.travelledM + c.lengthM * 0.5);
                            c.edgeIdx = nextTr.edgeIdx;
                            c.dist = nextTr.dist;
                            c.plannedNextTr = c.crossingRoute.shift() || null;
                            edge = roadEdges[c.edgeIdx];
                        }
                    } else if (c.dist >= edge.total) {
                        // Dead-end edge: only recycle outside CAR_SPAWN_MIN_M so vehicles never vanish up close
                        const curDistSq = (c.x - playerX) ** 2 + (c.z - playerZ) ** 2;
                        if (curDistSq > CAR_SPAWN_MIN_M * CAR_SPAWN_MIN_M) {
                            if (respawnCar(c, playerX, playerZ)) edge = roadEdges[c.edgeIdx];
                        } else {
                            c.dist = edge.total;
                            c.curSpeed = 0;
                        }
                    }
                }

                // Sample wheelbase front & rear axles for realistic Ackermann tracking (no jerky corner pivots!)
                const activePath = c.inTurn ? c.turnArc : edge;
                const activeDist = c.inTurn ? c.turnDist : c.dist;
                if (!sampleLocalPolyline(activePath, activeDist, sample)) { c.active = false; continue; }

                const dSq = (sample.x - playerX) ** 2 + (sample.z - playerZ) ** 2;
                if (dSq > rSq) {
                    respawnCar(c, playerX, playerZ);
                    c.active = false;
                    continue;
                }

                const sampledGy = sampleRoadSurfaceY(sample.x, sample.z, activePath.isBridge, c.lastGroundY);
                if (Number.isFinite(sampledGy)) c.lastGroundY = sampledGy;
                if (!Number.isFinite(c.lastGroundY)) { c.active = false; continue; }

                const halfWb = c.wheelBaseM * 0.5;
                sampleLocalPolyline(activePath, Math.min(activePath.total, activeDist + halfWb), bogieFront);
                sampleLocalPolyline(activePath, Math.max(0, activeDist - halfWb), bogieRear);
                const axDx = bogieFront.x - bogieRear.x;
                const axDz = bogieFront.z - bogieRear.z;
                const desiredYaw = Math.hypot(axDx, axDz) > 0.1
                    ? Math.atan2(-axDz, axDx)
                    : Math.atan2(-sample.tz, sample.tx);

                let nextYaw = desiredYaw;
                if (c.yawInit) {
                    const diff = wrapAngle(desiredYaw - c.yaw);
                    const maxStep = c.maxYawRate * dt * Math.max(0.35, Math.min(1.2, c.curSpeed / 5.0));
                    nextYaw = wrapAngle(c.yaw + Math.max(-maxStep, Math.min(maxStep, diff)));
                }

                const latBypass = Number(c.lateralBypassM) || 0;
                let candX = sample.x - sample.tz * latBypass;
                let candZ = sample.z + sample.tx * latBypass;
                let candFwdX = Math.cos(nextYaw);
                let candFwdZ = -Math.sin(nextYaw);

                // Hard non-penetration post-step OBB guard: never allow two road vehicles to merge
                // halfway into each other even on tight curves, merges, or simultaneous same-frame steps.
                if (wasActive && !c.physicsControlled && Math.abs(signedStepM) > 1e-4) {
                    const prevPose = {
                        x: prevX,
                        y: c.lastGroundY,
                        z: prevZ,
                        heading: Math.atan2(c.fwdX, c.fwdZ),
                        lengthM: c.lengthM,
                        widthM: c.widthM,
                        heightM: c.roofH || 1.5,
                    };
                    const candPose = {
                        x: candX,
                        y: c.lastGroundY,
                        z: candZ,
                        heading: Math.atan2(candFwdX, candFwdZ),
                        lengthM: c.lengthM,
                        widthM: c.widthM,
                        heightM: c.roofH || 1.5,
                    };
                    const hitId = roadObbIndex.blocker(
                        `car:${c.id}`, candPose, prevPose, deadlockIgnore(c, simSec), 0.06,
                    );
                    if (hitId) {
                        const hitOther = roadObbIndex.positions.get(hitId);
                        const wasAlreadyBlocked = roadObbIndex.blocked(`car:${c.id}`, prevPose, prevPose, (id) => id !== hitId, 0.06);
                        const movingCloser = !hitOther
                            || Math.hypot(candX - hitOther.x, candZ - hitOther.z)
                                <= Math.hypot(prevX - hitOther.x, prevZ - hitOther.z);
                        if (!wasAlreadyBlocked || movingCloser) {
                            // The step is undone as a whole. A different turn picked on the
                            // next try would leave the first one claimed for good.
                            if (c.edgeIdx !== prevEdgeIdx) junctions.leave(c.id, prevEdgeIdx, c.edgeIdx, Infinity);
                            c.plannedNextTr = prevPlannedTr;
                            c.crossingRoute = prevCrossing || [];
                            c.travelledM = prevTravelledM;
                            c.edgeIdx = prevEdgeIdx;
                            c.dist = prevDist;
                            c.inTurn = prevInTurn;
                            c.turnDist = prevTurnDist;
                            c.curSpeed = 0;
                            c.isBraking = true;
                            c.wedged = Boolean(hitOther && blocksAcross(c, hitId, hitOther));
                            candX = prevX;
                            candZ = prevZ;
                            nextYaw = prevYaw;
                            candFwdX = c.fwdX;
                            candFwdZ = c.fwdZ;
                        }
                    }
                }

                c.yaw = nextYaw;
                c.yawInit = true;

                // Look ahead slightly to drive front-wheel Ackermann steering angle
                sampleLocalPolyline(activePath, Math.min(activePath.total, activeDist + halfWb + 2.8), probePt);
                const lookYaw = Math.atan2(-probePt.tz, probePt.tx);
                const targetSteer = Math.max(-0.56, Math.min(0.56, wrapAngle(lookYaw - c.yaw) * 1.45));
                c.steerRad += (targetSteer - c.steerRad) * Math.min(1, dt * 8.0);

                const slot = roadFleetSlots[c.specIdx];
                const wheelR = slot.geos?.wheelMeta?.wheelRadius || 0.34;
                c.wheelSpin = (c.wheelSpin + (c.curSpeed * dt) / Math.max(0.2, wheelR)) % (Math.PI * 2);

                c.x = candX;
                c.y = c.lastGroundY;
                c.z = candZ;
                c.fwdX = candFwdX;
                c.fwdZ = candFwdZ;
                c.active = true;

                // Refresh spatial OBB immediately so subsequent vehicles in the same frame see our true pose!
                roadObbIndex.set(`car:${c.id}`, {
                    x: c.physicsControlled && Number.isFinite(c.physicsX) ? c.physicsX : c.x,
                    y: c.physicsControlled && Number.isFinite(c.physicsY) ? c.physicsY : c.y,
                    z: c.physicsControlled && Number.isFinite(c.physicsZ) ? c.physicsZ : c.z,
                    fwdX: c.fwdX,
                    fwdZ: c.fwdZ,
                    lengthM: c.lengthM,
                    widthM: c.widthM,
                    heightM: c.roofH || 1.5,
                    speedMps: c.physicsControlled ? (c.physicsSpeed || 0) : c.curSpeed,
                    isStatic: false,
                    stuckForS: c.npcDriver?.stuckForS || 0,
                    priority: c.npcDriver?.priority ?? 0.5,
                    isRoundabout: Boolean(roadEdges[c.edgeIdx]?.isRoundabout),
                    waitingAtRed: Boolean(c.waitingAtRed),
                });

                const drawX = c.physicsControlled && Number.isFinite(c.physicsX) ? c.physicsX : c.x;
                const drawY = c.physicsControlled && Number.isFinite(c.physicsY) ? c.physicsY : c.y;
                const drawZ = c.physicsControlled && Number.isFinite(c.physicsZ) ? c.physicsZ : c.z;
                const drawYaw = c.physicsControlled && Number.isFinite(c.physicsHeading)
                    ? Math.atan2(-Math.cos(c.physicsHeading), Math.sin(c.physicsHeading))
                    : c.yaw;

                pos.set(drawX, drawY, drawZ);
                quat.setFromAxisAngle(UP_AXIS, drawYaw);

                if (drawnAsSilhouette(c, drawX, drawY, drawZ, c.lengthM / 4.25, c.isBus ? 1.72 : 1)) {
                    // Nothing else of it is drawn.
                } else if (dSq <= detailRSq && slot.ready) {
                    scaleVec.set(1, 1, 1);
                    mat4.compose(pos, quat, scaleVec);
                    const idx = slot.drawn;
                    slot.bodyMesh.setMatrixAt(idx, mat4);
                    slot.bodyMesh.setColorAt(idx, c.color);
                    slot.detailsMesh.setMatrixAt(idx, mat4);
                    if (slot.lightsMesh) slot.lightsMesh.setMatrixAt(idx, mat4);
                    slot.drawn += 1;

                    // Flashing roof lightbar & proximity siren for police / ambulance
                    if (c.isEmergency && lightbarsDrawn < 32) {
                        const lbColor = ((c.id + (flashPhase ? 1 : 0)) % 2 === 0) ? LIGHTBAR_BLUE : LIGHTBAR_RED;
                        pos.set(drawX, drawY + c.roofH, drawZ);
                        mat4.compose(pos, quat, scaleVec);
                        lightbarMesh.setMatrixAt(lightbarsDrawn, mat4);
                        lightbarMesh.setColorAt(lightbarsDrawn, lbColor);
                        lightbarsDrawn += 1;
                        // Restore vehicle transform for wheel composition
                        pos.set(drawX, drawY, drawZ);
                        mat4.compose(pos, quat, scaleVec);
                    }

                    // Active NPC amber blinkers (front + rear corner on signaling side) & bright red brake lamps
                    if (c.blinkerDir !== 0 && npcBlinkPhase && blinkersDrawn + 2 <= MAX_CARS * 2) {
                        const halfL = c.lengthM * 0.5 - 0.08;
                        const latSign = c.blinkerDir < 0 ? -1 : 1; // local -Z is left, +Z is right for +X-forward fleet meshes
                        const sideZ = latSign * (c.widthM * 0.5 - 0.14);
                        const lampY = c.isBus ? 0.92 : 0.64;
                        for (const endX of [halfL, -halfL]) {
                            localWheelMat.makeTranslation(endX, lampY, sideZ);
                            wheelMat.multiplyMatrices(mat4, localWheelMat);
                            npcBlinkerMesh.setMatrixAt(blinkersDrawn, wheelMat);
                            blinkersDrawn += 1;
                        }
                    }
                    if (c.isBraking && brakeLampsDrawn + 2 <= MAX_CARS * 2) {
                        const rearX = -(c.lengthM * 0.5 - 0.02);
                        const sideZ = c.widthM * 0.5 - 0.28;
                        const lampY = c.isBus ? 1.05 : 0.68;
                        for (const sz of [-sideZ, sideZ]) {
                            localWheelMat.makeTranslation(rearX, lampY, sz);
                            wheelMat.multiplyMatrices(mat4, localWheelMat);
                            npcBrakeMesh.setMatrixAt(brakeLampsDrawn, wheelMat);
                            brakeLampsDrawn += 1;
                        }
                    }

                    // Render all 4 independently spinning + front-steering wheels
                    if (slot.wheelMesh && slot.geos?.wheelMeta) {
                        const wm = slot.geos.wheelMeta;
                        const wConfigs = [
                            [wm.frontAxleX, -wm.wheelHalfTrack, c.steerRad, false],
                            [wm.frontAxleX, wm.wheelHalfTrack, c.steerRad, true],
                            [wm.rearAxleX, -wm.wheelHalfTrack, 0, false],
                            [wm.rearAxleX, wm.wheelHalfTrack, 0, true],
                        ];
                        for (let w = 0; w < 4; w += 1) {
                            const [wx, wz, steer, isRight] = wConfigs[w];
                            wheelSteerQuat.setFromAxisAngle(UP_AXIS, steer + (isRight ? Math.PI : 0));
                            wheelSpinQuat.setFromAxisAngle(Z_AXIS, isRight ? c.wheelSpin : -c.wheelSpin);
                            wheelQuat.copy(wheelSteerQuat).multiply(wheelSpinQuat);
                            localWheelMat.compose(
                                pos.set(wx, wm.wheelRadius, wz),
                                wheelQuat,
                                scaleVec,
                            );
                            wheelMat.multiplyMatrices(mat4, localWheelMat);
                            slot.wheelMesh.setMatrixAt(slot.wheelsDrawn, wheelMat);
                            slot.wheelsDrawn += 1;
                        }
                    }
                } else {
                    scaleVec.set(c.lengthM / 4.25, c.isBus ? 1.72 : 1, c.widthM / 1.82);
                    mat4.compose(pos, quat, scaleVec);
                    carMesh.setMatrixAt(drawnFar, mat4);
                    carMesh.setColorAt(drawnFar, c.color);
                    carLightsMesh.setMatrixAt(drawnFar, mat4);
                    drawnFar += 1;
                }
                if (c.isEmergency) {
                    const sp = computeSpatialSound({
                        x: c.x,
                        y: Number.isFinite(c.lastGroundY) ? c.lastGroundY + c.roofH : null,
                        z: c.z,
                        vx: c.fwdX * c.curSpeed,
                        vz: c.fwdZ * c.curSpeed,
                        refDistM: 12,
                        maxDistM: 260,
                        rolloff: 1.8,
                        baseGain: 1.0,
                    });
                    if (sp.audible) {
                        activeSirens.push({
                            key: c,
                            livery: c.livery,
                            distanceM: sp.distanceM,
                            gain: sp.gain,
                            pan: sp.pan,
                            dopplerRate: sp.dopplerRate,
                            lowpassHz: sp.lowpassHz,
                        });
                    }
                }
                drawnCarTotal += 1;
            }

            // Append stationary curbside parked cars directly into the same fleet InstancedMeshes (+0 draws!)
            for (let i = 0; i < parkedCurbCars.length; i += 1) {
                const pc = parkedCurbCars[i];
                if (pc.hijacked) continue;
                const dSq = (pc.x - playerX) ** 2 + (pc.z - playerZ) ** 2;
                if (dSq > rSq) continue;
                const sGy = sampleRoadSurfaceY(pc.x, pc.z, false, pc.lastGroundY);
                if (Number.isFinite(sGy)) pc.lastGroundY = sGy;
                if (!Number.isFinite(pc.lastGroundY)) continue;
                const slot = roadFleetSlots[pc.specIdx];
                pos.set(pc.x, pc.lastGroundY, pc.z);
                quat.setFromAxisAngle(UP_AXIS, pc.yaw);
                if (drawnAsSilhouette(pc, pc.x, pc.lastGroundY, pc.z, pc.lengthM / 4.25, 1)) continue;
                if (dSq <= detailRSq && slot.ready) {
                    scaleVec.set(1, 1, 1);
                    mat4.compose(pos, quat, scaleVec);
                    const idx = slot.drawn;
                    slot.bodyMesh.setMatrixAt(idx, mat4);
                    slot.bodyMesh.setColorAt(idx, pc.color);
                    slot.detailsMesh.setMatrixAt(idx, mat4);
                    slot.drawn += 1;
                    if (slot.wheelMesh && slot.geos?.wheelMeta) {
                        const wm = slot.geos.wheelMeta;
                        const wConfigs = [
                            [wm.frontAxleX, -wm.wheelHalfTrack, false],
                            [wm.frontAxleX, wm.wheelHalfTrack, true],
                            [wm.rearAxleX, -wm.wheelHalfTrack, false],
                            [wm.rearAxleX, wm.wheelHalfTrack, true],
                        ];
                        for (let w = 0; w < 4; w += 1) {
                            const [wx, wz, isRight] = wConfigs[w];
                            wheelQuat.setFromAxisAngle(UP_AXIS, isRight ? Math.PI : 0);
                            localWheelMat.compose(pos.set(wx, wm.wheelRadius, wz), wheelQuat, scaleVec);
                            wheelMat.multiplyMatrices(mat4, localWheelMat);
                            slot.wheelMesh.setMatrixAt(slot.wheelsDrawn, wheelMat);
                            slot.wheelsDrawn += 1;
                        }
                    }
                } else {
                    scaleVec.set(pc.lengthM / 4.25, 1, pc.widthM / 1.82);
                    mat4.compose(pos, quat, scaleVec);
                    carMesh.setMatrixAt(drawnFar, mat4);
                    carMesh.setColorAt(drawnFar, pc.color);
                    drawnFar += 1;
                }
            }

            lightbarMesh.count = lightbarsDrawn;
            if (lightbarsDrawn > 0) {
                lightbarMesh.instanceMatrix.needsUpdate = true;
                if (lightbarMesh.instanceColor) lightbarMesh.instanceColor.needsUpdate = true;
            }
            npcBlinkerMesh.count = blinkersDrawn;
            if (blinkersDrawn > 0) npcBlinkerMesh.instanceMatrix.needsUpdate = true;
            npcBrakeMesh.count = brakeLampsDrawn;
            if (brakeLampsDrawn > 0) npcBrakeMesh.instanceMatrix.needsUpdate = true;
            updateSirens(activeSirens);

            for (const slot of roadFleetSlots) {
                if (!slot.ready) continue;
                slot.bodyMesh.count = slot.drawn;
                slot.detailsMesh.count = slot.drawn;
                if (slot.lightsMesh) slot.lightsMesh.count = slot.drawn;
                if (slot.wheelMesh) slot.wheelMesh.count = slot.wheelsDrawn;
                if (slot.drawn > 0) {
                    slot.bodyMesh.instanceMatrix.needsUpdate = true;
                    if (slot.bodyMesh.instanceColor) slot.bodyMesh.instanceColor.needsUpdate = true;
                    slot.detailsMesh.instanceMatrix.needsUpdate = true;
                    if (slot.lightsMesh) slot.lightsMesh.instanceMatrix.needsUpdate = true;
                    if (slot.wheelMesh && slot.wheelsDrawn > 0) slot.wheelMesh.instanceMatrix.needsUpdate = true;
                }
            }
            carMesh.count = drawnFar;
            carLightsMesh.count = drawnFar;
            if (drawnFar > 0) {
                carMesh.instanceMatrix.needsUpdate = true;
                if (carMesh.instanceColor) carMesh.instanceColor.needsUpdate = true;
                carLightsMesh.instanceMatrix.needsUpdate = true;
            }
        }

        // ─── 1b. Heavy-Rail Articulated 3-Car Trains (per-car bogie curve & grade tracking) ───
        if (trainCarMeshes.length === HZ_7022_CAR_COUNT && trains.length) {
            const TRAIN_BOGIE_HALF_M = 8.4;
            const TRAIN_HEADWAY_M = 115.0;
            const basisX = new THREE.Vector3();
            const basisY = new THREE.Vector3();
            const basisZ = new THREE.Vector3();
            const sampleFlag = (arr, path, d) => {
                if (!arr || !arr.length) return false;
                const cum = path.cum;
                const clamped = Math.max(0, Math.min(path.total, d));
                let lo = 0;
                let hi = cum.length - 1;
                while (lo + 1 < hi) {
                    const mid = (lo + hi) >> 1;
                    if (cum[mid] <= clamped) lo = mid;
                    else hi = mid;
                }
                return Boolean(arr[lo] && arr[hi]);
            };
            const sampleTrainPt = (path, d, out) => {
                let ok = false;
                if (d < 0) {
                    ok = sampleLocalPolyline(path, 0, out);
                    if (ok) { out.x += out.tx * d; out.z += out.tz * d; }
                } else if (d > path.total) {
                    ok = sampleLocalPolyline(path, path.total, out);
                    if (ok) {
                        const extra = d - path.total;
                        out.x += out.tx * extra;
                        out.z += out.tz * extra;
                    }
                } else {
                    ok = sampleLocalPolyline(path, d, out);
                }
                if (ok) {
                    out.tunnel = sampleFlag(path?.tunnelFlags, path, d);
                    out.bridge = sampleFlag(path?.bridgeFlags, path, d);
                }
                return ok;
            };
            let drawnTrains = 0;
            let silhouetteTrains = 0;
            for (let i = 0; i < trains.length; i += 1) {
                const tr = trains[i];
                const path = trainPaths[tr.pathIdx];
                if (!path) continue;
                const isDrivenTrain = i === controlledTrainIdx;
                if (isDrivenTrain) {
                    const MAX_TRAIN_SPEED = 28.0; // ~100 km/h
                    if (tramInput.throttle && !tramInput.doorsOpen) {
                        tr.curSpeed = Math.min(MAX_TRAIN_SPEED, tr.curSpeed + 5.2 * dt);
                    } else if (tramInput.brake) {
                        if (tr.turnedBack) {
                            // Holding on after turning round: creep along the corridor
                            tr.curSpeed = Math.min(1.2, tr.curSpeed + 1.5 * dt);
                        } else if (tr.curSpeed > 0.15) {
                            tr.curSpeed = Math.max(0, tr.curSpeed - 8.5 * dt);
                        } else {
                            // The driver changes ends once per press, not on every frame S is held
                            tr.dir = -tr.dir;
                            tr.curSpeed = 0;
                            tr.turnedBack = true;
                        }
                    } else {
                        // Gentle rail rolling resistance
                        tr.curSpeed = Math.max(0, tr.curSpeed - 0.55 * dt);
                    }
                    if (!tramInput.brake) tr.turnedBack = false;
                    const prevDist = tr.dist;
                    tr.dist += tr.dir * tr.curSpeed * dt;
                    const onRails = trainDistWithin(path, tr.dist);
                    if (onRails !== tr.dist) { tr.dist = onRails; tr.curSpeed = 0; }
                    tr.tripM = (tr.tripM || 0) + Math.abs(tr.dist - prevDist);
                } else {
                    // Maintain safe headway behind any train ahead on the same track, and yield
                    // to oncoming trains on single-track lines so trains never pass through each other.
                    if (path.oneway && tr.dir < 0) tr.dir = 1;
                    let targetSpeed = tr.speed;
                    let blocked = false;
                    for (let j = 0; j < trains.length; j += 1) {
                        if (i === j) continue;
                        const other = trains[j];
                        if (other.pathIdx !== tr.pathIdx) {
                            // Routes share track beyond a turnout: give way to a train on the same vertical level.
                            if (!other.active || !tr.active) continue;
                            if (Number.isFinite(other.y) && Number.isFinite(tr.y) && Math.abs(other.y - tr.y) > 4.5) continue;
                            const dx = other.x - tr.x;
                            const dz = other.z - tr.z;
                            const along = dx * tr.fwdX + dz * tr.fwdZ;
                            if (along > 0 && along < 110 && Math.abs(dx * tr.fwdZ - dz * tr.fwdX) < 2.2) blocked = true;
                            continue;
                        }
                        const ahead = (other.dist - tr.dist) * tr.dir;
                        if (other.dir === tr.dir) {
                            if (ahead > 0 && ahead < TRAIN_HEADWAY_M) {
                                targetSpeed = Math.min(targetSpeed, ahead < 84 ? 0 : other.curSpeed * 0.8);
                            }
                        } else if (ahead > 0 && ahead < 130) {
                            // Oncoming train on a single-track line: stop cleanly at safe separation
                            blocked = true;
                        }
                    }
                    if (blocked) targetSpeed = 0;
                    tr.curSpeed += (targetSpeed - tr.curSpeed) * Math.min(1, dt * 2.5);
                    // Two trains facing each other would stand forever: after a while the one free to do so turns back.
                    tr.blockedSec = blocked ? tr.blockedSec + dt : 0;
                    if (tr.blockedSec > 6 && !path.oneway) { tr.dir = -tr.dir; tr.blockedSec = 0; }
                    tr.dist += tr.dir * tr.curSpeed * dt;
                    const onRails = trainDistWithin(path, tr.dist);
                    if (onRails !== tr.dist) {
                        tr.dist = onRails;
                        if (!path.oneway) {
                            tr.dir = -tr.dir;
                        } else {
                            // Wait at the end of the line, and start over once nobody can see it.
                            const start = trainDistWithin(path, 0);
                            const startBlocked = trains.some((o, oi) => oi !== i && o.pathIdx === tr.pathIdx && o.dist < start + 110);
                            const farFrom = (d) => sampleTrainPt(path, d, sample)
                                && (sample.x - playerX) ** 2 + (sample.z - playerZ) ** 2 > 500 * 500;
                            if (!startBlocked && farFrom(start) && farFrom(tr.dist)) {
                                tr.dist = start;
                                tr.lastGroundY = NaN;
                            } else {
                                tr.curSpeed = 0;
                            }
                        }
                    }
                }
                if (!sampleTrainPt(path, tr.dist, sample)) { tr.active = false; tr.carBoxes.length = 0; continue; }
                if (!isDrivenTrain && (sample.x - playerX) ** 2 + (sample.z - playerZ) ** 2 > 950 * 950) {
                    tr.active = false;
                    tr.carBoxes.length = 0;
                    continue;
                }
                const railMaxY = Number.isFinite(tr.lastGroundY) ? tr.lastGroundY + 2.8 : Infinity;
                const centerRailY = sampleTrainRailY(sample.x, sample.z, railMaxY, Boolean(sample.tunnel), Boolean(sample.bridge));
                if (Number.isFinite(centerRailY)) {
                    if (!Number.isFinite(tr.lastGroundY) || Math.abs(centerRailY - tr.lastGroundY) < 2.2) {
                        tr.lastGroundY = centerRailY;
                    } else {
                        tr.lastGroundY += (centerRailY - tr.lastGroundY) * Math.min(1, dt * 4.0);
                    }
                }
                if (!Number.isFinite(tr.lastGroundY)) { tr.active = false; tr.carBoxes.length = 0; continue; }

                const baseFx = sample.tx * tr.dir;
                const baseFz = sample.tz * tr.dir;
                tr.x = sample.x;
                tr.y = tr.lastGroundY + HEAVY_RAIL_TOP_LIFT_M;
                tr.z = sample.z;
                tr.fwdX = baseFx;
                tr.fwdZ = baseFz;
                tr.headX = sample.x + baseFx * (HZ_7022_CAR_SPACING_M + HZ_7022_CAR_LENGTH_M * 0.45);
                tr.headY = tr.y;
                tr.headZ = sample.z + baseFz * (HZ_7022_CAR_SPACING_M + HZ_7022_CAR_LENGTH_M * 0.45);
                tr.tailX = sample.x - baseFx * (HZ_7022_CAR_SPACING_M + HZ_7022_CAR_LENGTH_M * 0.45);
                tr.tailY = tr.y;
                tr.tailZ = sample.z - baseFz * (HZ_7022_CAR_SPACING_M + HZ_7022_CAR_LENGTH_M * 0.45);
                tr.pitch = 0;
                const surfaceAtTrain = sampleGroundY(sample.x, sample.z);
                tr.inTunnel = Boolean(sample.tunnel)
                    || (Number.isFinite(surfaceAtTrain) && surfaceAtTrain > tr.y + 3.2);
                tr.heading = Math.atan2(baseFx, -baseFz);
                tr.passedThrough = !isDrivenTrain && riddenBodies.length > 0
                    && isPassingThrough(riddenBodies, trainBodies(tr), tr.passedThrough);
                tr.active = true;
                tr.carBoxes.length = 0;

                // Position each of the 3 cars independently on its own front & rear bogies along the rail
                // carIdx 2 = lead cab (+Z nose/headlights), 1 = middle coach, 0 = rear cab (-Z nose/taillights)
                for (let ci = 0; ci < HZ_7022_CAR_COUNT; ci += 1) {
                    const carDist = tr.dist + (ci - 1) * HZ_7022_CAR_SPACING_M * tr.dir;
                    sampleTrainPt(path, carDist + TRAIN_BOGIE_HALF_M * tr.dir, bogieFront);
                    sampleTrainPt(path, carDist - TRAIN_BOGIE_HALF_M * tr.dir, bogieRear);
                    const cx = (bogieFront.x + bogieRear.x) * 0.5;
                    const cz = (bogieFront.z + bogieRear.z) * 0.5;
                    const yF = sampleTrainRailY(bogieFront.x, bogieFront.z, railMaxY, Boolean(bogieFront.tunnel), Boolean(bogieFront.bridge));
                    const yR = sampleTrainRailY(bogieRear.x, bogieRear.z, railMaxY, Boolean(bogieRear.tunnel), Boolean(bogieRear.bridge));
                    const validF = Number.isFinite(yF) && Math.abs(yF - tr.lastGroundY) < 3.5 ? yF : tr.lastGroundY;
                    const validR = Number.isFinite(yR) && Math.abs(yR - tr.lastGroundY) < 3.5 ? yR : tr.lastGroundY;
                    const cy = (validF + validR) * 0.5 + HEAVY_RAIL_TOP_LIFT_M;
                    let fx = bogieFront.x - bogieRear.x;
                    let fy = validF - validR;
                    let fz = bogieFront.z - bogieRear.z;
                    const fLen = Math.hypot(fx, fy, fz);
                    if (fLen > 1e-3) {
                        fx /= fLen; fy /= fLen; fz /= fLen;
                    } else {
                        fx = baseFx; fy = 0; fz = baseFz;
                    }
                    if (ci === HZ_7022_CAR_COUNT - 1) {
                        tr.headX = cx + fx * (HZ_7022_CAR_LENGTH_M * 0.44);
                        tr.headY = cy + fy * (HZ_7022_CAR_LENGTH_M * 0.44);
                        tr.headZ = cz + fz * (HZ_7022_CAR_LENGTH_M * 0.44);
                        tr.fwdX = fx;
                        tr.fwdZ = fz;
                        tr.pitch = Math.asin(Math.max(-0.25, Math.min(0.25, fy)));
                        if (bogieFront.tunnel || bogieRear.tunnel) tr.inTunnel = true;
                    } else if (ci === 0) {
                        tr.tailX = cx - fx * (HZ_7022_CAR_LENGTH_M * 0.44);
                        tr.tailY = cy - fy * (HZ_7022_CAR_LENGTH_M * 0.44);
                        tr.tailZ = cz - fz * (HZ_7022_CAR_LENGTH_M * 0.44);
                    }
                    const hideCar = isDrivenTrain && (
                        (tramInput.cameraMode === 'front' && ci === HZ_7022_CAR_COUNT - 1)
                        || (tramInput.cameraMode === 'rear' && ci === 0)
                    );
                    if (hideCar) {
                        mat4.makeScale(0, 0, 0);
                    } else {
                        // Build right-handed basis with car +Z pointing along exact bogie-to-bogie forward vector
                        basisZ.set(fx, fy, fz);
                        basisX.crossVectors(UP_AXIS, basisZ);
                        if (basisX.lengthSq() < 1e-6) basisX.set(1, 0, 0);
                        else basisX.normalize();
                        basisY.crossVectors(basisZ, basisX).normalize();
                        mat4.makeBasis(basisX, basisY, basisZ);
                        mat4.setPosition(cx, cy, cz);
                    }
                    if (tr.passedThrough) trainCarSilhouettes[ci].setMatrixAt(silhouetteTrains, mat4);
                    else trainCarMeshes[ci].setMatrixAt(drawnTrains, mat4);

                    const horizLen = Math.hypot(fx, fz) || 1;
                    tr.carBoxes.push({
                        cx, cz,
                        fx: fx / horizLen,
                        fz: fz / horizLen,
                        roofY: cy + 3.85,
                    });
                }
                if (tr.passedThrough) silhouetteTrains += 1;
                else drawnTrains += 1;
            }
            for (let ci = 0; ci < trainCarMeshes.length; ci += 1) {
                trainCarMeshes[ci].count = drawnTrains;
                if (drawnTrains > 0) trainCarMeshes[ci].instanceMatrix.needsUpdate = true;
                trainCarSilhouettes[ci].count = silhouetteTrains;
                if (silhouetteTrains > 0) trainCarSilhouettes[ci].instanceMatrix.needsUpdate = true;
            }
        }

        // ─── 2b. Animated GPU-Instanced Cyclists ────────────────────────────
        drawnCyclistTotal = 0;
        if (cyclistMesh && cyclistWheelMesh && cyclists.length) {
            let bikeWheelsDrawn = 0;
            const cyRSq = CYCLIST_ACTIVE_RADIUS_M * CYCLIST_ACTIVE_RADIUS_M;
            for (let i = 0; i < cyclists.length; i += 1) {
                const cy = cyclists[i];
                let edge = roadEdges[cy.edgeIdx];
                if (!edge || !pathNearPoint(edge, playerX, playerZ, CYCLIST_ACTIVE_RADIUS_M)) {
                    const pick = pickEdge(roadEdges, roadSeedPool, playerX, playerZ, 95, CYCLIST_ACTIVE_RADIUS_M * 0.9);
                    if (!pick) continue;
                    cy.edgeIdx = pick.edgeIdx;
                    cy.dist = pick.dist;
                    edge = roadEdges[cy.edgeIdx];
                }
                cy.dist += cy.curSpeed * dt;
                if (cy.dist >= edge.total) {
                    const nextTr = pickNextRoadTransition(cy.edgeIdx);
                    if (nextTr) {
                        cy.edgeIdx = nextTr.edgeIdx;
                        cy.dist = nextTr.dist;
                        edge = roadEdges[cy.edgeIdx];
                    } else {
                        cy.dist = 0;
                    }
                }
                if (!sampleLocalPolyline(edge, cy.dist, sample)) continue;
                // Offset 0.85 m toward the right curb edge of the driving lane
                const rx = -sample.tz;
                const rz = sample.tx;
                const bx = sample.x + rx * 0.85;
                const bz = sample.z + rz * 0.85;
                if ((bx - playerX) ** 2 + (bz - playerZ) ** 2 > cyRSq) continue;
                const sampledGy = sampleRoadSurfaceY(bx, bz, edge.isBridge, cy.lastGroundY, sample.x, sample.z);
                if (Number.isFinite(sampledGy)) cy.lastGroundY = sampledGy;
                if (!Number.isFinite(cy.lastGroundY)) continue;

                const yaw = Math.atan2(-sample.tz, sample.tx);
                cy.wheelSpin = (cy.wheelSpin + (cy.curSpeed * dt) / 0.34) % (Math.PI * 2);
                pos.set(bx, cy.lastGroundY, bz);
                quat.setFromAxisAngle(UP_AXIS, yaw);
                scaleVec.set(1, 1, 1);
                mat4.compose(pos, quat, scaleVec);
                writeStyleSlot(cyclistMesh, drawnCyclistTotal, mat4, cy.color, cy.skinColor, cy.helmetColor);

                // Front & rear spinning bicycle wheels
                wheelSpinQuat.setFromAxisAngle(Z_AXIS, -cy.wheelSpin);
                for (const wx of [0.54, -0.50]) {
                    localWheelMat.compose(pos.set(wx, 0.34, 0), wheelSpinQuat, scaleVec);
                    wheelMat.multiplyMatrices(mat4, localWheelMat);
                    cyclistWheelMesh.setMatrixAt(bikeWheelsDrawn, wheelMat);
                    bikeWheelsDrawn += 1;
                }
                drawnCyclistTotal += 1;
            }
            cyclistMesh.mesh.count = drawnCyclistTotal;
            cyclistWheelMesh.count = bikeWheelsDrawn;
            if (drawnCyclistTotal > 0) {
                cyclistMesh.mesh.instanceMatrix.needsUpdate = true;
                if (cyclistMesh.mesh.instanceColor) cyclistMesh.mesh.instanceColor.needsUpdate = true;
                cyclistMesh.skinAttr.needsUpdate = true;
                cyclistMesh.hairAttr.needsUpdate = true;
                cyclistWheelMesh.instanceMatrix.needsUpdate = true;
            }
        }

        // ─── 3. Diverse Pedestrians (Men, Women, Children) & Leashed Dogs ───
        drawnPedTotal = 0;
        drawnDogTotal = 0;
        if (pedArchetypeMeshes.length && walkPaths.length) {
            for (const am of pedArchetypeMeshes) am.drawn = 0;
            for (const dp of dogBreedPools) dp.drawn = 0;
            let trouserLegsDrawn = 0;
            let skirtLegsDrawn = 0;
            let armsDrawn = 0;
            let leashesDrawn = 0;
            const rSq = PED_ACTIVE_RADIUS_M * PED_ACTIVE_RADIUS_M;

            for (let i = 0; i < peds.length; i += 1) {
                const p = peds[i];
                let path = walkPaths[p.pathIdx];
                if (!pathNearPoint(path, playerX, playerZ, PED_ACTIVE_RADIUS_M)) {
                    const pick = pickWalkPathAndDist(playerX, playerZ, PED_SPAWN_MIN_M, PED_ACTIVE_RADIUS_M * 0.92);
                    if (!pick) { p.dogActive = false; continue; }
                    p.pathIdx = pick.pathIdx;
                    path = walkPaths[p.pathIdx];
                    p.dist = pick.dist;
                    // Two who talk to each other move together.
                    const partner = p.isConversing ? peds[p.convPartner] : null;
                    if (partner) Object.assign(partner, { pathIdx: p.pathIdx, dist: p.dist, lateralOff: p.lateralOff });
                }

                if (p.isConversing) {
                    // Conversing sidewalk pairs stand face-to-face and gesture lightly
                    p.phase += dt * 2.2;
                } else if (!p.dogHeld && now >= p.dogPetUntilMs) {
                    p.dist += p.dir * p.speed * dt;
                    if (p.dist > path.total) { p.dist = path.total; p.dir = -1; }
                    else if (p.dist < 0) { p.dist = 0; p.dir = 1; }
                    p.phase += p.speed * dt * (p.isChild ? 6.4 : 4.8);
                } else {
                    p.phase += dt * 3.0;
                }

                if (!sampleLocalPolyline(path, p.dist, sample)) { p.dogActive = false; continue; }
                const fx = sample.tx * p.dir;
                const fz = sample.tz * p.dir;
                const latOff = path.isBridge ? Math.max(-0.35, Math.min(0.35, p.lateralOff)) : p.lateralOff;
                let wx = sample.x - fz * latOff;
                let wz = sample.z + fx * latOff;
                let yaw = Math.atan2(-fz, fx);
                if (p.isConversing) {
                    // Stand 0.56 m apart facing each other along the sidewalk tangent
                    wx += sample.tx * (p.convSide * 0.56);
                    wz += sample.tz * (p.convSide * 0.56);
                    yaw = Math.atan2(-sample.tz * (-p.convSide), sample.tx * (-p.convSide));
                }
                const dSq = (wx - playerX) ** 2 + (wz - playerZ) ** 2;
                if (dSq > rSq) {
                    if (!p.isConversing) {
                        const pick = pickWalkPathAndDist(playerX, playerZ, PED_SPAWN_MIN_M, PED_ACTIVE_RADIUS_M * 0.92);
                        if (pick) { p.pathIdx = pick.pathIdx; p.dist = pick.dist; }
                    } else if (p.convSide > 0 && peds[p.convPartner]) {
                        const pick = pickWalkPathAndDist(playerX, playerZ, PED_SPAWN_MIN_M, PED_ACTIVE_RADIUS_M * 0.92);
                        if (pick) {
                            p.pathIdx = pick.pathIdx; p.dist = pick.dist;
                            peds[p.convPartner].pathIdx = pick.pathIdx;
                            peds[p.convPartner].dist = pick.dist;
                            peds[p.convPartner].lateralOff = p.lateralOff;
                        }
                    }
                    p.dogActive = false;
                    continue;
                }

                const sampledGy = sampleRoadSurfaceY(wx, wz, path.isBridge, p.lastGroundY, sample.x, sample.z);
                if (Number.isFinite(sampledGy)) p.lastGroundY = sampledGy;
                if (!Number.isFinite(p.lastGroundY)) { p.dogActive = false; continue; }
                const gy = p.lastGroundY;

                const s = p.scale;
                const stationary = p.isConversing || p.dogHeld || now < p.dogPetUntilMs;
                const swing = stationary ? 0 : Math.sin(p.phase) * 0.36;
                const bob = stationary ? 0 : Math.abs(Math.sin(p.phase)) * 0.032 * s;
                const baseY = gy + bob;

                // Archetype body (man / womanSkirt / womanPonytail / child)
                pos.set(wx, baseY, wz);
                quat.setFromAxisAngle(UP_AXIS, yaw);
                scaleVec.set(s, s, s);
                mat4.compose(pos, quat, scaleVec);
                const am = pedArchetypeMeshes[p.archIdx];
                writeStyleSlot(am, am.drawn, mat4, p.color, p.skinColor, p.hairColor);
                am.drawn += 1;

                // Hip-pivoted legs (skin calves for skirts, trousers for others)
                pos.set(wx, baseY + 0.84 * s, wz);
                limbQuat.setFromAxisAngle(Z_AXIS, swing).premultiply(quat);
                mat4.compose(pos, limbQuat, scaleVec);
                const legSlotA = am.skirtLegs ? pedSkirtLegA : pedLegA;
                const legSlotB = am.skirtLegs ? pedSkirtLegB : pedLegB;
                const legIdx = am.skirtLegs ? skirtLegsDrawn : trouserLegsDrawn;
                writeStyleSlot(legSlotA, legIdx, mat4, p.color, p.skinColor, p.hairColor);

                limbQuat.setFromAxisAngle(Z_AXIS, -swing).premultiply(quat);
                mat4.compose(pos, limbQuat, scaleVec);
                writeStyleSlot(legSlotB, legIdx, mat4, p.color, p.skinColor, p.hairColor);
                if (am.skirtLegs) skirtLegsDrawn += 1;
                else trouserLegsDrawn += 1;

                // Shoulder-pivoted arms (hand holding dog leash or conversing gesture)
                pos.set(wx, baseY + 1.34 * s, wz);
                const armASwing = p.isConversing
                    ? 0.22 + Math.sin(p.phase * 1.4) * 0.18
                    : (p.hasDog && p.dogSide < 0 ? 0.25 : -swing * 0.85);
                const armBSwing = p.isConversing
                    ? 0.14 + Math.cos(p.phase * 1.1) * 0.14
                    : (p.hasDog && p.dogSide > 0 ? 0.25 : swing * 0.85);
                limbQuat.setFromAxisAngle(Z_AXIS, armASwing).premultiply(quat);
                mat4.compose(pos, limbQuat, scaleVec);
                writeStyleSlot(pedArmA, armsDrawn, mat4, p.color, p.skinColor, p.hairColor);

                limbQuat.setFromAxisAngle(Z_AXIS, armBSwing).premultiply(quat);
                mat4.compose(pos, limbQuat, scaleVec);
                writeStyleSlot(pedArmB, armsDrawn, mat4, p.color, p.skinColor, p.hairColor);
                armsDrawn += 1;
                drawnPedTotal += 1;

                // Animated leashed dog companion!
                if (p.hasDog && p.dogBreedIdx >= 0 && dogBreedPools[p.dogBreedIdx] && leashesDrawn < 48) {
                    const pool = dogBreedPools[p.dogBreedIdx];
                    if (pool.drawn < 48) {
                        const rightX = -fz;
                        const rightZ = fx;
                        const dogSideOff = p.dogSide * 0.62;
                        const dogFwdOff = p.dogLeadM;
                        const dx = wx + fx * dogFwdOff + rightX * dogSideOff;
                        const dz = wz + fz * dogFwdOff + rightZ * dogSideOff;
                        const dogGyRaw = sampleRoadSurfaceY(dx, dz, path.isBridge, gy, wx, wz);
                        const dogGy = (Number.isFinite(dogGyRaw) && Math.abs(dogGyRaw - gy) <= 1.2) ? dogGyRaw : gy;
                        const dogBaseY = dogGy;
                        const dogPhase = p.phase * 2.1;
                        const excitedPet = now < p.dogPetUntilMs;
                        const dogBob = excitedPet
                            ? Math.abs(Math.sin(simSec * 14)) * 0.055
                            : (stationary ? 0 : Math.abs(Math.sin(dogPhase)) * 0.024);
                        const dogSwing = stationary ? 0 : Math.sin(dogPhase) * 0.42;

                        pos.set(dx, dogBaseY + dogBob, dz);
                        scaleVec.set(1, 1, 1);
                        mat4.compose(pos, quat, scaleVec);
                        pool.bodyMesh.setMatrixAt(pool.drawn, mat4);
                        pool.bodyMesh.setColorAt(pool.drawn, p.dogCoat);

                        pos.set(dx, dogBaseY + pool.hipY + dogBob, dz);
                        limbQuat.setFromAxisAngle(Z_AXIS, dogSwing).premultiply(quat);
                        mat4.compose(pos, limbQuat, scaleVec);
                        pool.legsAMesh.setMatrixAt(pool.drawn, mat4);
                        pool.legsAMesh.setColorAt(pool.drawn, p.dogCoat);

                        limbQuat.setFromAxisAngle(Z_AXIS, -dogSwing).premultiply(quat);
                        mat4.compose(pos, limbQuat, scaleVec);
                        pool.legsBMesh.setMatrixAt(pool.drawn, mat4);
                        pool.legsBMesh.setColorAt(pool.drawn, p.dogCoat);
                        pool.drawn += 1;

                        // Dynamic stretched leash from walker's hand to dog's collar
                        const handX = wx + fx * 0.14 * s + rightX * (p.dogSide * 0.24 * s);
                        const handY = baseY + 0.92 * s;
                        const handZ = wz + fz * 0.14 * s + rightZ * (p.dogSide * 0.24 * s);
                        const collarX = dx + fx * pool.collarLocal.x;
                        const collarY = dogBaseY + pool.collarLocal.y + dogBob;
                        const collarZ = dz + fz * pool.collarLocal.x;
                        leashDir.set(collarX - handX, collarY - handY, collarZ - handZ);
                        const leashLen = leashDir.length();
                        if (leashLen > 0.1) {
                            leashDir.divideScalar(leashLen);
                            leashQuat.setFromUnitVectors(UP_AXIS, leashDir);
                            pos.set((handX + collarX) * 0.5, (handY + collarY) * 0.5, (handZ + collarZ) * 0.5);
                            scaleVec.set(1, leashLen, 1);
                            mat4.compose(pos, leashQuat, scaleVec);
                            leashMesh.setMatrixAt(leashesDrawn, mat4);
                            leashesDrawn += 1;
                        }

                        p.dogActive = true;
                        p.dogX = dx;
                        p.dogY = dogBaseY + 0.4;
                        p.dogZ = dz;
                        drawnDogTotal += 1;
                    } else {
                        p.dogActive = false;
                    }
                } else {
                    p.dogActive = false;
                }
            }

            // Seat adults naturally on nearby baked park benches!
            drawnBenchSitters = 0;
            if (pedSeatedLegs && cachedBenches.length > 0) {
                const limit = Math.min(cachedBenches.length, benchSitters.length);
                for (let b = 0; b < limit; b += 1) {
                    const bench = cachedBenches[b];
                    const sitter = benchSitters[b];
                    const s = sitter.scale;
                    const cosB = Math.cos(bench.yaw);
                    const sinB = Math.sin(bench.yaw);
                    // Seat sits on bench slats (local +Z along bench length, facing +X)
                    const sx = bench.x + sinB * sitter.seatSide + cosB * 0.04;
                    const sz = bench.z + cosB * sitter.seatSide - sinB * 0.04;
                    const sy = bench.y;
                    quat.setFromAxisAngle(UP_AXIS, bench.yaw);
                    scaleVec.set(s, s, s);
                    // Torso lowered by 0.34 m onto the bench seat height
                    pos.set(sx, sy - 0.34 * s, sz);
                    mat4.compose(pos, quat, scaleVec);
                    const am = pedArchetypeMeshes[sitter.archIdx];
                    if (am.drawn < PED_POOL_CAP) {
                        writeStyleSlot(am, am.drawn, mat4, sitter.color, sitter.skinColor, sitter.hairColor);
                        am.drawn += 1;
                    }
                    // Seated bent legs + sculpted resting arms grounded at bench.y
                    pos.set(sx, sy, sz);
                    mat4.compose(pos, quat, scaleVec);
                    writeStyleSlot(pedSeatedLegs, drawnBenchSitters, mat4, sitter.color, sitter.skinColor, sitter.hairColor);
                    drawnBenchSitters += 1;
                    drawnPedTotal += 1;
                }
            } else if (pedSeatedLegs) {
                pedSeatedLegs.mesh.count = 0;
            }

            // Flush pedestrian & dog GPU buffers
            for (const am of pedArchetypeMeshes) {
                am.mesh.count = am.drawn;
                if (am.drawn > 0) {
                    am.mesh.instanceMatrix.needsUpdate = true;
                    if (am.mesh.instanceColor) am.mesh.instanceColor.needsUpdate = true;
                    am.skinAttr.needsUpdate = true;
                    am.hairAttr.needsUpdate = true;
                }
            }
            const flushStyle = (slot, count) => {
                slot.mesh.count = count;
                if (count > 0) {
                    slot.mesh.instanceMatrix.needsUpdate = true;
                    if (slot.mesh.instanceColor) slot.mesh.instanceColor.needsUpdate = true;
                    slot.skinAttr.needsUpdate = true;
                    slot.hairAttr.needsUpdate = true;
                }
            };
            flushStyle(pedLegA, trouserLegsDrawn);
            flushStyle(pedLegB, trouserLegsDrawn);
            flushStyle(pedSkirtLegA, skirtLegsDrawn);
            flushStyle(pedSkirtLegB, skirtLegsDrawn);
            flushStyle(pedArmA, armsDrawn);
            flushStyle(pedArmB, armsDrawn);
            if (pedSeatedLegs) flushStyle(pedSeatedLegs, drawnBenchSitters);

            for (const dp of dogBreedPools) {
                dp.bodyMesh.count = dp.drawn;
                dp.legsAMesh.count = dp.drawn;
                dp.legsBMesh.count = dp.drawn;
                if (dp.drawn > 0) {
                    dp.bodyMesh.instanceMatrix.needsUpdate = true;
                    if (dp.bodyMesh.instanceColor) dp.bodyMesh.instanceColor.needsUpdate = true;
                    dp.legsAMesh.instanceMatrix.needsUpdate = true;
                    if (dp.legsAMesh.instanceColor) dp.legsAMesh.instanceColor.needsUpdate = true;
                    dp.legsBMesh.instanceMatrix.needsUpdate = true;
                    if (dp.legsBMesh.instanceColor) dp.legsBMesh.instanceColor.needsUpdate = true;
                }
            }
            if (leashMesh) {
                leashMesh.count = leashesDrawn;
                if (leashesDrawn > 0) leashMesh.instanceMatrix.needsUpdate = true;
            }

            // ─── 4. Sparse Recorded Spatial Dog Barks ───────────────────────
            dogBarkTimerS += dt;
            if (dogBarkTimerS >= nextDogBarkAtS) {
                dogBarkTimerS = 0;
                const nearbyDogs = [];
                const maxDSq = DOG_BARK_MAX_DISTANCE_M * DOG_BARK_MAX_DISTANCE_M;
                for (let i = 0; i < peds.length; i += 1) {
                    const p = peds[i];
                    if (!p.dogActive) continue;
                    const dSq = (p.dogX - playerX) ** 2 + (p.dogZ - playerZ) ** 2;
                    if (dSq <= maxDSq) nearbyDogs.push(p);
                }
                if (nearbyDogs.length > 0) {
                    const pick = nearbyDogs[Math.floor(rng() * nearbyDogs.length)];
                    const pitch = pick.dogBreedIdx === 0 ? 1.24 : pick.dogBreedIdx === 2 ? 0.84 : 1.0;
                    const sp = computeSpatialSound({
                        x: pick.dogX,
                        y: Number.isFinite(pick.dogY) ? pick.dogY + 0.45 : null,
                        z: pick.dogZ,
                        refDistM: 4,
                        maxDistM: DOG_BARK_MAX_DISTANCE_M,
                        baseGain: 0.42,
                        basePitch: pitch * (0.94 + rng() * 0.12),
                    });
                    if (sp.audible) {
                        playDogBark({
                            clipIndex: Math.floor(rng() * dogClipCount()),
                            gain: sp.gain,
                            pan: sp.pan,
                            playbackRate: sp.playbackRate,
                        });
                    }
                }
                nextDogBarkAtS = nextDogBarkDelayS({
                    first: false,
                    foundDog: nearbyDogs.length > 0,
                    randomValue: rng(),
                });
            }

            // ─── 4b. Sparse Spatial Pedestrian Conversations ────────────────
            convAudioTimerS += dt;
            if (convAudioTimerS >= nextConvAudioAtS && conversations.length > 0) {
                convAudioTimerS = 0;
                let nearestPair = null;
                let nearestDSq = 28 * 28;
                for (let i = 0; i < convPairCount * 2 && i < peds.length; i += 2) {
                    const p = peds[i];
                    const path = walkPaths[p.pathIdx]; // gone when the player has left it far behind
                    if (!path || !sampleLocalPolyline(path, p.dist, probePt)) continue;
                    const dSq = (probePt.x - playerX) ** 2 + (probePt.z - playerZ) ** 2;
                    if (dSq < nearestDSq) {
                        nearestDSq = dSq;
                        nearestPair = { x: probePt.x, z: probePt.z };
                    }
                }
                if (nearestPair) {
                    const sp = computeSpatialSound({
                        x: nearestPair.x,
                        y: Number.isFinite(sampleGroundY(nearestPair.x, nearestPair.z))
                            ? sampleGroundY(nearestPair.x, nearestPair.z) + 1.5
                            : null,
                        z: nearestPair.z,
                        refDistM: 3.5,
                        maxDistM: 28,
                        baseGain: 0.38,
                    });
                    if (sp.audible) {
                        const script = conversations[convScriptIdx % conversations.length];
                        const rawLine = script.lines[convLineIdx % script.lines.length];
                        const line = pedestrianConversationLine(rawLine, getLang());
                        playPedestrianConversationLine(line, { gain: sp.gain, pan: sp.pan });
                        convLineIdx += 1;
                        if (convLineIdx >= script.lines.length) {
                            convLineIdx = 0;
                            convScriptIdx = (convScriptIdx + 1) % conversations.length;
                            nextConvAudioAtS = 14 + rng() * 16;
                        } else {
                            nextConvAudioAtS = 3.2 + rng() * 2.0;
                        }
                    } else {
                        nextConvAudioAtS = 6 + rng() * 6;
                    }
                } else {
                    nextConvAudioAtS = 6 + rng() * 6;
                }
            }
        }
        updateWaterBoats(dt, playerX, playerZ);
    }

    // Coastal & river boat fleet: automatically discovers open water & quay moorings
    // around the player in any waterfront city (0 hardcoded coordinates, <= 8 lightweight boats).
    const BOAT_MAX_COUNT = 8;
    const BOAT_ID_OFFSET = 20000;
    const BOAT_LIVERIES = ['blue', 'red-brown'];
    const waterBoats = [];
    let nextBoatId = 1;
    let controlledBoatIdx = -1;
    const boatInput = { throttle: false, reverse: false, left: false, right: false };
    let nextBoatScanAtS = 0.8;
    let lastBoatScanX = Infinity;
    let lastBoatScanZ = Infinity;

    const isClearWater = (x, z, radiusM) => {
        if (typeof sampleWaterY !== 'function') return null;
        const y0 = sampleWaterY(x, z);
        if (!Number.isFinite(y0)) return null;
        const dirs = 8;
        for (let d = 0; d < dirs; d += 1) {
            const ang = (d / dirs) * Math.PI * 2;
            const wy = sampleWaterY(x + Math.cos(ang) * radiusM, z + Math.sin(ang) * radiusM);
            if (!Number.isFinite(wy)) return null;
        }
        return y0;
    };

    const spawnWaterBoatsNear = (playerX, playerZ) => {
        if (typeof sampleWaterY !== 'function') return;
        // Recycle any uncontrolled boat that drifted > 480 m away from the player
        for (let i = waterBoats.length - 1; i >= 0; i -= 1) {
            if (i === controlledBoatIdx) continue;
            const b = waterBoats[i];
            if (Math.hypot(b.x - playerX, b.z - playerZ) > 480) {
                group.remove(b.mesh);
                b.mesh.traverse((n) => {
                    if (n.isMesh) {
                        n.geometry?.dispose?.();
                        if (Array.isArray(n.material)) n.material.forEach(m => m?.dispose?.());
                        else n.material?.dispose?.();
                    }
                });
                waterBoats.splice(i, 1);
                if (controlledBoatIdx > i) controlledBoatIdx -= 1;
            }
        }
        if (waterBoats.length >= BOAT_MAX_COUNT) return false;
        const radii = [24, 52, 95, 165, 240, 320];
        let spawnedAny = false;
        for (const r of radii) {
            if (waterBoats.length >= BOAT_MAX_COUNT || spawnedAny) break;
            const steps = 16;
            const offset = rng() * Math.PI * 2;
            for (let s = 0; s < steps && waterBoats.length < BOAT_MAX_COUNT; s += 1) {
                const ang = offset + (s / steps) * Math.PI * 2;
                const cx = playerX + Math.cos(ang) * r;
                const cz = playerZ + Math.sin(ang) * r;
                const clearR = r < 40 ? 5.5 : 9.0;
                const y = isClearWater(cx, cz, clearR);
                if (!Number.isFinite(y)) continue;
                let tooClose = false;
                for (const other of waterBoats) {
                    if (Math.hypot(other.x - cx, other.z - cz) < 28) { tooClose = true; break; }
                }
                if (tooClose) continue;
                const openWater = Number.isFinite(isClearWater(cx, cz, 32.0));
                const livery = BOAT_LIVERIES[waterBoats.length % BOAT_LIVERIES.length];
                const mesh = createBoatMesh({ livery });
                const scale = 0.95 + rng() * 0.35;
                mesh.scale.setScalar(scale);
                mesh.position.set(cx, y, cz);
                const heading = rng() * Math.PI * 2;
                mesh.rotation.y = heading;
                if (mesh.userData.wake) mesh.userData.wake.visible = openWater;
                group.add(mesh);
                waterBoats.push({
                    id: BOAT_ID_OFFSET + (nextBoatId++),
                    mesh,
                    x: cx,
                    y,
                    z: cz,
                    heading,
                    speed: openWater ? (2.8 + rng() * 2.6) : 0,
                    cruising: openWater,
                    turnBias: rng() > 0.5 ? 1 : -1,
                    bobPhase: rng() * Math.PI * 2,
                    heel: 0,
                });
                // Cap boat mesh construction to at most 1 per frame to avoid multi-boat spikes.
                spawnedAny = true;
                break;
            }
        }
        return spawnedAny;
    };

    const updateWaterBoats = (dt, playerX, playerZ) => {
        if (typeof sampleWaterY !== 'function') return;
        const movedFar = Math.hypot(playerX - lastBoatScanX, playerZ - lastBoatScanZ) > 140;
        if (waterBoats.length < BOAT_MAX_COUNT && (simTimeAccumSec >= nextBoatScanAtS || movedFar)) {
            const spawned = spawnWaterBoatsNear(playerX, playerZ);
            lastBoatScanX = playerX;
            lastBoatScanZ = playerZ;
            nextBoatScanAtS = simTimeAccumSec + (spawned ? 0.35 : (waterBoats.length > 0 ? 5.0 : 4.0));
        }
        for (let i = 0; i < waterBoats.length; i += 1) {
            const b = waterBoats[i];
            const isDrivenBoat = i === controlledBoatIdx;
            if (isDrivenBoat) {
                const steerInput = (boatInput.left ? 1 : 0) - (boatInput.right ? 1 : 0);
                if (boatInput.throttle) {
                    b.speed = Math.min(13.5, b.speed + 4.8 * dt);
                } else if (boatInput.reverse) {
                    b.speed = Math.max(-3.5, b.speed - 5.2 * dt);
                } else {
                    const drag = 1.65 * dt;
                    if (Math.abs(b.speed) <= drag) b.speed = 0;
                    else b.speed -= Math.sign(b.speed) * drag;
                }
                const turnRate = (0.48 + Math.min(0.65, Math.abs(b.speed) * 0.08)) * (b.speed < -0.2 ? -1 : 1);
                b.heading += steerInput * turnRate * dt;
                const targetHeel = -steerInput * Math.min(1, Math.abs(b.speed) / 8.0) * 0.14;
                b.heel = (b.heel || 0) + (targetHeel - (b.heel || 0)) * Math.min(1, dt * 5);
                const fwdX = Math.sin(b.heading);
                const fwdZ = Math.cos(b.heading);
                const nx = b.x + fwdX * b.speed * dt;
                const nz = b.z + fwdZ * b.speed * dt;
                const probeDist = b.speed >= 0 ? 4.8 : -4.2;
                const bowWaterY = sampleWaterY(nx + fwdX * probeDist, nz + fwdZ * probeDist);
                const centerWaterY = sampleWaterY(nx, nz);
                if (Number.isFinite(centerWaterY) && Number.isFinite(bowWaterY)) {
                    b.x = nx;
                    b.z = nz;
                    b.y = centerWaterY;
                } else {
                    // Gently bump off quays/shoreline without getting stuck on land
                    b.speed *= -0.18;
                }
                if (b.mesh.userData.wake) b.mesh.userData.wake.visible = Math.abs(b.speed) > 0.7;
            } else if (b.cruising) {
                const fwdX = Math.sin(b.heading);
                const fwdZ = Math.cos(b.heading);
                const aheadY = isClearWater(b.x + fwdX * 26, b.z + fwdZ * 26, 8.0);
                if (!Number.isFinite(aheadY)) {
                    b.heading += b.turnBias * 0.78 * dt;
                } else {
                    b.heading += Math.sin(simTimeAccumSec * 0.14 + b.bobPhase) * 0.06 * dt;
                    const nx = b.x + fwdX * b.speed * dt;
                    const nz = b.z + fwdZ * b.speed * dt;
                    const wy = sampleWaterY(nx, nz);
                    if (Number.isFinite(wy)) {
                        b.x = nx;
                        b.z = nz;
                        b.y = wy;
                    } else {
                        b.heading += b.turnBias * 1.2 * dt;
                    }
                }
                if (b.mesh.userData.wake) b.mesh.userData.wake.visible = true;
            }
            const bob = Math.sin(simTimeAccumSec * 1.65 + b.bobPhase) * 0.05;
            const roll = Math.sin(simTimeAccumSec * 1.25 + b.bobPhase * 1.3) * 0.025 + (b.heel || 0);
            const speedPitch = isDrivenBoat ? (-Math.max(0, b.speed) * 0.0065) : (b.cruising ? -0.02 : 0);
            const pitch = Math.cos(simTimeAccumSec * 1.4 + b.bobPhase) * 0.016 + speedPitch;
            b.mesh.position.set(b.x, b.y + bob, b.z);
            b.mesh.rotation.set(pitch, b.heading, roll, 'YXZ');
        }
    };

    // Whether something stands on another level than whoever asks: under the roof or the bridge they are on.
    function outOfReach(itsY, y, reachM = 2.5) {
        return Number.isFinite(y) && Number.isFinite(itsY) && Math.abs(itsY - y) > reachM;
    }

    function getNearbyBoat(x, z, maxDistM = 11.5, y = null) {
        let best = null;
        let bestD2 = maxDistM * maxDistM;
        for (let i = 0; i < waterBoats.length; i += 1) {
            const b = waterBoats[i];
            if (outOfReach(b.y, y, 6)) continue;
            const d2 = (b.x - x) ** 2 + (b.z - z) ** 2;
            if (d2 < bestD2) {
                bestD2 = d2;
                best = { id: b.id, x: b.x, y: b.y, z: b.z, distanceM: Math.sqrt(d2) };
            }
        }
        return best;
    }

    function claimBoat(boatId) {
        const idx = waterBoats.findIndex(b => b.id === boatId);
        if (idx < 0) return false;
        controlledBoatIdx = idx;
        waterBoats[idx].cruising = false;
        boatInput.throttle = false;
        boatInput.reverse = false;
        boatInput.left = false;
        boatInput.right = false;
        return true;
    }

    function releaseBoat() {
        if (controlledBoatIdx < 0) return null;
        const b = waterBoats[controlledBoatIdx];
        controlledBoatIdx = -1;
        boatInput.throttle = false;
        boatInput.reverse = false;
        boatInput.left = false;
        boatInput.right = false;
        if (!b) return null;
        b.speed = 0;
        b.heel = 0;
        // The nearest dry ground, in widening rings: a quay beside the boat, else the river bank.
        for (let r = 4.5; r < BOAT_SHORE_REACH_M; r += 3.5) {
            const places = Math.max(12, Math.ceil(r * 0.8));
            for (let a = 0; a < places; a += 1) {
                const ang = (a / places) * Math.PI * 2;
                const ex = b.x + Math.cos(ang) * r;
                const ez = b.z + Math.sin(ang) * r;
                if (sampleWaterY && Number.isFinite(sampleWaterY(ex, ez))) continue;
                const gy = sampleGroundY(ex, ez);
                if (Number.isFinite(gy) && gy >= b.y - 0.5) {
                    return { x: ex, y: gy, z: ez, yaw: Math.atan2(Math.sin(b.heading), -Math.cos(b.heading)) };
                }
            }
        }
        return {
            x: b.x + Math.cos(b.heading) * 3.0,
            y: b.y,
            z: b.z - Math.sin(b.heading) * 3.0,
            yaw: Math.atan2(Math.sin(b.heading), -Math.cos(b.heading)),
        };
    }

    function setBoatDriveInput({ throttle, reverse, left, right } = {}) {
        if (throttle !== undefined) boatInput.throttle = !!throttle;
        if (reverse !== undefined) boatInput.reverse = !!reverse;
        if (left !== undefined) boatInput.left = !!left;
        if (right !== undefined) boatInput.right = !!right;
    }

    function getDrivenBoatPose() {
        if (controlledBoatIdx < 0) return null;
        const b = waterBoats[controlledBoatIdx];
        if (!b) return null;
        return {
            id: b.id,
            x: b.x,
            y: b.y,
            z: b.z,
            fwdX: Math.sin(b.heading),
            fwdZ: Math.cos(b.heading),
            heading: b.heading,
            speedMps: b.speed,
        };
    }

    // Exposes nearby moving trams and road vehicles to Station3D's stereo street-audio mixer.
    function getAudioObstaclesNear(x, z, radiusM = 110) {
        const out = [];
        const rSq = radiusM * radiusM;
        for (let i = 0; i < trams.length; i += 1) {
            const t = trams[i];
            if (!t.active) continue;
            const mx = (t.headX + t.tailX) * 0.5;
            const mz = (t.headZ + t.tailZ) * 0.5;
            const dx = mx - x;
            const dz = mz - z;
            if (dx * dx + dz * dz > rSq) continue;
            out.push({
                id: `baked-tram-${t.id}`,
                kind: 'vehicle',
                state: 'rail-moving',
                x: mx,
                y: Number.isFinite(t.lastGroundY) ? t.lastGroundY + 1.5 : 0,
                z: mz,
                heading: t.heading,
                speedMps: t.curSpeed,
                widthM: 2.4,
                lengthM: t.totalLength,
                highway: 'tram',
            });
        }
        for (let i = 0; i < cars.length; i += 1) {
            const c = cars[i];
            if (!c.active) continue;
            const dx = c.x - x;
            const dz = c.z - z;
            if (dx * dx + dz * dz > rSq) continue;
            out.push({
                id: `baked-car-${c.id}`,
                kind: 'vehicle',
                state: 'moving',
                x: c.x,
                y: c.y,
                z: c.z,
                heading: Math.atan2(c.fwdX, -c.fwdZ),
                speedMps: c.curSpeed,
                widthM: c.widthM,
                lengthM: c.lengthM,
                highway: roadEdges[c.edgeIdx]?.hw || 'residential',
            });
        }
        return out;
    }

    function soundSurfaceAt(x, z) {
        let onRoad = false;
        let major = false;
        for (let i = 0; i < validRoadIndices.length; i += 1) {
            const e = roadEdges[validRoadIndices[i]];
            if (!pathNearPoint(e, x, z, 9)) continue;
            const pts = e.pts;
            const n = pts.length / 2;
            for (let k = 0; k < n - 1; k += 1) {
                if (pointToSegmentDistSqXZ(x, z, pts[k * 2], pts[k * 2 + 1], pts[(k + 1) * 2], pts[(k + 1) * 2 + 1]) <= 6.5 * 6.5) {
                    onRoad = true;
                    if (e.hw === 'primary' || e.hw === 'secondary') major = true;
                    break;
                }
            }
            if (major) break;
        }
        if (onRoad) return { surface: 'asphalt', major };
        for (let i = 0; i < validTramIndices.length; i += 1) {
            const e = tramEdges[validTramIndices[i]];
            if (!pathNearPoint(e, x, z, 5)) continue;
            const pts = e.pts;
            const n = pts.length / 2;
            for (let k = 0; k < n - 1; k += 1) {
                if (pointToSegmentDistSqXZ(x, z, pts[k * 2], pts[k * 2 + 1], pts[(k + 1) * 2], pts[(k + 1) * 2 + 1]) <= 3.5 * 3.5) {
                    return { surface: 'stone', trackbed: true, major: false };
                }
            }
        }
        return null;
    }

    function getNearbyDog(x, z, y = null) {
        let best = null;
        let bestDist = 2.8;
        for (let i = 0; i < peds.length; i += 1) {
            const p = peds[i];
            if (!p.dogActive) continue;
            if (Number.isFinite(y) && Math.abs(p.dogY - y) > 2.5) continue;
            const d = Math.hypot(p.dogX - x, p.dogZ - z);
            if (d < bestDist) {
                bestDist = d;
                best = { id: p.id, x: p.dogX, y: p.dogY, z: p.dogZ, distanceM: d };
            }
        }
        return best;
    }

    function holdDogInteraction(id, held) {
        for (let i = 0; i < peds.length; i += 1) {
            if (peds[i].id === id) { peds[i].dogHeld = !!held; return; }
        }
    }

    function petNearbyDog(id) {
        for (let i = 0; i < peds.length; i += 1) {
            if (peds[i].id === id && peds[i].dogActive) {
                peds[i].dogHeld = false;
                peds[i].dogPetUntilMs = performance.now() + 3600;
                playDogPant({ gain: 0.45 });
                return true;
            }
        }
        return false;
    }

    function getNearbyCar(x, z, maxDistM = 5.4, y = null) {
        const gtaTypeMap = {
            sedan: 'sedan', hatchback: 'compact', suv: 'suv', van: 'van',
            taxi: 'sedan', boxtruck: 'truck', citybus: 'bus',
            police: 'police', ambulance: 'ambulance',
        };
        let best = null;
        let bestDist = maxDistM;
        for (let i = 0; i < cars.length; i += 1) {
            const c = cars[i];
            if (!c.active || c.hijacked || outOfReach(c.y, y)) continue;
            const d = Math.hypot(c.x - x, c.z - z) - Math.min(2.0, c.lengthM * 0.25);
            if (d < bestDist) {
                bestDist = d;
                const spec = ROAD_FLEET_SPECS[c.specIdx];
                best = {
                    id: c.id,
                    x: c.x,
                    y: c.y,
                    z: c.z,
                    fwdX: c.fwdX,
                    fwdZ: c.fwdZ,
                    gtaType: gtaTypeMap[spec?.id] || 'sedan',
                    colorHex: c.color.getHex(),
                    distanceM: Math.max(0, d),
                };
            }
        }
        for (let i = 0; i < parkedCurbCars.length; i += 1) {
            const pc = parkedCurbCars[i];
            if (pc.hijacked || !Number.isFinite(pc.lastGroundY) || outOfReach(pc.lastGroundY, y)) continue;
            const d = Math.hypot(pc.x - x, pc.z - z) - 1.0;
            if (d < bestDist) {
                bestDist = d;
                const spec = ROAD_FLEET_SPECS[pc.specIdx];
                best = {
                    id: pc.id,
                    x: pc.x,
                    y: pc.lastGroundY,
                    z: pc.z,
                    fwdX: pc.fwdX,
                    fwdZ: pc.fwdZ,
                    gtaType: gtaTypeMap[spec?.id] || 'sedan',
                    colorHex: pc.color.getHex(),
                    distanceM: Math.max(0, d),
                };
            }
        }
        return best;
    }

    function claimCar(carId) {
        const c = cars.find(item => item.id === carId);
        if (c && !c.hijacked) {
            c.hijacked = true;
            c.active = false;
            return true;
        }
        const pc = parkedCurbCars.find(item => item.id === carId);
        if (pc && !pc.hijacked) {
            pc.hijacked = true;
            return true;
        }
        return false;
    }

    function getNearbyTram(x, z, maxDistM = 6.2, y = null) {
        let best = null;
        let bestDistSq = maxDistM * maxDistM;
        for (let i = 0; i < trams.length; i += 1) {
            const t = trams[i];
            if (!t.active || outOfReach(t.lastGroundY, y)) continue;
            const dSq = pointToSegmentDistSqXZ(x, z, t.tailX, t.tailZ, t.headX, t.headZ);
            if (dSq < bestDistSq) {
                bestDistSq = dSq;
                best = {
                    id: t.id,
                    isTrain: false,
                    x: t.headX,
                    y: Number.isFinite(t.lastGroundY) ? t.lastGroundY + TRAM_RAIL_TOP_LIFT_M : 0,
                    z: t.headZ,
                    distanceM: Math.sqrt(dSq),
                };
            }
        }
        // Also allow boarding nearby 3-car HŽ 7022 heavy-rail trains with E
        const trainMaxSq = Math.max(bestDistSq, (maxDistM + 2.2) ** 2);
        for (let i = 0; i < trains.length; i += 1) {
            const tr = trains[i];
            if (!tr.active || outOfReach(tr.y, y)) continue;
            const dSq = pointToSegmentDistSqXZ(x, z, tr.tailX, tr.tailZ, tr.headX, tr.headZ);
            if (dSq < trainMaxSq && (!best || dSq < bestDistSq)) {
                bestDistSq = dSq;
                best = {
                    id: tr.id,
                    isTrain: true,
                    x: tr.headX,
                    y: tr.y,
                    z: tr.headZ,
                    distanceM: Math.sqrt(dSq),
                };
            }
        }
        return best;
    }

    function claimTram(tramId) {
        if (tramId >= TRAIN_ID_OFFSET) {
            const idx = trains.findIndex(item => item.id === tramId && item.active);
            if (idx < 0) return false;
            controlledTrainIdx = idx;
            controlledTramIdx = -1;
            trains[idx].tripM = 0;
            tramInput.throttle = false;
            tramInput.brake = false;
            tramInput.doorsOpen = false;
            tramInput.cameraMode = 'front';
            return true;
        }
        const idx = trams.findIndex(item => item.id === tramId && item.active);
        if (idx < 0) return false;
        controlledTramIdx = idx;
        controlledTrainIdx = -1;
        trams[idx].tripM = 0;
        tramInput.throttle = false;
        tramInput.brake = false;
        tramInput.doorsOpen = false;
        tramInput.cameraMode = 'front';
        const t = trams[idx];
        t.dwellLeft = 0;
        t.takesNoTurns = true;
        t.reversing = false;
        t.armedSwitch = 0;
        t.plannedEdges = null;
        t.nextEdgeIdx = nextEdgeOfPlayer(t, t.edgeIdx);
        return true;
    }

    function spawnAndClaimTramNear(x, z, headingDeg = null, maxDistM = 480) {
        if (!trams.length || !tramEdges.length) return null;
        const pool = tramSeedPool.length ? tramSeedPool : validTramIndices;
        if (!pool.length) return null;
        const hasHeading = Number.isFinite(headingDeg);
        const prefRad = hasHeading ? (headingDeg * Math.PI) / 180 : 0;
        const prefFx = Math.sin(prefRad);
        const prefFz = -Math.cos(prefRad);
        // A tram that already stands beside the requested point and goes the requested way is boarded.
        const closeActive = getNearbyTram(x, z, 28);
        const close = closeActive && !closeActive.isTrain ? trams.find(t => t.id === closeActive.id) : null;
        if (close && (!hasHeading || close.fwdX * prefFx + close.fwdZ * prefFz > 0) && claimTram(close.id)) {
            return { id: close.id, isTrain: false };
        }
        const probe = { x: 0, z: 0, tx: 1, tz: 0 };

        let best = null;
        let bestScore = Infinity;
        for (let k = 0; k < pool.length; k += 1) {
            const idx = pool[k];
            const e = tramEdges[idx];
            if (!e || !pathNearPoint(e, x, z, maxDistM)) continue;
            const at = nearestOnPath(e, x, z);
            if (at.distanceM > maxDistM) continue;
            // The track that leads the requested way is taken, also where a road lies between the two.
            const score = at.distanceM + (hasHeading ? (1 - (at.tx * prefFx + at.tz * prefFz)) * 10 : 0);
            if (score < bestScore) {
                bestScore = score;
                best = { edgeIdx: idx, dist: at.alongM };
            }
        }
        if (!best) return null;

        const edge = tramEdges[best.edgeIdx];
        const nextEdgeIdx = pickNextTramEdge(best.edgeIdx);
        const clampDist = Math.max(Math.min(10, edge.total * 0.25), Math.min(edge.total, best.dist));
        if (!sampleTramChain(tramEdges, -1, best.edgeIdx, nextEdgeIdx, clampDist, probe)) {
            return null;
        }
        const gy = sampleRoadSurfaceY(probe.x, probe.z, edge.isBridge, NaN);
        if (!Number.isFinite(gy)) return null;

        // Reuse an inactive tram slot (or the farthest uncontrolled slot) without disturbing nearby trams.
        let slotIdx = trams.findIndex((item, idx) => !item.active && idx !== controlledTramIdx);
        if (slotIdx < 0) {
            let farDistSq = -1;
            for (let i = 0; i < trams.length; i += 1) {
                if (i === controlledTramIdx) continue;
                const dSq = (trams[i].headX - x) ** 2 + (trams[i].headZ - z) ** 2;
                if (dSq > farDistSq) {
                    farDistSq = dSq;
                    slotIdx = i;
                }
            }
        }
        if (slotIdx < 0) slotIdx = 0;

        const t = trams[slotIdx];
        t.edgeIdx = best.edgeIdx;
        t.prevEdgeIdx = -1;
        t.nextEdgeIdx = nextEdgeIdx;
        t.dist = clampDist;
        t.lastStoppedDist = clampDist;
        t.curSpeed = 0;
        t.dwellLeft = 0;
        t.lastGroundY = gy;
        t.headX = probe.x;
        t.headZ = probe.z;
        t.tailX = probe.x - probe.tx * t.totalLength;
        t.tailZ = probe.z - probe.tz * t.totalLength;
        t.fwdX = probe.tx;
        t.fwdZ = probe.tz;
        t.heading = Math.atan2(probe.tx, -probe.tz);
        t.trail = null;
        t.cab = { x: probe.x, y: gy + TRAM_RAIL_TOP_LIFT_M, z: probe.z, fwdX: probe.tx, fwdZ: probe.tz, pitch: 0 };
        t.rearCab = { ...t.cab };
        t.chase = null;
        t.active = true;

        if (!claimTram(t.id)) return null;
        return { id: t.id, isTrain: false };
    }

    function releaseTram() {
        if (controlledTrainIdx >= 0) {
            const tr = trains[controlledTrainIdx];
            controlledTrainIdx = -1;
            tramInput.throttle = false;
            tramInput.brake = false;
            tramInput.doorsOpen = false;
            if (!tr) return null;
            const rx = -tr.fwdZ;
            const rz = tr.fwdX;
            const ex = tr.headX - tr.fwdX * 4.0 + rx * 2.8;
            const ez = tr.headZ - tr.fwdZ * 4.0 + rz * 2.8;
            const gy = sampleTrainRailY(ex, ez, (tr.lastGroundY || 0) + 2.5, tr.inTunnel);
            return {
                x: ex,
                y: Number.isFinite(gy) ? gy : (tr.lastGroundY || 0),
                z: ez,
                yaw: Math.atan2(tr.fwdX, -tr.fwdZ),
            };
        }
        if (controlledTramIdx < 0) return null;
        const t = trams[controlledTramIdx];
        controlledTramIdx = -1;
        tramInput.throttle = false;
        tramInput.brake = false;
        tramInput.doorsOpen = false;
        if (!t) return null;
        // Place exiting player 2.4 m to the right boarding side of the front section
        const rx = -t.fwdZ;
        const rz = t.fwdX;
        const ex = t.headX - t.fwdX * 3.0 + rx * 2.4;
        const ez = t.headZ - t.fwdZ * 3.0 + rz * 2.4;
        const gy = sampleGroundY(ex, ez);
        return {
            x: ex,
            y: Number.isFinite(gy) ? gy : (t.lastGroundY || 0),
            z: ez,
            yaw: Math.atan2(t.fwdX, -t.fwdZ),
        };
    }

    // Returns what came of it: the doors, the points set, or `refused`: 'moving' for doors that stay
    // shut while under way, 'doors' for power while they are open.
    function setTramDriveInput({ throttle, brake, armSwitch, toggleDoors, bell, cameraMode } = {}) {
        if (cameraMode === 'front' || cameraMode === 'rear' || cameraMode === 'third') {
            tramInput.cameraMode = cameraMode;
        }
        const driven = trains[controlledTrainIdx] || trams[controlledTramIdx];
        if (!driven) return null;
        // Braking ends at a standstill: to back up, the driver brakes again from there.
        if (brake && !tramInput.brake) driven.reversing = driven.curSpeed < 0.05;
        if (throttle !== undefined) tramInput.throttle = !!throttle;
        if (brake !== undefined) tramInput.brake = !!brake;
        if (bell) playTramBell();
        if (toggleDoors) {
            if (!tramInput.doorsOpen && Math.abs(driven.curSpeed) > DOORS_MAX_MPS) return { doorsOpen: false, refused: 'moving' };
            tramInput.doorsOpen = !tramInput.doorsOpen;
            if (tramInput.doorsOpen) playDoorOpen();
            else playDoorClose();
            return { doorsOpen: tramInput.doorsOpen };
        }
        if (throttle && tramInput.doorsOpen) return { refused: 'doors' };
        if (armSwitch !== -1 && armSwitch !== 1) return null;
        if (controlledTrainIdx >= 0) {
            if (driven.curSpeed >= 0.25) return null;
            driven.dir = -driven.dir;
            return { armedDir: driven.dir > 0 ? 'forward' : 'reverse' };
        }
        // The points stay set until the tram has passed the next ones, however far ahead.
        driven.armedSwitch = armSwitch;
        driven.nextEdgeIdx = nextEdgeOfPlayer(driven, driven.edgeIdx);
        return { armedDir: armSwitch < 0 ? 'left' : 'right' };
    }

    function getDrivenTramPose() {
        if (controlledTrainIdx >= 0) {
            const tr = trains[controlledTrainIdx];
            if (!tr || !tr.active) return null;
            return {
                id: tr.id,
                isTrain: true,
                x: tr.headX,
                y: tr.y,
                headY: Number.isFinite(tr.headY) ? tr.headY : tr.y,
                z: tr.headZ,
                tailX: tr.tailX,
                tailY: Number.isFinite(tr.tailY) ? tr.tailY : tr.y,
                tailZ: tr.tailZ,
                fwdX: tr.fwdX,
                fwdZ: tr.fwdZ,
                pitch: tr.pitch || 0,
                inTunnel: Boolean(tr.inTunnel),
                speedMps: tr.curSpeed,
                speedLimitKmh: tr.inTunnel ? 80 : 100,
                throttle: tramInput.throttle ? 1 : (tramInput.brake ? -1 : 0),
                tripM: tr.tripM || 0,
                totalLength: HZ_7022_CAR_SPACING_M * 2 + HZ_7022_CAR_LENGTH_M,
                doorsOpen: tramInput.doorsOpen,
                hasBranch: false,
            };
        }
        if (controlledTramIdx < 0) return null;
        const t = trams[controlledTramIdx];
        if (!t || !t.active) return null;
        const edge = tramEdges[t.edgeIdx];
        const { cab, rearCab } = t;
        if (!cab) return null;
        return {
            id: t.id,
            isTrain: false,
            x: cab.x,
            y: cab.y,
            headY: cab.y,
            z: cab.z,
            tailX: t.tailX,
            tailY: rearCab.y,
            tailZ: t.tailZ,
            tailFwdX: rearCab.fwdX,
            tailFwdZ: rearCab.fwdZ,
            tailPitch: rearCab.pitch,
            chase: t.chase || null,
            fwdX: cab.fwdX,
            fwdZ: cab.fwdZ,
            pitch: cab.pitch,
            atEndOfTrack: t.nextEdgeIdx < 0 && t.dist >= edge.total,
            inTunnel: false,
            speedMps: t.curSpeed,
            speedLimitKmh: 50,
            throttle: tramInput.throttle ? 1 : (tramInput.brake ? -1 : 0),
            tripM: t.tripM || 0,
            totalLength: t.totalLength,
            doorsOpen: tramInput.doorsOpen,
            hasBranch: (edge?.next?.length || 0) >= 2,
        };
    }

    // Walkable roof support for moving & parked trams, cars, buses, trucks, and trains.
    // Returns highest vehicle roof <= maxY plus its horizontal velocity (vx, vz) so a
    // walker standing on a moving tram or car roof rides smoothly along with it.
    function getVehicleRoofSupportAt(x, z, maxY = Infinity) {
        let best = null;
        const considerObb = (cx, cz, fx, fz, halfLen, halfW, roofY, vx, vz, kind) => {
            if (roofY > maxY || (best && roofY <= best.y)) return;
            const dx = x - cx;
            const dz = z - cz;
            const along = dx * fx + dz * fz;
            if (Math.abs(along) > halfLen) return;
            const lateral = -dx * fz + dz * fx;
            if (Math.abs(lateral) > halfW) return;
            best = { y: roofY, vx, vz, kind };
        };

        // 1. Trams
        for (let i = 0; i < trams.length; i += 1) {
            const t = trams[i];
            if (!t.active) continue;
            const spd = t.curSpeed || 0;
            for (const sec of t.roofSections || []) {
                considerObb(
                    sec.cx, sec.cz, sec.fx, sec.fz,
                    sec.halfLen, sec.halfW, sec.roofY,
                    sec.fx * spd, sec.fz * spd, 'tram',
                );
            }
        }

        // 2. Moving road vehicles (cars, vans, taxis, trucks, buses, emergency vehicles)
        for (let i = 0; i < cars.length; i += 1) {
            const c = cars[i];
            if (!c.active || c.hijacked) continue;
            const spec = ROAD_FLEET_SPECS[c.specIdx];
            const roofH = c.roofH || spec?.roofH || 1.48;
            const spd = c.curSpeed || 0;
            considerObb(
                c.x, c.z, c.fwdX, c.fwdZ,
                c.lengthM * 0.5 + 0.08, c.widthM * 0.5 + 0.08,
                c.y + roofH,
                c.fwdX * spd, c.fwdZ * spd, 'car',
            );
        }

        // 3. Stationary curbside parked cars
        for (let i = 0; i < parkedCurbCars.length; i += 1) {
            const pc = parkedCurbCars[i];
            if (pc.hijacked || !Number.isFinite(pc.lastGroundY)) continue;
            const spec = ROAD_FLEET_SPECS[pc.specIdx];
            const roofH = spec?.roofH || 1.48;
            considerObb(
                pc.x, pc.z, pc.fwdX, pc.fwdZ,
                pc.lengthM * 0.5 + 0.08, pc.widthM * 0.5 + 0.08,
                pc.lastGroundY + roofH,
                0, 0, 'car',
            );
        }

        // 4. Heavy-rail articulated 3-car regional trains (per-car curved roof OBBs)
        for (let i = 0; i < trains.length; i += 1) {
            const tr = trains[i];
            if (!tr.active) continue;
            const spd = tr.curSpeed;
            if (tr.carBoxes?.length) {
                for (let ci = 0; ci < tr.carBoxes.length; ci += 1) {
                    const cb = tr.carBoxes[ci];
                    considerObb(
                        cb.cx, cb.cz, cb.fx, cb.fz,
                        HZ_7022_CAR_LENGTH_M * 0.5 + 0.35, HZ_7022_HALF_WIDTH_M + 0.08,
                        cb.roofY,
                        cb.fx * spd, cb.fz * spd, 'train',
                    );
                }
            } else {
                const fx = Math.sin(tr.heading);
                const fz = -Math.cos(tr.heading);
                considerObb(
                    tr.x, tr.z, fx, fz,
                    35.0, HZ_7022_HALF_WIDTH_M + 0.08,
                    tr.y + 3.85,
                    fx * spd, fz * spd, 'train',
                );
            }
        }

        return best;
    }

    // Physical vehicle obstacle feed + dynamic promotion hooks for Rapier GTA physics
    // so baked-city moving cars, buses, curbside parked cars, trams, and trains are solid.
    function getTrafficObstaclesNear(x, z, radiusM = 120, excludeId = null) {
        const rSq = Math.max(0, Number(radiusM) || 0) ** 2;
        const out = [];
        for (let i = 0; i < cars.length; i += 1) {
            const c = cars[i];
            if (!c.active || c.hijacked) continue;
            const id = `baked:car:${c.id}`;
            if (id === excludeId) continue;
            const cx = c.physicsControlled && Number.isFinite(c.physicsX) ? c.physicsX : c.x;
            const cy = c.physicsControlled && Number.isFinite(c.physicsY) ? c.physicsY : c.y;
            const cz = c.physicsControlled && Number.isFinite(c.physicsZ) ? c.physicsZ : c.z;
            if (!Number.isFinite(cx) || !Number.isFinite(cz) || !Number.isFinite(cy)) continue;
            if ((cx - x) ** 2 + (cz - z) ** 2 > rSq) continue;
            const spec = ROAD_FLEET_SPECS[c.specIdx];
            out.push({
                id,
                kind: 'vehicle',
                state: 'moving',
                x: cx,
                y: cy,
                z: cz,
                heading: c.physicsControlled && Number.isFinite(c.physicsHeading)
                    ? c.physicsHeading
                    : Math.atan2(c.fwdX, c.fwdZ),
                speedMps: Math.max(0, Number(c.physicsControlled ? c.physicsSpeed : c.curSpeed) || 0),
                physicsControlled: Boolean(c.physicsControlled),
                widthM: c.widthM,
                lengthM: c.lengthM,
                heightM: c.roofH || spec?.roofH || 1.5,
            });
        }
        for (let i = 0; i < parkedCurbCars.length; i += 1) {
            const pc = parkedCurbCars[i];
            if (pc.hijacked || !Number.isFinite(pc.lastGroundY)) continue;
            const id = `baked:parked:${pc.id}`;
            if (id === excludeId) continue;
            if ((pc.x - x) ** 2 + (pc.z - z) ** 2 > rSq) continue;
            const spec = ROAD_FLEET_SPECS[pc.specIdx];
            out.push({
                id,
                kind: 'vehicle',
                state: 'parked',
                x: pc.x,
                y: pc.lastGroundY,
                z: pc.z,
                heading: Math.atan2(pc.fwdX, pc.fwdZ),
                speedMps: 0,
                physicsControlled: false,
                widthM: pc.widthM,
                lengthM: pc.lengthM,
                heightM: spec?.roofH || 1.48,
            });
        }
        for (let i = 0; i < trams.length; i += 1) {
            const t = trams[i];
            if (!t.active || i === controlledTramIdx) continue;
            for (let s = 0; s < (t.roofSections?.length || 0); s += 1) {
                const sec = t.roofSections[s];
                if ((sec.cx - x) ** 2 + (sec.cz - z) ** 2 > rSq) continue;
                const id = `baked:tram:${t.id}:${s}`;
                if (id === excludeId) continue;
                out.push({
                    id,
                    kind: 'vehicle',
                    state: 'rail-moving',
                    x: sec.cx,
                    y: Math.max(0, sec.roofY - 3.25),
                    z: sec.cz,
                    heading: Math.atan2(sec.fx, sec.fz),
                    speedMps: Math.max(0, Number(t.curSpeed) || 0),
                    physicsControlled: false,
                    widthM: sec.halfW * 2,
                    lengthM: sec.halfLen * 2,
                    heightM: 3.3,
                });
            }
        }
        for (let i = 0; i < trains.length; i += 1) {
            const tr = trains[i];
            if (!tr.active || i === controlledTrainIdx || !tr.carBoxes?.length) continue;
            for (let ci = 0; ci < tr.carBoxes.length; ci += 1) {
                const cb = tr.carBoxes[ci];
                if ((cb.cx - x) ** 2 + (cb.cz - z) ** 2 > rSq) continue;
                const id = `baked:train:${tr.id}:${ci}`;
                if (id === excludeId) continue;
                out.push({
                    id,
                    kind: 'vehicle',
                    state: 'rail-moving',
                    x: cb.cx,
                    y: cb.roofY - 3.85,
                    z: cb.cz,
                    heading: Math.atan2(cb.fx, cb.fz),
                    speedMps: Math.max(0, Number(tr.curSpeed) || 0),
                    physicsControlled: false,
                    widthM: HZ_7022_HALF_WIDTH_M * 2,
                    lengthM: HZ_7022_CAR_LENGTH_M,
                    heightM: 3.85,
                });
            }
        }
        return out;
    }

    function findBakedCarByPhysicsId(id) {
        const prefix = 'baked:car:';
        const raw = String(id || '');
        if (!raw.startsWith(prefix)) return null;
        const numId = Number(raw.slice(prefix.length));
        if (!Number.isFinite(numId)) return null;
        return cars.find(item => item.id === numId && !item.hijacked) || null;
    }

    function claimTrafficCarForPhysics(id) {
        const c = findBakedCarByPhysicsId(id);
        if (!c || !c.active || c.physicsControlled || !Number.isFinite(c.y)) return null;
        const spec = ROAD_FLEET_SPECS[c.specIdx];
        const heading = Math.atan2(c.fwdX, c.fwdZ);
        c.physicsControlled = true;
        c.routeHold = {};
        c.physicsX = c.x;
        c.physicsY = c.y;
        c.physicsZ = c.z;
        c.physicsHeading = heading;
        c.physicsSpeed = Math.max(0, Number(c.curSpeed) || 0);
        return {
            id: `baked:car:${c.id}`,
            x: c.x,
            y: c.y,
            z: c.z,
            heading,
            speedMps: c.physicsSpeed,
            widthM: c.widthM,
            lengthM: c.lengthM,
            heightM: c.roofH || spec?.roofH || 1.5,
        };
    }

    function getPromotedTrafficTarget(id) {
        const c = findBakedCarByPhysicsId(id);
        if (!c || !c.physicsControlled || !Number.isFinite(c.y)) return null;
        return {
            id: `baked:car:${c.id}`,
            x: c.x,
            y: c.y,
            z: c.z,
            heading: Math.atan2(c.fwdX, c.fwdZ),
            speedMps: Math.max(0, Number(c.curSpeed) || 0),
        };
    }

    function syncPromotedTrafficCar(id, pose = {}) {
        const c = findBakedCarByPhysicsId(id);
        if (!c || !c.physicsControlled) return false;
        const nextX = finiteOrNull(pose.meshX) ?? finiteOrNull(pose.x);
        const nextY = finiteOrNull(pose.meshY) ?? finiteOrNull(pose.y);
        const nextZ = finiteOrNull(pose.meshZ) ?? finiteOrNull(pose.z);
        const nextH = finiteOrNull(pose.heading);
        const nextS = finiteOrNull(pose.speedMps);
        if (nextX !== null) c.physicsX = nextX;
        if (nextY !== null) c.physicsY = nextY;
        if (nextZ !== null) c.physicsZ = nextZ;
        if (nextH !== null) c.physicsHeading = nextH;
        if (nextS !== null) c.physicsSpeed = Math.max(0, nextS);
        return true;
    }

    function releaseTrafficCarFromPhysics(id, pose = {}) {
        const c = findBakedCarByPhysicsId(id);
        if (!c || !c.physicsControlled) return false;
        syncPromotedTrafficCar(id, pose);
        if (Number.isFinite(c.physicsX)) c.x = c.physicsX;
        if (Number.isFinite(c.physicsY)) {
            c.y = c.physicsY;
            c.lastGroundY = c.physicsY;
        }
        if (Number.isFinite(c.physicsZ)) c.z = c.physicsZ;
        if (Number.isFinite(c.physicsHeading)) {
            c.fwdX = Math.sin(c.physicsHeading);
            c.fwdZ = Math.cos(c.physicsHeading);
            c.yaw = Math.atan2(-c.fwdZ, c.fwdX);
        }
        c.physicsControlled = false;
        if (pose.leavesScene) c.needsSpawn = true;
        return true;
    }

    function notifyPlayerHorn(hx, hz) {
        if (!Number.isFinite(hx) || !Number.isFinite(hz)) return 0;
        let nudged = 0;
        for (let i = 0; i < cars.length; i += 1) {
            const c = cars[i];
            if (!c.active || c.hijacked) continue;
            const dSq = (c.x - hx) ** 2 + (c.z - hz) ** 2;
            if (dSq > 26 * 26) continue;
            if (c.npcDriver && c.curSpeed < 0.8 && !c.waitingAtRed) {
                c.npcDriver.stuckForS = Math.max(c.npcDriver.stuckForS || 0, 3.6);
                c.npcDriver.nextTryAtS = 0;
                nudged += 1;
            }
        }
        return nudged;
    }

    return {
        update,
        notifyPlayerHorn,
        getAudioObstaclesNear,
        soundSurfaceAt,
        getNearbyDog,
        holdDogInteraction,
        petNearbyDog,
        getNearbyCar,
        claimCar,
        getNearbyTram,
        claimTram,
        spawnAndClaimTramNear,
        releaseTram,
        setTramDriveInput,
        getDrivenTramPose,
        getNearbyBoat,
        claimBoat,
        releaseBoat,
        setBoatDriveInput,
        getDrivenBoatPose,
        getVehicleRoofSupportAt,
        getTrafficObstaclesNear,
        claimTrafficCarForPhysics,
        getPromotedTrafficTarget,
        syncPromotedTrafficCar,
        releaseTrafficCarFromPhysics,
        getActiveSignals() {
            return cachedSignals;
        },
        // The trams as they stand, with the ground they are about to take.
        getTramTraffic() {
            return trams.filter(t => t.active && t.placed).map(t => ({
                id: `city:${t.id}`,
                headX: t.headX,
                headZ: t.headZ,
                fwdX: t.fwdX,
                fwdZ: t.fwdZ,
                curSpeed: t.curSpeed,
                roofSections: tramGround(t).map(body => ({
                    cx: body.x, cz: body.z, fx: body.fwdX, fz: body.fwdZ, halfLen: body.lengthM * 0.5,
                })),
            }));
        },
        joinArea(area) {
            joiningAreas.push(area);
        },
        stats() {
            return {
                trams: drawnTramTotal,
                tramModels: articTramPools.length,
                tramGaugeM: resolvedTramGaugeM,
                trains: (trainCarMeshes[0]?.count || 0) + (trainCarSilhouettes[0]?.count || 0),
                passedThrough: articTramPools.reduce((n, pool) => n + pool.silhouettesDrawn, trainCarSilhouettes[0]?.count || 0),
                cars: drawnCarTotal,
                carsDetailed: roadFleetSlots.reduce((s, slot) => s + slot.drawn, 0),
                parkedCars: parkedCurbCars.filter(p => !p.hijacked).length,
                cyclists: drawnCyclistTotal,
                pedestrians: drawnPedTotal,
                benchSitters: drawnBenchSitters,
                dogs: drawnDogTotal,
                boats: waterBoats.length,
                signals: signalLensMesh.count,
            };
        },
        isLoading() {
            return !disposed && (pendingFleetFetches > 0 || pendingFleetBuilds.length > 0 || trainMeshesPending);
        },
        dispose() {
            disposed = true;
            trainMeshesPending = false;
            pendingFleetBuilds.length = 0;
            updateSirens([]);
            group.parent?.remove(group);
            geos.dispose();
            pedDogAssets?.dispose();
            for (const g of disposableClonedGeos) g.dispose();
            for (const model of decodedTrams) {
                for (const s of model.sections) s.geometry.dispose();
            }
            for (const slot of roadFleetSlots) slot.geos?.dispose();
            for (const b of waterBoats) {
                group.remove(b.mesh);
                b.mesh.traverse((n) => {
                    if (n.isMesh) {
                        n.geometry?.dispose?.();
                        if (Array.isArray(n.material)) n.material.forEach(m => m?.dispose?.());
                        else n.material?.dispose?.();
                    }
                });
            }
            waterBoats.length = 0;
            signalLensGeo.dispose();
            signalLensMat.dispose();
            lightbarGeo.dispose();
            lightbarMat.dispose();
            npcBlinkerGeo.dispose();
            npcBlinkerMat.dispose();
            npcBrakeGeo.dispose();
            npcBrakeMat.dispose();
            opaqueMat.dispose();
            pedStyleMat.dispose();
            dogCoatMat.dispose();
            leashMat.dispose();
            tramArticMat.dispose();
            fleetBodyMat.dispose();
            fleetDetailsMat.dispose();
            lightsMat.dispose();
        },
    };
}
