// Binary S3P1 provenance codec for S3T1 baked-city tiles.
// Stores per-building triangle/skirt/wall ranges, railway superstructure spans,
// per-ring civil tunnel bore metadata, and watertight portal-mouth terrain/riser
// caps in a compact binary section without bloating the S3T1 JSON header.
// Pure JS (worker-safe, zero DOM or Three.js dependencies).

export const S3P1_MAGIC = 0x31503353; // 'S3P1' little-endian
export const S3P1_VERSION = 1;

const RAIL_MODE_TO_CODE = Object.freeze({ rail: 0, tram: 1 });
const CODE_TO_RAIL_MODE = Object.freeze(['rail', 'tram']);
const BORE_CAT_TO_CODE = Object.freeze({ rail: 0, road: 1 });
const CODE_TO_BORE_CAT = Object.freeze(['rail', 'road']);

function align4(n) {
    return (n + 3) & ~3;
}

function clampUint16(v) {
    const r = Math.round(v);
    return r < 0 ? 0 : (r > 65535 ? 65535 : r);
}

function clampInt16(v) {
    const r = Math.round(v);
    return r < -32768 ? -32768 : (r > 32767 ? 32767 : r);
}

function clampInt8(v) {
    const r = Math.round(v);
    return r < -127 ? -127 : (r > 127 ? 127 : r);
}

class BinaryWriter {
    constructor(initialBytes = 16384) {
        this.buf = new ArrayBuffer(initialBytes);
        this.u8 = new Uint8Array(this.buf);
        this.view = new DataView(this.buf);
        this.offset = 0;
    }

    ensure(extra) {
        const needed = this.offset + extra;
        if (needed <= this.buf.byteLength) return;
        let nextLen = Math.max(256, this.buf.byteLength * 2);
        while (nextLen < needed) nextLen *= 2;
        const nextBuf = new ArrayBuffer(nextLen);
        const nextU8 = new Uint8Array(nextBuf);
        nextU8.set(this.u8.subarray(0, this.offset));
        this.buf = nextBuf;
        this.u8 = nextU8;
        this.view = new DataView(nextBuf);
    }

    pad4() {
        const aligned = align4(this.offset);
        if (aligned > this.offset) {
            this.ensure(aligned - this.offset);
            this.u8.fill(0, this.offset, aligned);
            this.offset = aligned;
        }
    }

    u8Val(v) {
        this.ensure(1);
        this.view.setUint8(this.offset, v & 0xff);
        this.offset += 1;
    }

    i8Val(v) {
        this.ensure(1);
        this.view.setInt8(this.offset, clampInt8(v));
        this.offset += 1;
    }

    u16(v) {
        this.ensure(2);
        this.view.setUint16(this.offset, clampUint16(v), true);
        this.offset += 2;
    }

    i16(v) {
        this.ensure(2);
        this.view.setInt16(this.offset, clampInt16(v), true);
        this.offset += 2;
    }

    u32(v) {
        this.ensure(4);
        this.view.setUint32(this.offset, v >>> 0, true);
        this.offset += 4;
    }

    f32(v) {
        this.ensure(4);
        this.view.setFloat32(this.offset, Number.isFinite(v) ? v : 0, true);
        this.offset += 4;
    }

    bytes(arr) {
        if (!arr || !arr.byteLength) return;
        const src = arr instanceof Uint8Array
            ? arr
            : new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength);
        this.ensure(src.byteLength);
        this.u8.set(src, this.offset);
        this.offset += src.byteLength;
    }

    finish() {
        this.pad4();
        return this.u8.slice(0, this.offset);
    }
}

function flattenPolylineXZ(poly) {
    if (poly instanceof Float32Array) return poly;
    if (!Array.isArray(poly) || poly.length === 0) return new Float32Array(0);
    if (typeof poly[0] === 'number') return Float32Array.from(poly);
    const out = new Float32Array(poly.length * 2);
    for (let i = 0; i < poly.length; i += 1) {
        out[i * 2] = Number(poly[i]?.[0]) || 0;
        out[i * 2 + 1] = Number(poly[i]?.[1]) || 0;
    }
    return out;
}

