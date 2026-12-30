// Pure runtime replacement & demolition resolver for baked S3T1 city tiles.
// Zero Three.js or DOM dependencies — unit-testable in Node.
//
// Evaluates one decoded tile's S3P1 provenance against:
//   1. Explicit user corridor replacement decisions (`action: 'replace' | 'keep'`,
//      finite [0, decisionLengthM] overlap, lateral tolerance, <= 20° tangent
//      alignment, and `ref` equality when both sides carry a ref).
//   2. Per-ring civil tunnel bore retirement (explicit corridor replacement OR
//      all-regime 3D running-clearance collision) + portal mouth cap activation
//      + cutout-split portal-cap collision walls + co-bored siding detection.
//   3. Whole-building track-impact collision via ProposalTrackImpactIndex
//      (reusing exact open-cut, cover >= 8 m, viaduct, and soffit rules).

import { finiteOrNull, geoToLocal, localToGeo } from './math.js';

export const DEFAULT_RAIL_CORRIDOR_LATERAL_TOL_M = 3.6;
export const DEFAULT_TRAM_CORRIDOR_LATERAL_TOL_M = 2.6;
export const CORRIDOR_MAX_ANGLE_DEG = 20;
const CORRIDOR_MIN_COS = Math.cos((CORRIDOR_MAX_ANGLE_DEG * Math.PI) / 180);

// Standard UIC running-clearance vertical envelope around project railY
// (rails + pantograph/lining headroom) used to detect 3D bore conflicts.
const PROJECT_CLEARANCE_BELOW_RAIL_M = 0.5;
const PROJECT_CLEARANCE_ABOVE_RAIL_M = 6.4;
const PROJECT_CLEARANCE_HALF_WIDTH_M = 2.6;

function normalizeRef(value) {
    if (value == null) return '';
    return String(value).trim().toUpperCase();
}

function projectGeoPolylineToLocal(polyline, anchorLon, anchorLat) {
    const pts = [];
    for (const pt of polyline || []) {
        if (!Array.isArray(pt) || pt.length < 2) continue;
        const lon = Number(pt[0]);
        const lat = Number(pt[1]);
        if (!Number.isFinite(lon) || !Number.isFinite(lat)) continue;
        const loc = geoToLocal(lon, lat, anchorLon, anchorLat);
        if (pts.length > 0) {
            const prev = pts[pts.length - 1];
            if (Math.hypot(loc.x - prev[0], loc.z - prev[1]) < 0.05) continue;
        }
        pts.push([loc.x, loc.z]);
    }
    if (pts.length < 2) return null;
    const cum = new Float64Array(pts.length);
    let minX = pts[0][0];
    let maxX = pts[0][0];
    let minZ = pts[0][1];
    let maxZ = pts[0][1];
    for (let i = 1; i < pts.length; i += 1) {
        const [x, z] = pts[i];
        cum[i] = cum[i - 1] + Math.hypot(x - pts[i - 1][0], z - pts[i - 1][1]);
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (z < minZ) minZ = z;
        if (z > maxZ) maxZ = z;
    }
    const totalLen = cum[pts.length - 1];
    if (!(totalLen > 0.1)) return null;
    return { pts, cum, totalLen, minX, maxX, minZ, maxZ };
}

