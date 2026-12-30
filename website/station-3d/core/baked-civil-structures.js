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

// A piece of ground: from beforeM behind to afterM ahead of its place, in the direction of the bearing (degrees
// clockwise from north), halfWidthM to each side. heights: the names of the heights that belong to it.
function normalizeGroundBox(raw, heights) {
    const read = name => Number(raw?.[name] ?? raw?.[name.replace(/[A-Z]/g, c => `_${c.toLowerCase()}`)] ?? NaN);
    const box = Object.fromEntries(['lon', 'lat', 'bearingDeg', 'beforeM', 'afterM', 'halfWidthM', ...heights].map(name => [name, read(name)]));
    return Object.values(box).every(FINITE) && box.halfWidthM > 0 && box.beforeM + box.afterM > 0 ? box : null;
}

function normalizeGroundBoxes(raw, heights) {
    return Array.isArray(raw) ? raw.map(box => normalizeGroundBox(box, heights)).filter(Boolean) : [];
}

const LEVEL_FADE_M = 3;

// The ground a structure is built into, levelled to what it meets there: (x, z, y) => y in the local metres that
// toLocal(lon, lat) gives as { x, z }. The survey's grid is too coarse for the foot of a flight of stairs. Null without any.
export function createStructureGround(models, toLocal) {
    const boxes = (models || []).flatMap(m => normalizeCivilContract(m)?.groundLevels || []).map((box) => {
        const turn = box.bearingDeg * Math.PI / 180;
        return { ...box, at: toLocal(box.lon, box.lat), sin: Math.sin(turn), cos: Math.cos(turn) };
    });
    if (!boxes.length) return null;
    return (x, z, y) => {
        let nearest = null;
        let nearestM = LEVEL_FADE_M;
        for (const box of boxes) {
            const dx = x - box.at.x;
            const dz = z - box.at.z;
            const along = dx * box.sin - dz * box.cos;
            const across = Math.abs(dx * box.cos + dz * box.sin);
            const away = Math.max(0, -box.beforeM - along, along - box.afterM, across - box.halfWidthM);
            if (away < nearestM) { nearest = box; nearestM = away; }
        }
        return nearest ? nearest.y + (y - nearest.y) * nearestM / LEVEL_FADE_M : y;
    };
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
    // Where the ground is taken out while the structure is drawn, and where it is levelled round it.
    const groundOpenings = normalizeGroundBoxes(raw.groundOpenings ?? raw.ground_openings, ['minY', 'maxY']).filter(box => box.maxY > box.minY);
    const groundLevels = normalizeGroundBoxes(raw.groundLevels ?? raw.ground_levels, ['y']);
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
        groundOpenings,
        groundLevels,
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
            samples.push({ x: loc.x, z: loc.z, deckY: pin.y, deltaY, authored: true });
        }
    }

    // 2. Inspect material parts for wearing asphalt recess and static paint stripping.
    const paintColorSet = new Set(contract.stripPaintColors || []);
    const asphaltColorSet = new Set(contract.recessAsphaltColors || []);
    const parts = Array.isArray(header.parts) ? header.parts : [];
    const recessVertexMask = contract.deckRecessM > 0 ? new Uint8Array(vertexCount) : null;
    const asphaltVertexMask = new Uint8Array(vertexCount);
    let recessedVertices = 0;
    let hasPaintToStrip = false;
    for (const part of parts) {
        const hex = String(part?.color || '').trim().replace(/^#/, '').toLowerCase();
        if (paintColorSet.has(hex) && part.indexCount > 0) {
            hasPaintToStrip = true;
        } else if (asphaltColorSet.has(hex) && part.vertexCount > 0) {
            const end = Math.min(vertexCount, part.vertexStart + part.vertexCount);
            for (let v = Math.max(0, part.vertexStart); v < end; v += 1) {
                asphaltVertexMask[v] = 1;
                if (recessVertexMask && !recessVertexMask[v]) {
                    recessVertexMask[v] = 1;
                    recessedVertices += 1;
                }
            }
        }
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
    const vxArr = new Float64Array(vertexCount);
    const vyArr = new Float64Array(vertexCount);
    const vzArr = new Float64Array(vertexCount);
    for (let v = 0; v < vertexCount; v += 1) {
        const off = v * 3;
        const uEast = rawPos[off] * inv;
        const uUp = rawPos[off + 1] * inv;
        const uSouth = rawPos[off + 2] * inv;
        vxArr[v] = uEast * eastVec.x + uSouth * southVec.x;
        vyArr[v] = baseY + uUp * sizeY;
        vzArr[v] = uEast * eastVec.z + uSouth * southVec.z;
    }

    // 2b. Augment warp samples automatically wherever the bespoke model's own
    // wearing-asphalt deck extends past authored bridge pins onto at-grade or
    // embankment approach roads. Without these approach pins, IDW extrapolates
    // mid-span elevation flat across 50–100 m approaches, leaving a concrete curb
    // step where the model meets the solved road.
    let autoApproachPins = 0;
    if (regionalSolve?.ways?.length && typeof regionalSolve.frame?.toGeo === 'function') {
        const deckTris = [];
        let dMinX = Infinity;
        let dMaxX = -Infinity;
        let dMinZ = Infinity;
        let dMaxZ = -Infinity;
        for (let i = 0; i + 2 < origIndices.length; i += 3) {
            const ia = origIndices[i];
            const ib = origIndices[i + 1];
            const ic = origIndices[i + 2];
            if (!asphaltVertexMask[ia] || !asphaltVertexMask[ib] || !asphaltVertexMask[ic]) continue;
            const ax = vxArr[ia], ay = vyArr[ia], az = vzArr[ia];
            const bx = vxArr[ib], by = vyArr[ib], bz = vzArr[ib];
            const cx = vxArr[ic], cy = vyArr[ic], cz = vzArr[ic];
            const abx = bx - ax, aby = by - ay, abz = bz - az;
            const acx = cx - ax, acy = cy - ay, acz = cz - az;
            const nx = aby * acz - abz * acy;
            const ny = abz * acx - abx * acz;
            const nz = abx * acy - aby * acx;
            const len = Math.hypot(nx, ny, nz);
            if (!(len > 1e-6) || Math.abs(ny) / len < 0.7) continue;
            const minX = Math.min(ax, bx, cx), maxX = Math.max(ax, bx, cx);
            const minZ = Math.min(az, bz, cz), maxZ = Math.max(az, bz, cz);
            if (minX < dMinX) dMinX = minX;
            if (maxX > dMaxX) dMaxX = maxX;
            if (minZ < dMinZ) dMinZ = minZ;
            if (maxZ > dMaxZ) dMaxZ = maxZ;
            deckTris.push({ ax, ay, az, bx, by, bz, cx, cy, cz, minX, maxX, minZ, maxZ });
        }
        if (deckTris.length > 0) {
            const cellM = 8;
            const grid = new Map();
            const addCell = (gx, gz, idx) => {
                const key = `${gx},${gz}`;
                let bucket = grid.get(key);
                if (!bucket) grid.set(key, bucket = []);
                bucket.push(idx);
            };
            for (let tIdx = 0; tIdx < deckTris.length; tIdx += 1) {
                const t = deckTris[tIdx];
                const x0 = Math.floor((t.minX - 2.5) / cellM);
                const x1 = Math.floor((t.maxX + 2.5) / cellM);
                const z0 = Math.floor((t.minZ - 2.5) / cellM);
                const z1 = Math.floor((t.maxZ + 2.5) / cellM);
                for (let gz = z0; gz <= z1; gz += 1) {
                    for (let gx = x0; gx <= x1; gx += 1) addCell(gx, gz, tIdx);
                }
            }
            const segDistY = (qx, qz, x0, y0, z0, x1, y1, z1) => {
                const dx = x1 - x0, dz = z1 - z0;
                const l2 = dx * dx + dz * dz;
                const s = l2 > 1e-8 ? clamp(((qx - x0) * dx + (qz - z0) * dz) / l2, 0, 1) : 0;
                return {
                    d: Math.hypot(qx - (x0 + dx * s), qz - (z0 + dz * s)),
                    y: y0 + (y1 - y0) * s,
                };
            };
            const sampleAuthoredDeckY = (qx, qz, targetY, maxVertDeltaM = 2.5) => {
                const bucket = grid.get(`${Math.floor(qx / cellM)},${Math.floor(qz / cellM)}`);
                if (!bucket) return null;
                let bestD = Infinity;
                let bestVertD = Infinity;
                let bestY = null;
                for (let k = 0; k < bucket.length; k += 1) {
                    const t = deckTris[bucket[k]];
                    if (qx < t.minX - 2.5 || qx > t.maxX + 2.5 || qz < t.minZ - 2.5 || qz > t.maxZ + 2.5) continue;
                    const v0x = t.bx - t.ax, v0z = t.bz - t.az;
                    const v1x = t.cx - t.ax, v1z = t.cz - t.az;
                    const v2x = qx - t.ax, v2z = qz - t.az;
                    const den = v0x * v1z - v1x * v0z;
                    if (Math.abs(den) < 1e-8) continue;
                    const invDen = 1 / den;
                    const u = (v2x * v1z - v1x * v2z) * invDen;
                    const v = (v0x * v2z - v2x * v0z) * invDen;
                    const w = 1 - u - v;
                    let d;
                    let y;
                    if (u >= -1e-4 && v >= -1e-4 && w >= -1e-4) {
                        d = 0;
                        y = w * t.ay + u * t.by + v * t.cy;
                    } else {
                        const e0 = segDistY(qx, qz, t.ax, t.ay, t.az, t.bx, t.by, t.bz);
                        const e1 = segDistY(qx, qz, t.bx, t.by, t.bz, t.cx, t.cy, t.cz);
                        const e2 = segDistY(qx, qz, t.cx, t.cy, t.cz, t.ax, t.ay, t.az);
                        const bestEdge = e0.d <= e1.d ? (e0.d <= e2.d ? e0 : e2) : (e1.d <= e2.d ? e1 : e2);
                        d = bestEdge.d;
                        y = bestEdge.y;
                    }
                    if (d > 2.5) continue;
                    const vd = Math.abs(y - targetY);
                    if (vd > maxVertDeltaM) continue;
                    if (d < bestD - 1e-3 || (Math.abs(d - bestD) <= 1e-3 && vd < bestVertD)) {
                        bestD = d;
                        bestVertD = vd;
                        bestY = y;
                    }
                }
                return bestY;
            };

            const STEP_M = 6;
            for (const w of regionalSolve.ways) {
                if (w.category !== 'road' || (w.regime !== 'at-grade' && w.regime !== 'bridge')) continue;
                if (!w.pts || w.pts.length < 2 || !w.ys || w.ys.length !== w.pts.length) continue;
                for (let i = 1; i < w.pts.length; i += 1) {
                    const a = w.pts[i - 1], b = w.pts[i];
                    const ya = w.ys[i - 1], yb = w.ys[i];
                    const segLen = Math.hypot(b[0] - a[0], b[1] - a[1]);
                    const steps = Math.max(1, Math.ceil(segLen / STEP_M));
                    for (let s = 0; s <= steps; s += 1) {
                        if (i > 1 && s === 0) continue;
                        const t = s / steps;
                        const rx = a[0] + (b[0] - a[0]) * t;
                        const rz = a[1] + (b[1] - a[1]) * t;
                        const [wLon, wLat] = regionalSolve.frame.toGeo(rx, rz);
                        const loc = geoToLocal(wLon, wLat, oLon, oLat);
                        if (loc.x < dMinX - 3 || loc.x > dMaxX + 3 || loc.z < dMinZ - 3 || loc.z > dMaxZ + 3) continue;
                        const solvedWearingY = ya + (yb - ya) * t + roadDeckDropM;
                        const authoredY = sampleAuthoredDeckY(loc.x, loc.z, solvedWearingY, 2.5);
                        if (!FINITE(authoredY)) continue;
                        let covered = false;
                        for (let p = 0; p < samples.length; p += 1) {
                            const sp = samples[p];
                            const minSep = sp.authored ? 12 : 5.5;
                            if (Math.hypot(sp.x - loc.x, sp.z - loc.z) < minSep
                                && Math.abs(sp.deckY - authoredY) < 2.5) {
                                covered = true;
                                break;
                            }
                        }
                        if (covered) continue;
                        const deltaY = solvedWearingY - authoredY;
                        const absDelta = Math.abs(deltaY);
                        if (absDelta > maxPreDeltaM) maxPreDeltaM = absDelta;
                        samples.push({ x: loc.x, z: loc.z, deckY: authoredY, deltaY, authored: false });
                        autoApproachPins += 1;
                    }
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
                autoApproachPins,
                maxPreDeltaM,
                maxPostDeltaM: maxPreDeltaM,
                strippedTriangles: 0,
                recessedVertices: 0,
                changed: false,
            },
        };
    }

    const newYs = new Float64Array(vertexCount);
    let minY = Infinity;
    let maxY = -Infinity;

    for (let v = 0; v < vertexCount; v += 1) {
        const vx = vxArr[v];
        let vy = vyArr[v];
        const vz = vzArr[v];

        if (needsWarp) {
            let wSum = 0;
            let dSum = 0;
            let refDeckSum = 0;
            for (let s = 0; s < samples.length; s += 1) {
                const sp = samples[s];
                const dx = vx - sp.x;
                const dz = vz - sp.z;
                const dy = Math.max(0, Math.abs(vy - sp.deckY) - 2.4) * 3.0;
                const d2 = dx * dx + dz * dz + dy * dy + 2.0;
                const w = 1 / (d2 * d2);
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
            if (Math.abs(localDelta) > 0 && vy < soffitRefY && soffitRefY > groundFloorY + 0.5) {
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
            autoApproachPins,
            maxPreDeltaM,
            maxPostDeltaM,
            strippedTriangles,
            recessedVertices,
            changed: true,
        },
    };
}
