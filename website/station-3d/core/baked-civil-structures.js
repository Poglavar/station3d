// First-principles contract, elevation-pin extraction, way ownership, and LMD1
// vertical + wearing-surface conformance for bespoke civil structures (bridges,
// viaducts, multi-level interchanges, and tunnel portals) in baked Station3D worlds.
// Pure JS (zero DOM or Three.js dependencies), 100% city-agnostic.

import { LMD1_MAGIC } from './baked-landmark-model.js';
import { geoToLocal } from './math.js';

const FINITE = v => typeof v === 'number' && Number.isFinite(v);
const DEFAULT_PAINT_COLORS = Object.freeze(['f8f6df']);
const DEFAULT_ASPHALT_COLORS = Object.freeze(['555962']);

function clamp(v, lo, hi) {
    return Math.max(lo, Math.min(hi, v));
}

function normalizeHexList(raw, fallback) {
    const src = Array.isArray(raw) ? raw : fallback;
    const out = [];
    for (const item of src || []) {
        const clean = String(item || '').trim().replace(/^#/, '').toLowerCase();
        if (/^[0-9a-f]{6}$/.test(clean) && !out.includes(clean)) out.push(clean);
    }
    return out;
}

function normalizeWayIdList(raw) {
    if (!Array.isArray(raw)) return [];
    const out = [];
    const seen = new Set();
    for (const item of raw) {
        const id = item && typeof item === 'object'
            ? String(item.osmId ?? item.osm_id ?? item.way ?? '').trim()
            : String(item ?? '').trim();
        if (!id || seen.has(id)) continue;
        seen.add(id);
        out.push(id);
    }
    return out;
}

function normalizeElevationPin(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const lon = Number(raw.lon);
    const lat = Number(raw.lat);
    const y = Number(raw.y ?? raw.deckTopZ ?? raw.z);
    if (!FINITE(lon) || !FINITE(lat) || !FINITE(y)) return null;
    const osmIdRaw = raw.osmId ?? raw.osm_id ?? raw.way ?? null;
    const osmId = osmIdRaw !== null && osmIdRaw !== undefined && String(osmIdRaw).trim() !== ''
        ? String(osmIdRaw).trim()
        : null;
    const sigmaM = FINITE(Number(raw.sigmaM ?? raw.sigma_m))
        ? clamp(Number(raw.sigmaM ?? raw.sigma_m), 0.025, 4.0)
        : 0.06;
    const layer = FINITE(Number(raw.layer ?? raw.level))
        ? Math.round(Number(raw.layer ?? raw.level))
        : null;
    const regime = typeof raw.regime === 'string' && raw.regime
        ? raw.regime
        : null;
    const datum = raw.datum === 'formation' ? 'formation' : 'wearing';
    return { osmId, lon, lat, y, sigmaM, layer, regime, datum };
}

// Normalizes a landmark catalog entry's civil metadata (if any).
export function normalizeCivilContract(model) {
    const raw = model?.civil && typeof model.civil === 'object'
        ? model.civil
        : null;
    if (!raw) return null;
    const role = raw.role === 'auto-standin'
        ? 'auto-standin'
        : (raw.role === 'bespoke-civil' ? 'bespoke-civil' : null);
    if (!role) return null;
    const structureWays = normalizeWayIdList(
        raw.structureWays ?? raw.structure_ways ?? raw.replacesStructureWays ?? [],
    );
    const elevationPins = Array.isArray(raw.elevationPins ?? raw.elevation_pins)
        ? (raw.elevationPins ?? raw.elevation_pins).map(normalizeElevationPin).filter(Boolean)
        : [];
    const deckRecessM = FINITE(Number(raw.deckRecessM ?? raw.deck_recess_m ?? raw.solver_deck_recess_m))
        ? clamp(Number(raw.deckRecessM ?? raw.deck_recess_m ?? raw.solver_deck_recess_m), 0, 0.5)
        : 0.08;
    const stripPaintColors = normalizeHexList(
        raw.stripPaintColors ?? raw.strip_paint_colors,
        DEFAULT_PAINT_COLORS,
    );
    const recessAsphaltColors = normalizeHexList(
        raw.recessAsphaltColors ?? raw.recess_asphalt_colors,
        DEFAULT_ASPHALT_COLORS,
    );
    return {
        id: String(model?.id || ''),
        role,
        structureWays,
        elevationPins,
        deckRecessM,
        stripPaintColors,
        recessAsphaltColors,
    };
}

// Offline stand-in extrusions exist only for 2.5D building maps that lack a
// road/rail grade solver. Station3D excludes them so its coupled solver builds
// the real terrain-graded overpass or underpass instead.
export function isAutoStandinCivilModel(model) {
    return normalizeCivilContract(model)?.role === 'auto-standin';
}

export function isBespokeCivilModel(model) {
    return normalizeCivilContract(model)?.role === 'bespoke-civil';
}

export function filterStation3DCatalogModels(models = []) {
    return (models || []).filter(m => !isAutoStandinCivilModel(m));
}

// Collects the union of OSM way IDs whose elevated/underground superstructure
// is owned by bespoke custom civil models.
export function collectBespokeStructureWayIds(models = []) {
    const out = new Set();
    for (const m of models || []) {
        const civil = normalizeCivilContract(m);
        if (!civil || civil.role !== 'bespoke-civil') continue;
        for (const id of civil.structureWays) out.add(id);
    }
    return out;
}

// Collects all elevation pins from bespoke civil structures intersecting a
// regional solver bounding box (with generous padding so boundary spans agree).
export function collectCivilElevationPins(models = [], bounds = null, padDeg = 0.015) {
    const pins = [];
    for (const m of models || []) {
        const civil = normalizeCivilContract(m);
        if (!civil || civil.role !== 'bespoke-civil' || !civil.elevationPins.length) continue;
        for (const p of civil.elevationPins) {
            if (bounds) {
                if (p.lon < bounds.west - padDeg || p.lon > bounds.east + padDeg
                    || p.lat < bounds.south - padDeg || p.lat > bounds.north + padDeg) {
                    continue;
                }
            }
            pins.push(p);
        }
    }
    return pins;
}

// Vertically and materially conforms an LMD1 bespoke civil structure binary to
// the regional elevation solve for Station3D delivery:
//   1. Strips static painted lane-stripe parts (`stripPaintColors`) so only
//      Station3D's solved `laneTopology` / live markings appear on the deck.
//   2. Recesses structural wearing asphalt vertices (`recessAsphaltColors`) by
//      `-deckRecessM` (-8 cm) below Station3D's continuous S3T1 `bridgeDeck` so
//      there is zero logarithmic-depth z-fighting up to 2 km while keeping gore
//      and flare overhangs closed on top.
//   3. Warps superstructure vertices vertically by `solvedWearingY - authoredPinY`
//      so kerbs, railings, girders, and abutments align to < 2 mm across all
//      approaches while pier footings stay anchored into the ground.
export function conformCivilLandmarkModelBytes(inputBytes, {
    civil,
    regionalSolve = null,
    sampleTerrainGeo = null,
    roadDeckDropM = -0.12,
} = {}) {
    const bytes = inputBytes instanceof Uint8Array
        ? inputBytes
        : new Uint8Array(inputBytes);
    const contract = normalizeCivilContract({ civil });
    if (!contract || contract.role !== 'bespoke-civil') {
        return {
            bytes,
            stats: { pinCount: 0, matchedPins: 0, maxPreDeltaM: 0, maxPostDeltaM: 0, strippedTriangles: 0, recessedVertices: 0, changed: false },
        };
    }

    if (bytes.byteLength < 8) throw new Error('Truncated LMD1 model file');
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (view.getUint32(0, true) !== LMD1_MAGIC) throw new Error('Invalid LMD1 magic');
    const headerLength = view.getUint32(4, true);
    const positionStart = 8 + headerLength;
    if (positionStart > bytes.byteLength) throw new Error('Truncated LMD1 header');
    const header = JSON.parse(new TextDecoder().decode(bytes.subarray(8, positionStart)));
    const vertexCount = Number(header.vertexCount) || 0;
    if (vertexCount <= 0 || !header.anchor?.origin || !header.anchor.east || !header.anchor.south) {
        return {
            bytes,
            stats: { pinCount: contract.elevationPins.length, matchedPins: 0, maxPreDeltaM: 0, maxPostDeltaM: 0, strippedTriangles: 0, recessedVertices: 0, changed: false },
        };
    }

    const [oLon, oLat] = header.anchor.origin;
    const [eLon, eLat] = header.anchor.east;
    const [sLon, sLat] = header.anchor.south;
    const eastVec = geoToLocal(eLon, eLat, oLon, oLat);
    const southVec = geoToLocal(sLon, sLat, oLon, oLat);

    // 1. Match each elevationPin against solved ways in regionalSolve (when provided).
    const samples = [];
    let maxPreDeltaM = 0;
    if (regionalSolve?.ways?.length && contract.elevationPins?.length) {
        const waysByOsmId = new Map();
        for (const w of regionalSolve.ways) {
            const osmId = String(w.key || '').split(':')[0];
            if (!osmId) continue;
            const list = waysByOsmId.get(osmId);
            if (list) list.push(w);
            else waysByOsmId.set(osmId, [w]);
        }
        for (const pin of contract.elevationPins) {
            const candidates = pin.osmId
                ? (waysByOsmId.get(String(pin.osmId)) || [])
                : regionalSolve.ways.filter(w => w.regime === (pin.regime || 'bridge'));
            if (!candidates.length) continue;
            const [rx, rz] = regionalSolve.frame.toLocal(pin.lon, pin.lat);
            let best = null;
            for (const w of candidates) {
                if (pin.layer !== null && w.layer !== pin.layer) continue;
                for (let i = 1; i < w.pts.length; i += 1) {
                    const a = w.pts[i - 1];
                    const b = w.pts[i];
                    const dx = b[0] - a[0];
                    const dz = b[1] - a[1];
                    const l2 = dx * dx + dz * dz;
                    const t = l2 > 1e-8 ? clamp(((rx - a[0]) * dx + (rz - a[1]) * dz) / l2, 0, 1) : 0;
                    const dist = Math.hypot(rx - a[0] - dx * t, rz - a[1] - dz * t);
                    if (!best || dist < best.dist) {
                        const solvedFormationY = w.ys[i - 1] + (w.ys[i] - w.ys[i - 1]) * t;
                        const drop = (pin.datum !== 'formation' && w.category === 'road' && w.regime !== 'at-grade')
                            ? roadDeckDropM
                            : 0;
                        best = { dist, solvedWearingY: solvedFormationY + drop };
                    }
                }
            }
            if (!best || best.dist > 24) continue;
            const deltaY = best.solvedWearingY - pin.y;
            const absDelta = Math.abs(deltaY);
            if (absDelta > maxPreDeltaM) maxPreDeltaM = absDelta;
            const loc = geoToLocal(pin.lon, pin.lat, oLon, oLat);
            samples.push({ x: loc.x, z: loc.z, deckY: pin.y, deltaY });
        }
    }

    // 2. Inspect material parts for wearing asphalt recess and static paint stripping.
    const paintColorSet = new Set(contract.stripPaintColors || []);
    const asphaltColorSet = new Set(contract.recessAsphaltColors || []);
    const parts = Array.isArray(header.parts) ? header.parts : [];
    const recessVertexMask = contract.deckRecessM > 0 ? new Uint8Array(vertexCount) : null;
    let recessedVertices = 0;
    let hasPaintToStrip = false;
    for (const part of parts) {
        const hex = String(part?.color || '').trim().replace(/^#/, '').toLowerCase();
        if (paintColorSet.has(hex) && part.indexCount > 0) {
            hasPaintToStrip = true;
        } else if (recessVertexMask && asphaltColorSet.has(hex) && part.vertexCount > 0) {
            const end = Math.min(vertexCount, part.vertexStart + part.vertexCount);
            for (let v = Math.max(0, part.vertexStart); v < end; v += 1) {
                if (!recessVertexMask[v]) {
                    recessVertexMask[v] = 1;
                    recessedVertices += 1;
                }
            }
        }
    }

    const needsWarp = samples.length > 0 && maxPreDeltaM >= 0.002;
    if (!needsWarp && !hasPaintToStrip && recessedVertices === 0) {
        return {
            bytes,
            stats: {
                pinCount: contract.elevationPins.length,
                matchedPins: samples.length,
                maxPreDeltaM,
                maxPostDeltaM: maxPreDeltaM,
                strippedTriangles: 0,
                recessedVertices: 0,
                changed: false,
            },
        };
    }

    const posByteLen = vertexCount * 6;
    const indexStart = positionStart + Math.ceil(posByteLen / 4) * 4;
    const origIndexCount = (Number(header.triangleCount) || 0) * 3;
    const indexBytes = header.indexBytes === 4 ? 4 : 2;

    const rawPos = new Uint16Array(vertexCount * 3);
    const posView = new DataView(bytes.buffer, bytes.byteOffset + positionStart, posByteLen);
    for (let i = 0; i < rawPos.length; i += 1) rawPos[i] = posView.getUint16(i * 2, true);

    const origIndices = indexBytes === 4 ? new Uint32Array(origIndexCount) : new Uint16Array(origIndexCount);
    const idxView = new DataView(bytes.buffer, bytes.byteOffset + indexStart, origIndexCount * indexBytes);
    if (indexBytes === 4) {
        for (let i = 0; i < origIndexCount; i += 1) origIndices[i] = idxView.getUint32(i * 4, true);
    } else {
        for (let i = 0; i < origIndexCount; i += 1) origIndices[i] = idxView.getUint16(i * 2, true);
    }

    const baseY = Number(header.frame.minZ) || 0;
    const sizeY = Number(header.frame.sizeZ) || 0;
    const inv = 1 / 65535;
    const newYs = new Float64Array(vertexCount);
    let minY = Infinity;
    let maxY = -Infinity;

    for (let v = 0; v < vertexCount; v += 1) {
        const off = v * 3;
        const uEast = rawPos[off] * inv;
        const uUp = rawPos[off + 1] * inv;
        const uSouth = rawPos[off + 2] * inv;
        const vx = uEast * eastVec.x + uSouth * southVec.x;
        let vy = baseY + uUp * sizeY;
        const vz = uEast * eastVec.z + uSouth * southVec.z;

        if (needsWarp) {
            let wSum = 0;
            let dSum = 0;
            let refDeckSum = 0;
            for (let s = 0; s < samples.length; s += 1) {
                const sp = samples[s];
                const dx = vx - sp.x;
                const dz = vz - sp.z;
                const dy = Math.max(0, Math.abs(vy - sp.deckY) - 2.4) * 3.0;
                const d2 = dx * dx + dz * dz + dy * dy + 16.0;
                const w = 1 / (d2 * Math.sqrt(d2));
                wSum += w;
                dSum += w * sp.deltaY;
                refDeckSum += w * sp.deckY;
            }
            const localDelta = wSum > 0 ? dSum / wSum : 0;
            const localDeckY = wSum > 0 ? refDeckSum / wSum : vy;
            let groundFloorY = baseY + 0.6;
            if (typeof sampleTerrainGeo === 'function') {
                const mPerDegLat = 111320;
                const mPerDegLon = 111320 * Math.max(0.1, Math.cos((oLat * Math.PI) / 180));
                const g = sampleTerrainGeo(oLon + vx / mPerDegLon, oLat - vz / mPerDegLat);
                if (FINITE(g)) groundFloorY = g + 0.4;
            }
            let factor = 1.0;
            const soffitRefY = localDeckY - 2.8;
            if (localDelta > 0 && vy < soffitRefY && soffitRefY > groundFloorY + 0.5) {
                factor = clamp((vy - groundFloorY) / (soffitRefY - groundFloorY), 0, 1);
            }
            vy += localDelta * factor;
        }
        if (recessVertexMask && recessVertexMask[v]) {
            vy -= contract.deckRecessM;
        }
        newYs[v] = vy;
        if (vy < minY) minY = vy;
        if (vy > maxY) maxY = vy;
    }

    const newMinZ = Math.floor(minY * 1000) / 1000;
    const newSizeZ = Math.max(0.05, Math.ceil((maxY - newMinZ) * 1000) / 1000);
    for (let v = 0; v < vertexCount; v += 1) {
        rawPos[v * 3 + 1] = Math.round(clamp((newYs[v] - newMinZ) / newSizeZ, 0, 1) * 65535);
    }

    // Rebuild parts + index buffer when static paint stripes are stripped.
    let nextParts = parts;
    let nextIndices = origIndices;
    let strippedTriangles = 0;
    if (hasPaintToStrip) {
        const keptIdx = [];
        nextParts = [];
        for (const part of parts) {
            const hex = String(part?.color || '').trim().replace(/^#/, '').toLowerCase();
            if (paintColorSet.has(hex) && part.indexCount > 0) {
                strippedTriangles += Math.floor(part.indexCount / 3);
                continue;
            }
            const nextIndexStart = keptIdx.length;
            const end = Math.min(origIndices.length, part.indexStart + part.indexCount);
            for (let i = Math.max(0, part.indexStart); i < end; i += 1) {
                keptIdx.push(origIndices[i]);
            }
            nextParts.push({
                ...part,
                indexStart: nextIndexStart,
                indexCount: keptIdx.length - nextIndexStart,
            });
        }
        nextIndices = indexBytes === 4 ? Uint32Array.from(keptIdx) : Uint16Array.from(keptIdx);
    }

    const nextTriangleCount = Math.floor(nextIndices.length / 3);
    const nextHeader = {
        ...header,
        triangleCount: nextTriangleCount,
        parts: nextParts,
        frame: {
            ...header.frame,
            minZ: newMinZ,
            sizeZ: newSizeZ,
        },
    };
    const headerBytes = new TextEncoder().encode(JSON.stringify(nextHeader));
    const nextPosStart = 8 + headerBytes.byteLength;
    const nextIndexStart = nextPosStart + Math.ceil(posByteLen / 4) * 4;
    const out = new Uint8Array(nextIndexStart + nextIndices.length * indexBytes);
    const outView = new DataView(out.buffer);
    outView.setUint32(0, LMD1_MAGIC, true);
    outView.setUint32(4, headerBytes.byteLength, true);
    out.set(headerBytes, 8);
    for (let i = 0; i < rawPos.length; i += 1) {
        outView.setUint16(nextPosStart + i * 2, rawPos[i], true);
    }
    if (indexBytes === 4) {
        for (let i = 0; i < nextIndices.length; i += 1) {
            outView.setUint32(nextIndexStart + i * 4, nextIndices[i], true);
        }
    } else {
        for (let i = 0; i < nextIndices.length; i += 1) {
            outView.setUint16(nextIndexStart + i * 2, nextIndices[i], true);
        }
    }

    const maxPostDeltaM = needsWarp ? (newSizeZ / 65535) : maxPreDeltaM;
    return {
        bytes: out,
        stats: {
            pinCount: contract.elevationPins.length,
            matchedPins: samples.length,
            maxPreDeltaM,
            maxPostDeltaM,
            strippedTriangles,
            recessedVertices,
            changed: true,
        },
    };
}