// Collects and normalizes explicit corridor replacement decisions from session
// options AND per-track `feature.properties.replacementDecisions`.
export function compileReplacementDecisions({
    decisions = null,
    projectTracks = null,
    anchorLon,
    anchorLat,
} = {}) {
    const rawList = [];
    if (Array.isArray(decisions)) {
        for (const d of decisions) if (d) rawList.push(d);
    }
    for (const feat of projectTracks || []) {
        const trackDecs = feat?.properties?.replacementDecisions;
        if (!Array.isArray(trackDecs)) continue;
        const fallbackCoords = feat?.geometry?.type === 'LineString' ? feat.geometry.coordinates : null;
        for (const d of trackDecs) {
            if (!d) continue;
            rawList.push({
                ...d,
                polyline: Array.isArray(d.polyline) && d.polyline.length >= 2 ? d.polyline : fallbackCoords,
                mode: d.mode || (feat?.properties?.mode === 'tram' ? 'tram' : 'rail'),
            });
        }
    }

    const byTarget = new Map();
    const compiled = [];
    for (const d of rawList) {
        const action = String(d.action || 'replace').toLowerCase();
        if (action !== 'replace' && action !== 'keep') continue;
        const target = String(d.target || '').trim();
        const proj = projectGeoPolylineToLocal(d.polyline, anchorLon, anchorLat);
        if (!proj) continue;
        const mode = d.mode === 'tram' ? 'tram' : 'rail';
        const statedTolM = finiteOrNull(d.lateralTolM);
        const lateralTolM = statedTolM > 0.5
            ? statedTolM
            : (mode === 'tram' ? DEFAULT_TRAM_CORRIDOR_LATERAL_TOL_M : DEFAULT_RAIL_CORRIDOR_LATERAL_TOL_M);
        const entry = {
            target,
            action,
            mode,
            ref: normalizeRef(d.ref),
            name: d.name ? String(d.name) : '',
            lateralTolM,
            ...proj,
        };
        if (target) {
            const prevIdx = byTarget.get(target);
            if (prevIdx !== undefined) {
                compiled[prevIdx] = entry;
                continue;
            }
            byTarget.set(target, compiled.length);
        }
        compiled.push(entry);
    }
    return compiled;
}

// Tests whether a directed sample `(x, z, tx, tz)` with optional `wayRef` lies
// strictly inside a compiled `replace` corridor decision (`[0, decisionLengthM]`,
// within lateral tolerance, tangent within <= 20°, matching ref when both exist).
export function matchPointTangentToDecisions(x, z, tx, tz, wayRef, compiledDecisions, {
    mode = null,
    endSlackM = 0.5,
} = {}) {
    if (!compiledDecisions?.length) return null;
    const normWayRef = normalizeRef(wayRef);
    const tLen = Math.hypot(tx, tz);
    const utx = tLen > 1e-5 ? tx / tLen : 0;
    const utz = tLen > 1e-5 ? tz / tLen : 0;
    const hasTangent = tLen > 1e-5;

    for (let di = 0; di < compiledDecisions.length; di += 1) {
        const dec = compiledDecisions[di];
        if (dec.action !== 'replace') continue;
        if (mode && dec.mode && dec.mode !== mode) continue;
        if (dec.ref && normWayRef && dec.ref !== normWayRef) continue;
        const tol = dec.lateralTolM;
        if (x < dec.minX - tol - endSlackM || x > dec.maxX + tol + endSlackM
            || z < dec.minZ - tol - endSlackM || z > dec.maxZ + tol + endSlackM) {
            continue;
        }

        const pts = dec.pts;
        const n = pts.length;
        const tolSq = tol * tol;
        let bestD2 = Infinity;
        let matched = false;
        for (let i = 0; i < n - 1; i += 1) {
            const ax = pts[i][0];
            const az = pts[i][1];
            const bx = pts[i + 1][0];
            const bz = pts[i + 1][1];
            const dx = bx - ax;
            const dz = bz - az;
            const lenSq = dx * dx + dz * dz;
            if (lenSq < 1e-6) continue;
            const len = Math.sqrt(lenSq);
            const rawT = ((x - ax) * dx + (z - az) * dz) / lenSq;
            // Strictly enforce finite [0, decisionLengthM] overlap: never bleed upstream
            // before segment 0 or downstream past the final segment.
            const rawAlongFromStart = dec.cum[i] + rawT * len;
            if (i === 0 && rawAlongFromStart < -endSlackM) continue;
            if (i === n - 2 && rawAlongFromStart > dec.totalLen + endSlackM) continue;
            if (rawT < -endSlackM / len || rawT > 1 + endSlackM / len) continue;
            const t = Math.max(0, Math.min(1, rawT));
            const qx = ax + dx * t;
            const qz = az + dz * t;
            const d2 = (x - qx) ** 2 + (z - qz) ** 2;
            if (d2 > tolSq || d2 >= bestD2) continue;
            if (hasTangent) {
                const cos = Math.abs(utx * (dx / len) + utz * (dz / len));
                if (cos < CORRIDOR_MIN_COS) continue;
            }
            bestD2 = d2;
            matched = true;
        }
        if (matched) return dec;
    }
    return null;
}