function packCapPositions(positions, minX, spanX, minZ, spanZ, baseY) {
    const count = Math.floor(positions.length / 3);
    const out = new ArrayBuffer(count * 6);
    const view = new DataView(out);
    const invX = spanX > 0 ? 65535 / spanX : 0;
    const invZ = spanZ > 0 ? 65535 / spanZ : 0;
    for (let i = 0; i < count; i += 1) {
        const s = i * 3;
        const o = i * 6;
        view.setUint16(o, clampUint16((positions[s] - minX) * invX), true);
        view.setInt16(o + 2, clampInt16((positions[s + 1] - baseY) * 100), true);
        view.setUint16(o + 4, clampUint16((positions[s + 2] - minZ) * invZ), true);
    }
    return new Uint8Array(out);
}

function unpackCapPositions(bytes, vertexCount, minX, spanX, minZ, spanZ, baseY) {
    const out = new Float32Array(vertexCount * 3);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const scaleX = spanX / 65535;
    const scaleZ = spanZ / 65535;
    for (let i = 0; i < vertexCount; i += 1) {
        const o = i * 6;
        const d = i * 3;
        out[d] = minX + view.getUint16(o, true) * scaleX;
        out[d + 1] = baseY + view.getInt16(o + 2, true) * 0.01;
        out[d + 2] = minZ + view.getUint16(o + 4, true) * scaleZ;
    }
    return out;
}

function computeCapBounds(positions) {
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    for (let i = 0; i < positions.length; i += 3) {
        const x = positions[i];
        const y = positions[i + 1];
        const z = positions[i + 2];
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
        if (z < minZ) minZ = z;
        if (z > maxZ) maxZ = z;
    }
    if (!Number.isFinite(minX)) {
        return { minX: 0, spanX: 1, minZ: 0, spanZ: 1, baseY: 0 };
    }
    return {
        minX,
        spanX: Math.max(1e-3, maxX - minX),
        minZ,
        spanZ: Math.max(1e-3, maxZ - minZ),
        baseY: Math.round((minY + maxY) * 0.5 * 10) / 10,
    };
}

export function isProvenanceNonEmpty(provenance) {
    if (!provenance || typeof provenance !== 'object') return false;
    return Boolean(
        provenance.buildingFeatures?.length
        || provenance.railWays?.length
        || provenance.tunnelBores?.length
        || provenance.portalCaps?.length,
    );
}