// Extracts 3D sample polylines (in session local XZ + railY) across ALL regimes
// from a RailFormationModel so 3D bore clearance collisions work identically
// whether the new project is in tunnel, cut, at-grade, embankment, or viaduct.
export function extractProjectRailClearanceSamples(railFormation) {
    if (!railFormation) return [];
    const runs = [];
    const sources = Array.isArray(railFormation.alignments) && railFormation.alignments.length > 0
        ? railFormation.alignments
        : (Array.isArray(railFormation.profiles) ? railFormation.profiles : []);
    for (const profile of sources) {
        const samples = profile?.samples;
        if (!Array.isArray(samples) || samples.length < 2) continue;
        let minX = Infinity;
        let maxX = -Infinity;
        let minZ = Infinity;
        let maxZ = -Infinity;
        const pts = [];
        for (const s of samples) {
            const x = Number(s?.x);
            const z = Number(s?.z);
            const y = Number(s?.railY);
            if (!Number.isFinite(x) || !Number.isFinite(z) || !Number.isFinite(y)) continue;
            pts.push([x, y, z]);
            if (x < minX) minX = x;
            if (x > maxX) maxX = x;
            if (z < minZ) minZ = z;
            if (z > maxZ) maxZ = z;
        }
        if (pts.length >= 2) {
            runs.push({ pts, minX, maxX, minZ, maxZ });
        }
    }
    return runs;
}

function boreRingCollidesWithProject3D(rx, rz, floorY, crownY, halfWidthM, clearanceRuns) {
    if (!clearanceRuns?.length) return false;
    const horizTol = halfWidthM + PROJECT_CLEARANCE_HALF_WIDTH_M;
    const horizTolSq = horizTol * horizTol;
    const boreMinY = floorY - 0.5;
    const boreMaxY = crownY + 0.5;

    for (let ri = 0; ri < clearanceRuns.length; ri += 1) {
        const run = clearanceRuns[ri];
        if (rx < run.minX - horizTol || rx > run.maxX + horizTol
            || rz < run.minZ - horizTol || rz > run.maxZ + horizTol) {
            continue;
        }
        const pts = run.pts;
        for (let i = 0; i < pts.length - 1; i += 1) {
            const a = pts[i];
            const b = pts[i + 1];
            const dx = b[0] - a[0];
            const dz = b[2] - a[2];
            const lenSq = dx * dx + dz * dz;
            const t = lenSq > 1e-6
                ? Math.max(0, Math.min(1, ((rx - a[0]) * dx + (rz - a[2]) * dz) / lenSq))
                : 0;
            const qx = a[0] + dx * t;
            const qz = a[2] + dz * t;
            if ((rx - qx) ** 2 + (rz - qz) ** 2 > horizTolSq) continue;
            const railY = a[1] + (b[1] - a[1]) * t;
            const projMinY = railY - PROJECT_CLEARANCE_BELOW_RAIL_M;
            const projMaxY = railY + PROJECT_CLEARANCE_ABOVE_RAIL_M;
            if (projMaxY >= boreMinY && projMinY <= boreMaxY) {
                return true;
            }
        }
    }
    return false;
}

function nearestPointOnFlatPolyline(px, pz, flatPoly, offsetX, offsetZ) {
    if (!flatPoly || flatPoly.length < 4) return null;
    let bestD2 = Infinity;
    let bestQx = px;
    let bestQz = pz;
    let bestTx = 1;
    let bestTz = 0;
    const nPts = flatPoly.length >> 1;
    for (let i = 0; i < nPts - 1; i += 1) {
        const ax = flatPoly[i * 2] + offsetX;
        const az = flatPoly[i * 2 + 1] + offsetZ;
        const bx = flatPoly[(i + 1) * 2] + offsetX;
        const bz = flatPoly[(i + 1) * 2 + 1] + offsetZ;
        const dx = bx - ax;
        const dz = bz - az;
        const lenSq = dx * dx + dz * dz;
        if (lenSq < 1e-6) continue;
        const t = Math.max(0, Math.min(1, ((px - ax) * dx + (pz - az) * dz) / lenSq));
        const qx = ax + dx * t;
        const qz = az + dz * t;
        const d2 = (px - qx) ** 2 + (pz - qz) ** 2;
        if (d2 < bestD2) {
            bestD2 = d2;
            bestQx = qx;
            bestQz = qz;
            const len = Math.sqrt(lenSq);
            bestTx = dx / len;
            bestTz = dz / len;
        }
    }
    return bestD2 < Infinity
        ? { qx: bestQx, qz: bestQz, tx: bestTx, tz: bestTz, dist: Math.sqrt(bestD2) }
        : null;
}

// Splits tile-local portal-cap collision walls around active project portal/trench
// cutouts so the restored hillside blocks walkers outside the new project portal
// while leaving the new portal entrance 100% open.
export function splitPortalCapWallsAgainstCutouts(rawWalls, offsetX, offsetZ, isInsideCutout) {
    if (!rawWalls?.length) return [];
    const out = [];
    const count = Math.floor(rawWalls.length / 8);
    for (let i = 0; i < count; i += 1) {
        const off = i * 8;
        const ax = rawWalls[off];
        const az = rawWalls[off + 1];
        const bx = rawWalls[off + 2];
        const bz = rawWalls[off + 3];
        const baseY = rawWalls[off + 4];
        const topY = rawWalls[off + 5];
        const normalX = rawWalls[off + 6];
        const normalZ = rawWalls[off + 7];
        if (typeof isInsideCutout !== 'function') {
            out.push({ ax, az, bx, bz, baseY, topY, normalX, normalZ });
            continue;
        }
        const segLen = Math.hypot(bx - ax, bz - az);
        if (segLen < 0.25) continue;
        const steps = Math.max(2, Math.ceil(segLen / 0.5));
        const midY = (baseY + topY) * 0.5;
        let runStartT = null;
        const emitSub = (t0, t1) => {
            if ((t1 - t0) * segLen < 0.25) return;
            out.push({
                ax: ax + (bx - ax) * t0,
                az: az + (bz - az) * t0,
                bx: ax + (bx - ax) * t1,
                bz: az + (bz - az) * t1,
                baseY,
                topY,
                normalX,
                normalZ,
            });
        };
        for (let s = 0; s < steps; s += 1) {
            const tm = (s + 0.5) / steps;
            const sx = offsetX + ax + (bx - ax) * tm;
            const sz = offsetZ + az + (bz - az) * tm;
            const cut = isInsideCutout(sx, sz, midY);
            if (!cut) {
                if (runStartT === null) runStartT = s / steps;
            } else if (runStartT !== null) {
                emitSub(runStartT, s / steps);
                runStartT = null;
            }
        }
        if (runStartT !== null) emitSub(runStartT, 1);
    }
    return out;
}