export function encodeBakedTileProvenance(provenance) {
    if (!isProvenanceNonEmpty(provenance)) return null;

    const buildingFeatures = provenance.buildingFeatures || [];
    const railWays = provenance.railWays || [];
    const tunnelBores = provenance.tunnelBores || [];
    const portalCaps = provenance.portalCaps || [];

    // Intern all strings into a compact deduplicated UTF-8 string table (index 0 = '').
    const strings = [''];
    const strIndex = new Map([['', 0]]);
    const intern = (value) => {
        const s = value == null ? '' : String(value);
        let idx = strIndex.get(s);
        if (idx === undefined) {
            idx = strings.length;
            strings.push(s);
            strIndex.set(s, idx);
        }
        return idx;
    };

    for (const b of buildingFeatures) intern(b.id);
    for (const rw of railWays) {
        intern(rw.osmId);
        intern(rw.ref);
        for (const sp of rw.spans || []) intern(sp.kind);
    }
    for (const tb of tunnelBores) {
        for (const m of tb.members || []) {
            intern(m.osmId);
            intern(m.ref);
        }
        for (const r of tb.rings || []) {
            for (const sp of r.spans || []) intern(sp.kind);
        }
    }

    const encodedStrings = strings.map(s => new TextEncoder().encode(s));
    const w = new BinaryWriter(32768);

    // Header
    w.u32(S3P1_MAGIC);
    w.u32(S3P1_VERSION);

    // String table
    w.u32(encodedStrings.length);
    for (const bytes of encodedStrings) {
        w.u16(bytes.byteLength);
        w.bytes(bytes);
    }
    w.pad4();

    // 1. Building features (52 bytes each)
    w.u32(buildingFeatures.length);
    for (const b of buildingFeatures) {
        w.u32(intern(b.id));
        w.u32(b.firstIndex || 0);
        w.u32(b.indexCount || 0);
        w.u32(b.skirtFirstIndex || 0);
        w.u32(b.skirtIndexCount || 0);
        w.u32(b.wallStart || 0);
        w.u32(b.wallCount || 0);
        w.f32(b.minX);
        w.f32(b.minY);
        w.f32(b.minZ);
        w.f32(b.maxX);
        w.f32(b.maxY);
        w.f32(b.maxZ);
    }

    // 2. Railway / tram way superstructure records
    w.u32(railWays.length);
    for (const rw of railWays) {
        const poly = flattenPolylineXZ(rw.polyline);
        const ptCount = Math.floor(poly.length / 2);
        const spans = rw.spans || [];
        const modeCode = RAIL_MODE_TO_CODE[rw.mode] ?? 0;
        const flags = (rw.inTunnel ? 1 : 0) | (rw.onBridge ? 2 : 0);
        const boreIndex = Number.isInteger(rw.boreIndex) ? rw.boreIndex : -1;
        w.u32(intern(rw.osmId));
        w.u32(intern(rw.ref));
        w.u8Val(modeCode);
        w.u8Val(flags);
        w.i16(boreIndex);
        w.u32(ptCount);
        w.u32(spans.length);
        w.bytes(poly.subarray(0, ptCount * 2));
        for (const sp of spans) {
            w.u32(intern(sp.kind));
            w.u32(sp.firstIndex || 0);
            w.u32(sp.indexCount || 0);
            w.u32(sp.pieceIndices || 3);
        }
    }

    // 3. Engineered tunnel bores & per-ring civil ranges
    w.u32(tunnelBores.length);
    for (const tb of tunnelBores) {
        const members = tb.members || [];
        const rings = tb.rings || [];
        w.u8Val(BORE_CAT_TO_CODE[tb.category] ?? 0);
        w.u8Val(0);
        w.i16(Number.isInteger(tb.startPortalCapIndex) ? tb.startPortalCapIndex : -1);
        w.i16(Number.isInteger(tb.endPortalCapIndex) ? tb.endPortalCapIndex : -1);
        w.i16(Number.isInteger(tb.startMouthRingIndex) ? tb.startMouthRingIndex : -1);
        w.i16(Number.isInteger(tb.endMouthRingIndex) ? tb.endMouthRingIndex : -1);
        w.u16(members.length);
        w.u32(rings.length);

        for (const m of members) {
            const poly = flattenPolylineXZ(m.polyline);
            const ptCount = Math.floor(poly.length / 2);
            w.u32(intern(m.osmId));
            w.u32(intern(m.ref));
            w.f32(m.axisFromM ?? 0);
            w.f32(m.axisToM ?? 0);
            w.u32(ptCount);
            w.bytes(poly.subarray(0, ptCount * 2));
        }

        for (const r of rings) {
            const spans = r.spans || [];
            const markers = r.markerIndices || [];
            w.f32(r.axisFromM ?? 0);
            w.f32(r.axisToM ?? 0);
            w.f32(r.cx ?? 0);
            w.f32(r.cz ?? 0);
            w.f32(r.floorY ?? 0);
            w.f32(r.crownY ?? 0);
            w.f32(r.halfWidthM ?? 0);
            w.u32(r.wallStart || 0);
            w.u32(r.wallCount || 0);
            w.u16(spans.length);
            w.u16(markers.length);
            for (const sp of spans) {
                w.u32(intern(sp.kind));
                w.u32(sp.firstIndex || 0);
                w.u32(sp.indexCount || 0);
            }
            for (const mi of markers) {
                w.u16(mi);
            }
            w.pad4();
        }
    }

    // 4. Portal mouth terrain + riser caps & headwall retirement spans
    w.u32(portalCaps.length);
    for (const cap of portalCaps) {
        const positions = cap?.positions?.length ? Float32Array.from(cap.positions) : new Float32Array(0);
        const normals = cap?.normals?.length ? Float32Array.from(cap.normals) : new Float32Array(0);
        const indices = cap?.indices?.length ? Uint32Array.from(cap.indices) : new Uint32Array(0);
        const walls = cap?.walls?.length ? Float32Array.from(cap.walls) : new Float32Array(0);
        const vertexCount = Math.floor(positions.length / 3);
        const totalIndexCount = indices.length;
        const groundIndexCount = Math.min(totalIndexCount, cap?.groundIndexCount ?? totalIndexCount);
        const wallCount = Math.floor(walls.length / 8);
        const b = computeCapBounds(positions);

        w.f32(cap?.x ?? 0);
        w.f32(cap?.z ?? 0);
        w.f32(cap?.ux ?? 0);
        w.f32(cap?.uz ?? 1);
        w.f32(cap?.floorY ?? 0);
        w.f32(cap?.clearH ?? 5.6);
        w.f32(cap?.clearHalfW ?? 3.5);
        w.u32(cap?.headwallFirstIndex || 0);
        w.u32(cap?.headwallIndexCount || 0);
        w.u32(vertexCount);
        w.u32(groundIndexCount);
        w.u32(totalIndexCount);
        w.u32(wallCount);
        w.f32(b.minX);
        w.f32(b.spanX);
        w.f32(b.minZ);
        w.f32(b.spanZ);
        w.f32(b.baseY);

        if (vertexCount > 0) {
            w.bytes(packCapPositions(positions, b.minX, b.spanX, b.minZ, b.spanZ, b.baseY));
            w.pad4();
            const packedNorms = new Int8Array(normals.length);
            for (let i = 0; i < normals.length; i += 1) packedNorms[i] = clampInt8(normals[i] * 127);
            w.bytes(packedNorms);
            w.pad4();
        }
        if (totalIndexCount > 0) {
            const packedIdx = vertexCount <= 65535
                ? Uint16Array.from(indices)
                : Uint32Array.from(indices);
            w.bytes(packedIdx);
            w.pad4();
        }
        if (wallCount > 0) {
            w.bytes(walls.subarray(0, wallCount * 8));
            w.pad4();
        }
    }

    return w.finish();
}