// Evaluates all replacements, bore retirements, portal caps, and demolished
// buildings for ONE decoded baked tile. Pure function, zero mutation of `decoded`.
export function resolveBakedTileReplacements({
    decoded,
    offsetX,
    offsetZ,
    anchorLon,
    anchorLat,
    compiledDecisions = [],
    proposalImpactIndex = null,
    clearanceRuns = [],
    displaceCoBoredSiding = true,
    isInsideCutout = null,
}) {
    const prov = decoded?.provenance;
    const hasReplaceDecisions = compiledDecisions.some(d => d.action === 'replace');
    const hasImpact = Boolean(proposalImpactIndex && proposalImpactIndex.segments?.length > 0);
    const hasClearance = clearanceRuns.length > 0;

    if (!prov || (!hasReplaceDecisions && !hasImpact && !hasClearance)) {
        return {
            hasAnyChange: false,
            surfaceRetiredTris: null,
            surfaceGhostTris: null,
            disabledBuildingTris: null,
            ghostedBuildings: [],
            retiredMarkerIndices: null,
            coBoredDisplacements: [],
            collisionMask: null,
            enabledPortalCaps: null,
        };
    }

    const surfaceByKind = new Map();
    for (const s of decoded.surfaces || []) {
        if (s?.kind && s.indices?.length) surfaceByKind.set(s.kind, s);
    }

    const surfaceRetiredTris = new Map(); // kind -> Uint8Array (cleanly hidden in both states)
    const surfaceGhostTris = new Map();   // kind -> Uint8Array (transparent orange when ghost visible, hidden when off)
    const ensureSurfaceMask = (map, kind) => {
        let mask = map.get(kind);
        if (!mask) {
            const surf = surfaceByKind.get(kind);
            if (!surf) return null;
            mask = new Uint8Array(Math.floor(surf.indices.length / 3));
            map.set(kind, mask);
        }
        return mask;
    };

    const wallCount = Math.floor((decoded.walls?.length || 0) / 8);
    let disabledWalls = null;
    const ensureDisabledWalls = () => {
        if (!disabledWalls && wallCount > 0) disabledWalls = new Uint8Array(wallCount);
        return disabledWalls;
    };

    let disabledBuildingTris = null;
    const bIdxCount = decoded.buildings?.indices?.length || 0;
    const ensureDisabledBuildingTris = () => {
        if (!disabledBuildingTris && bIdxCount > 0) {
            disabledBuildingTris = new Uint8Array(Math.floor(bIdxCount / 3));
        }
        return disabledBuildingTris;
    };

    const portalCaps = prov.portalCaps || [];
    let enabledPortalCaps = null;
    const ensureEnabledPortalCaps = () => {
        if (!enabledPortalCaps && portalCaps.length > 0) {
            enabledPortalCaps = new Uint8Array(portalCaps.length);
        }
        return enabledPortalCaps;
    };

    const retiredMarkerIndices = new Set();
    const coBoredDisplacements = [];
    const retiredBoreRingFlags = []; // boreIdx -> Uint8Array(rings.length)

    // ─── 1. Per-ring civil tunnel bore retirement & portal cap activation ─────
    const tunnelBores = prov.tunnelBores || [];
    for (let bIdx = 0; bIdx < tunnelBores.length; bIdx += 1) {
        const bore = tunnelBores[bIdx];
        const rings = bore.rings || [];
        const members = bore.members || [];
        const retiredRings = new Uint8Array(rings.length);
        retiredBoreRingFlags.push(retiredRings);
        if (!rings.length) continue;

        let boreHasCoBoredConflict = false;
        const boreDisplacedIds = new Set();

        for (let rIdx = 0; rIdx < rings.length; rIdx += 1) {
            const r = rings[rIdx];
            const rx = r.cx + offsetX;
            const rz = r.cz + offsetZ;
            const sMid = (r.axisFromM + r.axisToM) * 0.5;

            // Check explicit corridor replacement against bore member tracks overlapping this ring
            const overlappingMembers = [];
            const replacedMembers = [];
            if (hasReplaceDecisions && bore.category === 'rail') {
                for (const m of members) {
                    if (sMid < m.axisFromM - 3.0 || sMid > m.axisToM + 3.0) continue;
                    overlappingMembers.push(m);
                    const hit = nearestPointOnFlatPolyline(rx, rz, m.polyline, offsetX, offsetZ);
                    if (hit && matchPointTangentToDecisions(hit.qx, hit.qz, hit.tx, hit.tz, m.ref, compiledDecisions, { mode: 'rail' })) {
                        replacedMembers.push(m);
                    }
                }
            }

            let retire = false;
            if (replacedMembers.length > 0) {
                const unreplaced = overlappingMembers.filter(m => !replacedMembers.includes(m));
                if (unreplaced.length > 0) {
                    boreHasCoBoredConflict = true;
                    for (const u of unreplaced) boreDisplacedIds.add(u.osmId || 'siding');
                    if (displaceCoBoredSiding) retire = true;
                } else {
                    retire = true;
                }
            }

            // All-regime 3D running-clearance collision (skipped only if the user explicitly
            // chose "Retain existing bore" on a co-bored siding bore).
            if (!retire && hasClearance && !(boreHasCoBoredConflict && !displaceCoBoredSiding)) {
                if (boreRingCollidesWithProject3D(rx, rz, r.floorY, r.crownY, r.halfWidthM, clearanceRuns)) {
                    retire = true;
                }
            }

            if (retire) retiredRings[rIdx] = 1;
        }

        if (boreHasCoBoredConflict) {
            coBoredDisplacements.push({
                boreIndex: bIdx,
                displacedOsmIds: [...boreDisplacedIds],
                displaced: displaceCoBoredSiding,
            });
        }

        // Propagate mouth retirement to external threshold aprons and activate portal caps + headwall retirement
        const activatePortalCap = (capIdx) => {
            if (capIdx < 0 || capIdx >= portalCaps.length) return;
            const capsMask = ensureEnabledPortalCaps();
            if (capsMask) capsMask[capIdx] = 1;
            const cap = portalCaps[capIdx];
            if (cap?.headwallIndexCount > 0) {
                const mask = ensureSurfaceMask(surfaceRetiredTris, 'bridgeStructure');
                if (mask) {
                    const startTri = Math.floor(cap.headwallFirstIndex / 3);
                    const endTri = Math.min(mask.length, Math.floor((cap.headwallFirstIndex + cap.headwallIndexCount) / 3));
                    for (let t = startTri; t < endTri; t += 1) mask[t] = 1;
                }
            }
        };

        if (bore.startPortalCapIndex >= 0 && bore.startMouthRingIndex >= 0 && retiredRings[bore.startMouthRingIndex]) {
            for (let k = 0; k < bore.startMouthRingIndex; k += 1) retiredRings[k] = 1;
            activatePortalCap(bore.startPortalCapIndex);
        }
        if (bore.endPortalCapIndex >= 0 && bore.endMouthRingIndex >= 0 && retiredRings[bore.endMouthRingIndex]) {
            for (let k = bore.endMouthRingIndex + 1; k < rings.length; k += 1) retiredRings[k] = 1;
            activatePortalCap(bore.endPortalCapIndex);
        }

        // Mark all retired ring geometry, collision walls, and tunnel distance markers
        for (let rIdx = 0; rIdx < rings.length; rIdx += 1) {
            if (!retiredRings[rIdx]) continue;
            const r = rings[rIdx];
            for (const sp of r.spans || []) {
                const mask = ensureSurfaceMask(surfaceRetiredTris, sp.kind);
                if (!mask) continue;
                const startTri = Math.floor(sp.firstIndex / 3);
                const endTri = Math.min(mask.length, Math.floor((sp.firstIndex + sp.indexCount) / 3));
                for (let t = startTri; t < endTri; t += 1) mask[t] = 1;
            }
            if (r.wallCount > 0) {
                const wMask = ensureDisabledWalls();
                if (wMask) {
                    const wEnd = Math.min(wMask.length, r.wallStart + r.wallCount);
                    for (let w = r.wallStart; w < wEnd; w += 1) wMask[w] = 1;
                }
            }
            if (r.markerIndices?.length) {
                for (let mi = 0; mi < r.markerIndices.length; mi += 1) {
                    retiredMarkerIndices.add(r.markerIndices[mi]);
                }
            }
        }
    }

    // Helper: checks if a tile-local point inside tunnel bore `boreIdx` falls in a retired ring
    const isPointInRetiredBoreRing = (boreIdx, lx, lz) => {
        if (boreIdx < 0 || boreIdx >= tunnelBores.length) return false;
        const retiredRings = retiredBoreRingFlags[boreIdx];
        const rings = tunnelBores[boreIdx]?.rings;
        if (!retiredRings || !rings?.length) return false;
        let bestIdx = -1;
        let bestD2 = Infinity;
        for (let rIdx = 0; rIdx < rings.length; rIdx += 1) {
            const r = rings[rIdx];
            const d2 = (lx - r.cx) ** 2 + (lz - r.cz) ** 2;
            if (d2 < bestD2) {
                bestD2 = d2;
                bestIdx = rIdx;
            }
        }
        return bestIdx >= 0 && bestD2 <= 64.0 && retiredRings[bestIdx] === 1;
    };

    // ─── 2. Railway / tramway superstructure ~2.5 m whole-piece split ────────
    for (const rw of prov.railWays || []) {
        const boreRetired = rw.inTunnel && rw.boreIndex >= 0
            && retiredBoreRingFlags[rw.boreIndex]?.some(v => v === 1);
        if (!hasReplaceDecisions && !boreRetired) continue;

        for (const sp of rw.spans || []) {
            const surf = surfaceByKind.get(sp.kind);
            if (!surf) continue;
            const pos = surf.positions;
            const idx = surf.indices;
            const spanEnd = Math.min(idx.length, sp.firstIndex + sp.indexCount);
            const pieceStride = Math.max(3, sp.pieceIndices || 3);

            for (let p = sp.firstIndex; p < spanEnd; p += pieceStride) {
                const pEnd = Math.min(spanEnd, p + pieceStride);
                let sx = 0;
                let sz = 0;
                let cnt = 0;
                for (let k = p; k < pEnd; k += 1) {
                    const v = idx[k] * 3;
                    sx += pos[v];
                    sz += pos[v + 2];
                    cnt += 1;
                }
                if (cnt === 0) continue;
                const lx = sx / cnt;
                const lz = sz / cnt;
                const wx = lx + offsetX;
                const wz = lz + offsetZ;

                const tan = nearestPointOnFlatPolyline(wx, wz, rw.polyline, offsetX, offsetZ);
                const explicitlyReplaced = Boolean(
                    hasReplaceDecisions
                    && tan
                    && matchPointTangentToDecisions(wx, wz, tan.tx, tan.tz, rw.ref, compiledDecisions, { mode: rw.mode }),
                );
                const inRetiredRing = boreRetired && isPointInRetiredBoreRing(rw.boreIndex, lx, lz);
                if (!explicitlyReplaced && !inRetiredRing) continue;

                // Tunnel ceiling catenary retires cleanly with the tunnel roof;
                // rails, sleepers, tram pavers, and open-air catenary become orange ghosts.
                const targetMap = (rw.inTunnel && sp.kind === 'catenaryWire' && inRetiredRing)
                    ? surfaceRetiredTris
                    : surfaceGhostTris;
                const mask = ensureSurfaceMask(targetMap, sp.kind);
                if (!mask) continue;
                const startTri = Math.floor(p / 3);
                const endTri = Math.min(mask.length, Math.floor(pEnd / 3));
                for (let t = startTri; t < endTri; t += 1) mask[t] = 1;
            }
        }
    }

    // ─── 3. Whole-building collision & transparent-orange ghosting ───────────
    const ghostedBuildings = [];
    if (hasImpact && prov.buildingFeatures?.length) {
        const rawWalls = decoded.walls;
        for (const b of prov.buildingFeatures) {
            const minX = b.minX + offsetX;
            const maxX = b.maxX + offsetX;
            const minZ = b.minZ + offsetZ;
            const maxZ = b.maxZ + offsetZ;
            const wallSegments = [];
            if (rawWalls && b.wallCount > 0) {
                const wEnd = Math.min(wallCount, b.wallStart + b.wallCount);
                for (let w = b.wallStart; w < wEnd; w += 1) {
                    const o = w * 8;
                    wallSegments.push({
                        ax: rawWalls[o] + offsetX,
                        az: rawWalls[o + 1] + offsetZ,
                        bx: rawWalls[o + 2] + offsetX,
                        bz: rawWalls[o + 3] + offsetZ,
                    });
                }
            }
            const hit = proposalImpactIndex.intersectsLocalBuilding({
                minX,
                minY: b.minY,
                minZ,
                maxX,
                maxY: b.maxY,
                maxZ,
                wallSegments,
                buildingId: b.id,
            });
            if (!hit) continue;

            const bMask = ensureDisabledBuildingTris();
            if (bMask) {
                const markRange = (firstIndex, indexCount) => {
                    if (!(indexCount > 0)) return;
                    const startTri = Math.floor(firstIndex / 3);
                    const endTri = Math.min(bMask.length, Math.floor((firstIndex + indexCount) / 3));
                    for (let t = startTri; t < endTri; t += 1) bMask[t] = 1;
                };
                markRange(b.firstIndex, b.indexCount);
                markRange(b.skirtFirstIndex, b.skirtIndexCount);
            }
            if (b.wallCount > 0) {
                const wMask = ensureDisabledWalls();
                if (wMask) {
                    const wEnd = Math.min(wMask.length, b.wallStart + b.wallCount);
                    for (let w = b.wallStart; w < wEnd; w += 1) wMask[w] = 1;
                }
            }
            const cx = (minX + maxX) * 0.5;
            const cz = (minZ + maxZ) * 0.5;
            const geo = (Number.isFinite(anchorLon) && Number.isFinite(anchorLat))
                ? localToGeo(cx, cz, anchorLon, anchorLat)
                : { lat: NaN, lon: NaN };
            ghostedBuildings.push({
                id: b.id,
                firstIndex: b.firstIndex,
                indexCount: b.indexCount,
                skirtFirstIndex: b.skirtFirstIndex,
                skirtIndexCount: b.skirtIndexCount,
                lat: geo.lat,
                lon: geo.lon,
            });
        }
    }

    // ─── 4. Split active portal-cap collision walls around active cutouts ────
    const activePortalCapWalls = [];
    if (enabledPortalCaps) {
        for (let pIdx = 0; pIdx < portalCaps.length; pIdx += 1) {
            if (!enabledPortalCaps[pIdx]) continue;
            const cap = portalCaps[pIdx];
            if (!cap?.walls?.length) continue;
            const split = splitPortalCapWallsAgainstCutouts(cap.walls, offsetX, offsetZ, isInsideCutout);
            for (const w of split) activePortalCapWalls.push(w);
        }
    }

    const disabledBridgeDeckTris = surfaceRetiredTris.get('bridgeDeck') || null;
    const hasCollisionChanges = Boolean(
        disabledBuildingTris
        || disabledBridgeDeckTris
        || disabledWalls
        || enabledPortalCaps
        || activePortalCapWalls.length > 0,
    );
    const hasAnyChange = Boolean(
        hasCollisionChanges
        || surfaceRetiredTris.size > 0
        || surfaceGhostTris.size > 0
        || ghostedBuildings.length > 0
        || retiredMarkerIndices.size > 0
        || coBoredDisplacements.length > 0,
    );

    return {
        hasAnyChange,
        surfaceRetiredTris: surfaceRetiredTris.size > 0 ? surfaceRetiredTris : null,
        surfaceGhostTris: surfaceGhostTris.size > 0 ? surfaceGhostTris : null,
        disabledBuildingTris,
        ghostedBuildings,
        retiredMarkerIndices: retiredMarkerIndices.size > 0 ? retiredMarkerIndices : null,
        coBoredDisplacements,
        enabledPortalCaps,
        collisionMask: hasCollisionChanges
            ? {
                disabledBuildingTris,
                disabledBridgeDeckTris,
                disabledWalls,
                enabledPortalCaps,
                activePortalCapWalls,
            }
            : null,
    };
}