export function decodeBakedTileProvenance(input) {
    const bytes = input instanceof Uint8Array
        ? input
        : input instanceof ArrayBuffer
            ? new Uint8Array(input)
            : ArrayBuffer.isView(input)
                ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength)
                : null;
    if (!bytes || bytes.byteLength < 12) return null;

    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (view.getUint32(0, true) !== S3P1_MAGIC) {
        throw new Error('Invalid S3P1 provenance magic');
    }
    const version = view.getUint32(4, true);
    if (version !== S3P1_VERSION) {
        throw new Error(`Unsupported S3P1 provenance version ${version}`);
    }

    let off = 8;
    const pad4 = () => { off = align4(off); };
    const u8 = () => { const v = view.getUint8(off); off += 1; return v; };
    const i16 = () => { const v = view.getInt16(off, true); off += 2; return v; };
    const u16 = () => { const v = view.getUint16(off, true); off += 2; return v; };
    const u32 = () => { const v = view.getUint32(off, true); off += 4; return v; };
    const f32 = () => { const v = view.getFloat32(off, true); off += 4; return v; };
    const readF32Array = (count) => {
        const byteLen = count * 4;
        const copy = new Uint8Array(byteLen);
        copy.set(bytes.subarray(off, off + byteLen));
        off += byteLen;
        return new Float32Array(copy.buffer);
    };

    const strCount = u32();
    const strings = new Array(strCount);
    const decoder = new TextDecoder();
    for (let i = 0; i < strCount; i += 1) {
        const len = u16();
        strings[i] = len > 0 ? decoder.decode(bytes.subarray(off, off + len)) : '';
        off += len;
    }
    pad4();

    const str = (idx) => strings[idx] || '';

    // 1. Building features
    const bCount = u32();
    const buildingFeatures = new Array(bCount);
    for (let i = 0; i < bCount; i += 1) {
        buildingFeatures[i] = {
            id: str(u32()),
            firstIndex: u32(),
            indexCount: u32(),
            skirtFirstIndex: u32(),
            skirtIndexCount: u32(),
            wallStart: u32(),
            wallCount: u32(),
            minX: f32(),
            minY: f32(),
            minZ: f32(),
            maxX: f32(),
            maxY: f32(),
            maxZ: f32(),
        };
    }

    // 2. Railway / tram ways
    const rwCount = u32();
    const railWays = new Array(rwCount);
    for (let i = 0; i < rwCount; i += 1) {
        const osmId = str(u32());
        const ref = str(u32());
        const mode = CODE_TO_RAIL_MODE[u8()] || 'rail';
        const flags = u8();
        const boreIndex = i16();
        const ptCount = u32();
        const spanCount = u32();
        const polyline = readF32Array(ptCount * 2);
        const spans = new Array(spanCount);
        for (let s = 0; s < spanCount; s += 1) {
            spans[s] = {
                kind: str(u32()),
                firstIndex: u32(),
                indexCount: u32(),
                pieceIndices: u32(),
            };
        }
        railWays[i] = {
            osmId,
            ref,
            mode,
            inTunnel: Boolean(flags & 1),
            onBridge: Boolean(flags & 2),
            boreIndex,
            polyline,
            spans,
        };
    }

    // 3. Tunnel bores
    const tbCount = u32();
    const tunnelBores = new Array(tbCount);
    for (let i = 0; i < tbCount; i += 1) {
        const category = CODE_TO_BORE_CAT[u8()] || 'rail';
        u8(); // pad
        const startPortalCapIndex = i16();
        const endPortalCapIndex = i16();
        const startMouthRingIndex = i16();
        const endMouthRingIndex = i16();
        const memberCount = u16();
        const ringCount = u32();

        const members = new Array(memberCount);
        for (let m = 0; m < memberCount; m += 1) {
            const osmId = str(u32());
            const ref = str(u32());
            const axisFromM = f32();
            const axisToM = f32();
            const ptCount = u32();
            const polyline = readF32Array(ptCount * 2);
            members[m] = { osmId, ref, axisFromM, axisToM, polyline };
        }

        const rings = new Array(ringCount);
        for (let r = 0; r < ringCount; r += 1) {
            const axisFromM = f32();
            const axisToM = f32();
            const cx = f32();
            const cz = f32();
            const floorY = f32();
            const crownY = f32();
            const halfWidthM = f32();
            const wallStart = u32();
            const wallCount = u32();
            const spanCount = u16();
            const markerCount = u16();
            const spans = new Array(spanCount);
            for (let s = 0; s < spanCount; s += 1) {
                spans[s] = {
                    kind: str(u32()),
                    firstIndex: u32(),
                    indexCount: u32(),
                };
            }
            const markerIndices = new Uint16Array(markerCount);
            for (let mi = 0; mi < markerCount; mi += 1) {
                markerIndices[mi] = u16();
            }
            pad4();
            rings[r] = {
                axisFromM,
                axisToM,
                cx,
                cz,
                floorY,
                crownY,
                halfWidthM,
                wallStart,
                wallCount,
                spans,
                markerIndices,
            };
        }

        tunnelBores[i] = {
            category,
            startPortalCapIndex,
            endPortalCapIndex,
            startMouthRingIndex,
            endMouthRingIndex,
            members,
            rings,
        };
    }

    // 4. Portal caps
    const capCount = u32();
    const portalCaps = new Array(capCount);
    for (let i = 0; i < capCount; i += 1) {
        const x = f32();
        const z = f32();
        const ux = f32();
        const uz = f32();
        const floorY = f32();
        const clearH = f32();
        const clearHalfW = f32();
        const headwallFirstIndex = u32();
        const headwallIndexCount = u32();
        const vertexCount = u32();
        const groundIndexCount = u32();
        const totalIndexCount = u32();
        const wallCount = u32();
        const minX = f32();
        const spanX = f32();
        const minZ = f32();
        const spanZ = f32();
        const baseY = f32();

        let positions = new Float32Array(0);
        let normals = new Float32Array(0);
        if (vertexCount > 0) {
            const posBytes = bytes.subarray(off, off + vertexCount * 6);
            positions = unpackCapPositions(posBytes, vertexCount, minX, spanX, minZ, spanZ, baseY);
            off += vertexCount * 6;
            pad4();

            normals = new Float32Array(vertexCount * 3);
            const normView = new Int8Array(bytes.buffer, bytes.byteOffset + off, vertexCount * 3);
            for (let n = 0; n < normals.length; n += 1) normals[n] = normView[n] / 127;
            off += vertexCount * 3;
            pad4();
        }

        let indices = new Uint16Array(0);
        if (totalIndexCount > 0) {
            if (vertexCount <= 65535) {
                const byteLen = totalIndexCount * 2;
                const copy = new Uint8Array(byteLen);
                copy.set(bytes.subarray(off, off + byteLen));
                indices = new Uint16Array(copy.buffer);
                off += byteLen;
            } else {
                const byteLen = totalIndexCount * 4;
                const copy = new Uint8Array(byteLen);
                copy.set(bytes.subarray(off, off + byteLen));
                indices = new Uint32Array(copy.buffer);
                off += byteLen;
            }
            pad4();
        }

        let walls = new Float32Array(0);
        if (wallCount > 0) {
            walls = readF32Array(wallCount * 8);
            pad4();
        }

        portalCaps[i] = {
            x,
            z,
            ux,
            uz,
            floorY,
            clearH,
            clearHalfW,
            headwallFirstIndex,
            headwallIndexCount,
            vertexCount,
            groundIndexCount,
            totalIndexCount,
            positions,
            normals,
            indices,
            groundIndices: groundIndexCount < totalIndexCount
                ? indices.subarray(0, groundIndexCount)
                : indices,
            walls,
        };
    }

    return {
        buildingFeatures,
        railWays,
        tunnelBores,
        portalCaps,
    };
}
