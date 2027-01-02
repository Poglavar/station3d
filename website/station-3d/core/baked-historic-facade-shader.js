// Pure: procedural GLSL ornament and embossed relief for continental pre-war historic-core facades
// (FACADE_FLAGS.OLD_FABRIC, era == 1, uBakedStoneMix < 0.5). Zero textures, zero extra geometry,
// zero extra draw calls, and zero cost outside dense historic blocks. Each building deterministically
// picks one of six Central-European historicist styles from its seed:
//   0 Neo-Renaissance — rusticated ashlar base, corner quoins, triangular pediments, balustrades, dentil cornice
//   1 Classicism      — banded plaster base, giant-order pilasters, crisp lintels, sunken panels, entablature
//   2 Neo-Baroque     — chamfered rustication + keystones, paired fluted pilasters, arched/triangular pediments, cartouches
//   3 Secession       — granite socle, vertical fluted piers, geometric frieze under wide eaves, fluted aprons
//   4 Brick & Stucco  — limestone rusticated base, clinker-brick upper floors, bold limestone quoins & pediments
//   5 Interwar Modern — smooth travertine base, continuous horizontal window bands, sharp cantilevered cornice

export const HISTORIC_CORE_STYLES = Object.freeze([
    'neo-renaissance',
    'classicism',
    'neo-baroque',
    'secession',
    'brick-and-stucco',
    'interwar-modern',
]);

export const HISTORIC_CORE_WALL = `
// Deterministic historic-core style (0..5) per building seed.
int historicStyleOf(float seed) {
    float r = fract(seed * 0.3719 + 0.13);
    if (r < 0.26) return 0; // Neo-Renaissance
    if (r < 0.46) return 1; // Classicism
    if (r < 0.66) return 2; // Neo-Baroque
    if (r < 0.80) return 3; // Secession
    if (r < 0.90) return 4; // Brick & Stucco
    return 5;               // Interwar Modern
}

float historicHash(vec2 p) {
    vec3 q = fract(p.xyx * 0.1031);
    q += dot(q, q.yzx + 33.33);
    return fract((q.x + q.y) * q.z);
}

// Raised architectural moulding: upper sunlit bevel + crisp downward/leeward cast shadow.
void historicMoulding(inout vec3 col, vec2 p, vec2 lo, vec2 hi, vec2 px, float depth, vec3 matCol, float sunX, float vis) {
    if (p.y < lo.y - depth * 1.4 - px.y * 2.0 || p.y > hi.y + px.y * 2.0
            || p.x < lo.x - depth - px.x * 2.0 || p.x > hi.x + depth + px.x * 2.0) return;
    float body = bakedRect(p, lo, hi, px);
    vec2 sOff = vec2(-sunX * depth * 0.50, -depth * 1.15);
    float shadow = bakedRect(p - sOff, lo, hi, px + vec2(depth * 0.18)) * (1.0 - body);
    col *= 1.0 - 0.34 * shadow * vis;
    float h = max(hi.y - lo.y, 0.02);
    float topRim = bakedBand(p.y, hi.y - min(0.08, h * 0.36), hi.y, px.y) * bakedBand(p.x, lo.x, hi.x, px.x);
    float botRim = bakedBand(p.y, lo.y, lo.y + min(0.06, h * 0.26), px.y) * bakedBand(p.x, lo.x, hi.x, px.x);
    col = mix(col, matCol * (1.0 + 0.15 * topRim - 0.15 * botRim), body * vis);
}

// Triangular classical pediment with sloped raking cornice and underside shadow.
void historicTriPediment(inout vec3 col, vec2 p, float halfW, float baseY, float peakH, vec2 px, vec3 trim, float sunX, float vis) {
    float ay = p.y - baseY;
    if (ay < -0.24 || ay > peakH + 0.12 || abs(p.x) > halfW + 0.22) return;
    float roofY = peakH * (1.0 - abs(p.x) / halfW);
    float inside = smoothstep(-px.y, px.y, ay) * (1.0 - smoothstep(roofY - px.y, roofY + px.y, ay)) * step(abs(p.x), halfW);
    float rim = inside * (1.0 - smoothstep(0.055, 0.105 + px.y, min(ay, roofY - ay)));
    float shadow = bakedRect(p, vec2(-halfW - 0.04, baseY - 0.18), vec2(halfW + 0.04, baseY), px + vec2(0.03)) * (1.0 - inside);
    col *= 1.0 - 0.36 * shadow * vis;
    float slopeLight = p.x * sunX < 0.0 ? 1.12 : 0.90;
    col = mix(col, mix(trim * 0.84, trim * slopeLight * 1.08, rim), inside * vis);
}

// Segmental-arch Neo-Baroque pediment.
void historicArchPediment(inout vec3 col, vec2 p, float halfW, float baseY, float archH, vec2 px, vec3 trim, float vis) {
    float ay = p.y - baseY;
    if (ay < -0.24 || ay > archH + 0.12 || abs(p.x) > halfW + 0.22) return;
    float u = clamp(p.x / halfW, -1.0, 1.0);
    float curveY = archH * sqrt(max(0.0, 1.0 - u * u));
    float inside = smoothstep(-px.y, px.y, ay) * (1.0 - smoothstep(curveY - px.y, curveY + px.y, ay)) * step(abs(p.x), halfW);
    float rim = inside * (1.0 - smoothstep(0.055, 0.115 + px.y, min(ay, curveY - ay)));
    float shadow = bakedRect(p, vec2(-halfW - 0.04, baseY - 0.18), vec2(halfW + 0.04, baseY), px + vec2(0.03)) * (1.0 - inside);
    col *= 1.0 - 0.36 * shadow * vis;
    col = mix(col, mix(trim * 0.82, trim * 1.12, rim), inside * vis);
}

// Pale limestone/stucco trim harmonized with the building's own plaster tone.
vec3 historicTrimTone(vec3 base) {
    return mix(base * 1.24 + vec3(0.05), vec3(0.84, 0.80, 0.72), 0.52);
}

// Wall-field ornament: rusticated ground floor, corner quoins, pilasters, brick upper storeys,
// stringcourses, friezes and bracketed/dentil crown cornice.
vec3 historicWallDress(vec3 color, vec3 plain, vec3 n, float seed, float along, float height, float wallLength,
        float wallTop, float belowEave, float storey, float bayWidth, float colIdx, float bays, float x,
        vec2 pixel, float coarse) {
    if (height > wallTop + 0.08) return color;
    float broad = 1.0 - smoothstep(0.45, 1.25, coarse);
    if (broad <= 0.0) return color;
    float sharp = 1.0 - smoothstep(0.20, 0.80, coarse);
    float fine = 1.0 - smoothstep(0.06, 0.24, coarse);
    int style = historicStyleOf(seed);
    vec3 trim = historicTrimTone(plain);
    float sunX = dot(vec3(0.5582, 0.0, 0.8297), vec3(-n.z, 0.0, n.x));
    bool onGround = height < storey;
    vec3 col = color;
    float row = floor(height / storey);
    float y = height - row * storey;

    if (style == 0) {
        // Neo-Renaissance: rusticated ashlar base, corner stone quoins, piano-nobile piers, dentil cornice.
        if (onGround) {
            vec3 stone = mix(trim, plain, 0.36) * 0.92;
            float rIdx = floor(height / 0.44);
            float uBlk = along / 0.95 + mod(rIdx, 2.0) * 0.5;
            float fy = fract(height / 0.44);
            float fx = fract(uBlk);
            float hGr = 1.0 - smoothstep(0.05, 0.14 + pixel.y, min(fy, 1.0 - fy));
            float vGr = 1.0 - smoothstep(0.025, 0.07 + pixel.x, min(fx, 1.0 - fx));
            float bev = (bakedBand(fy, 0.80, 0.94, pixel.y) - bakedBand(fy, 0.06, 0.18, pixel.y)) * 0.12 * fine;
            float varB = (historicHash(vec2(floor(uBlk), rIdx + seed)) - 0.5) * 0.08 * fine;
            col = mix(col, stone * (1.0 + bev + varB) * (1.0 - 0.38 * max(hGr, vGr * 0.82) * sharp), broad);
            col = mix(col, stone * 0.72, (1.0 - smoothstep(0.65 - pixel.y, 0.65 + pixel.y, height)) * broad);
        } else {
            float edgeDist = min(along, wallLength - along);
            float qRow = floor(height / 0.46);
            float qW = mod(qRow, 2.0) < 0.5 ? 0.80 : 0.50;
            float qFy = fract(height / 0.46);
            float quoin = step(edgeDist, qW) * smoothstep(0.04, 0.10, min(qFy, 1.0 - qFy));
            col = mix(col, trim * (0.94 + 0.08 * step(0.5, qFy)), quoin * sharp * 0.90);
            if (row < 2.5) {
                float pier = bakedRect(vec2(abs(x), y), vec2(bayWidth * 0.5 - 0.22, 0.82), vec2(bayWidth * 0.5 - 0.05, storey - 0.55), pixel);
                col = mix(col, col * 0.92, pier * sharp * 0.55);
            }
        }
        historicMoulding(col, vec2(along, height), vec2(0.0, storey - 0.14), vec2(wallLength, storey + 0.12), pixel, 0.20, trim, sunX, broad);
        if (wallTop > storey * 2.5) historicMoulding(col, vec2(along, height), vec2(0.0, storey * 2.0 - 0.06), vec2(wallLength, storey * 2.0 + 0.06), pixel, 0.10, trim, sunX, sharp);
        historicMoulding(col, vec2(along, height), vec2(0.0, wallTop - 0.40), vec2(wallLength, wallTop), pixel, 0.34, trim * 1.03, sunX, broad);
        float dentil = bakedBand(belowEave, 0.42, 0.64, pixel.y) * step(0.45, fract(along * 2.6));
        col = mix(col, trim * 0.96, dentil * fine * 0.85);
        col *= 1.0 - 0.24 * bakedBand(belowEave, 0.64, 0.82, pixel.y) * sharp;
    } else if (style == 1) {
        // Classicism: smooth horizontal banded base, giant-order central pilasters, stepped entablature.
        if (onGround) {
            float ch = fract(height / 0.38);
            float groove = 1.0 - smoothstep(0.04, 0.11 + pixel.y, min(ch, 1.0 - ch));
            col = mix(col, mix(plain * 0.96, trim, 0.24) * (1.0 - 0.32 * groove * sharp), broad);
            col = mix(col, trim * 0.74, (1.0 - smoothstep(0.60 - pixel.y, 0.60 + pixel.y, height)) * broad);
        } else if (bays >= 3.5 && colIdx >= 1.0 && colIdx <= bays - 2.0) {
            float pil = bakedBand(abs(x), bayWidth * 0.5 - 0.20, bayWidth * 0.5, pixel.x);
            col = mix(col, trim * 0.98, pil * sharp * 0.80);
        }
        historicMoulding(col, vec2(along, height), vec2(0.0, storey - 0.09), vec2(wallLength, storey + 0.09), pixel, 0.14, trim, sunX, broad);
        historicMoulding(col, vec2(along, height), vec2(0.0, wallTop - 0.30), vec2(wallLength, wallTop), pixel, 0.26, trim * 1.04, sunX, broad);
        col = mix(col, trim * 0.92, bakedBand(belowEave, 0.30, 0.72, pixel.y) * sharp * 0.55);
        historicMoulding(col, vec2(along, height), vec2(0.0, wallTop - 0.84), vec2(wallLength, wallTop - 0.72), pixel, 0.10, trim, sunX, sharp);
    } else if (style == 2) {
        // Neo-Baroque: chamfered stone base, paired fluted pilasters, heavy multi-step bracketed cornice.
        if (onGround) {
            vec3 stone = mix(trim, plain, 0.28) * 0.90;
            float rIdx = floor(height / 0.48);
            float uBlk = along / 1.05 + mod(rIdx, 2.0) * 0.5;
            float fy = fract(height / 0.48);
            float fx = fract(uBlk);
            float cham = min(min(fy, 1.0 - fy), min(fx, 1.0 - fx) * 1.6);
            float groove = 1.0 - smoothstep(0.04, 0.14 + pixel.y, cham);
            col = mix(col, stone * (1.05 - 0.42 * groove * sharp), broad);
            col = mix(col, stone * 0.68, (1.0 - smoothstep(0.72 - pixel.y, 0.72 + pixel.y, height)) * broad);
        } else {
            float pxEdge = abs(x) - (bayWidth * 0.5 - 0.26);
            float pil = bakedBand(abs(x), bayWidth * 0.5 - 0.28, bayWidth * 0.5 - 0.03, pixel.x);
            float flute = 0.5 + 0.5 * sin(pxEdge * 40.0);
            col = mix(col, trim * (0.94 + 0.09 * flute * fine), pil * sharp * 0.86);
        }
        historicMoulding(col, vec2(along, height), vec2(0.0, storey - 0.16), vec2(wallLength, storey + 0.14), pixel, 0.24, trim, sunX, broad);
        if (wallTop > storey * 2.5) historicMoulding(col, vec2(along, height), vec2(0.0, storey * 2.0 - 0.08), vec2(wallLength, storey * 2.0 + 0.08), pixel, 0.13, trim, sunX, sharp);
        historicMoulding(col, vec2(along, height), vec2(0.0, wallTop - 0.46), vec2(wallLength, wallTop), pixel, 0.36, trim * 1.04, sunX, broad);
        float bracket = bakedBand(belowEave, 0.48, 0.78, pixel.y) * step(0.62, fract(along * 1.9));
        col = mix(col, trim * 0.98, bracket * sharp * 0.88);
        col *= 1.0 - 0.28 * bakedBand(belowEave, 0.78, 0.98, pixel.y) * sharp;
    } else if (style == 3) {
        // Secession: granite-toned smooth socle, tall vertical fluted piers, geometric frieze under wide eaves.
        vec3 gold = mix(vBakedAccent.rgb, vec3(0.56, 0.42, 0.14), 0.55);
        if (onGround) {
            vec3 granite = mix(plain * 0.78, vec3(0.32, 0.34, 0.32), 0.42);
            float flute = bakedBand(abs(x), bayWidth * 0.5 - 0.26, bayWidth * 0.5 - 0.05, pixel.x) * step(0.48, fract(x * 11.0));
            col = mix(col, granite * (1.0 - 0.18 * flute * fine), broad);
            col = mix(col, granite * 0.72, (1.0 - smoothstep(0.62 - pixel.y, 0.62 + pixel.y, height)) * broad);
        } else {
            float pier = bakedBand(abs(x), bayWidth * 0.5 - 0.24, bayWidth * 0.5, pixel.x);
            float triFlute = bakedBand(abs(x), bayWidth * 0.5 - 0.20, bayWidth * 0.5 - 0.05, pixel.x) * step(0.55, fract(x * 16.0));
            col = mix(col, trim * 0.96, pier * sharp * 0.74);
            col *= 1.0 - 0.20 * triFlute * fine;
        }
        historicMoulding(col, vec2(along, height), vec2(0.0, storey - 0.09), vec2(wallLength, storey + 0.08), pixel, 0.14, trim, sunX, broad);
        historicMoulding(col, vec2(along, height), vec2(0.0, wallTop - 0.34), vec2(wallLength, wallTop), pixel, 0.36, trim * 1.02, sunX, broad);
        float frieze = bakedBand(belowEave, 0.36, 0.88, pixel.y);
        float pattern = step(0.45, fract(along * 1.6)) * bakedBand(belowEave, 0.46, 0.76, pixel.y);
        col = mix(col, mix(trim, gold, 0.32), frieze * sharp * 0.82);
        col = mix(col, gold * 1.05, pattern * sharp * 0.82);
        historicMoulding(col, vec2(along, height), vec2(0.0, wallTop - 0.98), vec2(wallLength, wallTop - 0.88), pixel, 0.08, trim, sunX, sharp);
    } else if (style == 4) {
        // Brick & Stucco: limestone rusticated base, warm clinker-brick upper floors, bold limestone corner quoins.
        if (onGround) {
            float rIdx = floor(height / 0.44);
            float uBlk = along / 0.95 + mod(rIdx, 2.0) * 0.5;
            float fy = fract(height / 0.44);
            float fx = fract(uBlk);
            float groove = 1.0 - smoothstep(0.05, 0.14 + pixel.y, min(min(fy, 1.0 - fy), min(fx, 1.0 - fx) * 1.4));
            col = mix(col, trim * 0.92 * (1.0 - 0.36 * groove * sharp), broad);
            col = mix(col, trim * 0.68, (1.0 - smoothstep(0.68 - pixel.y, 0.68 + pixel.y, height)) * broad);
        } else {
            vec3 brickBase = mix(vec3(0.56, 0.28, 0.16), vec3(0.62, 0.44, 0.22), fract(seed * 7.13));
            float bRow = floor(height / 0.085);
            float bCol = along / 0.25 + mod(bRow, 2.0) * 0.5;
            float bTone = (historicHash(vec2(floor(bCol), bRow + seed * 5.0)) - 0.5) * 0.16;
            float mortar = max(1.0 - smoothstep(0.06, 0.15, min(fract(height / 0.085), 1.0 - fract(height / 0.085))),
                               1.0 - smoothstep(0.03, 0.08, min(fract(bCol), 1.0 - fract(bCol))));
            vec3 brick = mix(brickBase * (1.0 + bTone * fine), trim * 0.78, mortar * fine * 0.52);
            col = mix(col, brick, broad * 0.88);
            float edgeDist = min(along, wallLength - along);
            float qRow = floor(height / 0.44);
            float qW = mod(qRow, 2.0) < 0.5 ? 0.88 : 0.54;
            float qFy = fract(height / 0.44);
            float quoin = step(edgeDist, qW) * smoothstep(0.04, 0.10, min(qFy, 1.0 - qFy));
            col = mix(col, trim * 0.98, quoin * sharp);
        }
        historicMoulding(col, vec2(along, height), vec2(0.0, storey - 0.16), vec2(wallLength, storey + 0.14), pixel, 0.22, trim, sunX, broad);
        if (wallTop > storey * 2.5) historicMoulding(col, vec2(along, height), vec2(0.0, storey * 2.0 - 0.07), vec2(wallLength, storey * 2.0 + 0.07), pixel, 0.12, trim, sunX, sharp);
        historicMoulding(col, vec2(along, height), vec2(0.0, wallTop - 0.42), vec2(wallLength, wallTop), pixel, 0.34, trim * 1.02, sunX, broad);
        float dentil = bakedBand(belowEave, 0.44, 0.66, pixel.y) * step(0.45, fract(along * 2.8));
        col = mix(col, trim * 0.95, dentil * fine * 0.88);
    } else {
        // Interwar Modern: smooth travertine-slab base, continuous recessed horizontal window bands, sharp cornice.
        if (onGround) {
            float slab = max(1.0 - smoothstep(0.02, 0.06, min(fract(along / 1.4), 1.0 - fract(along / 1.4))),
                             1.0 - smoothstep(0.02, 0.06, min(fract(height / 0.72), 1.0 - fract(height / 0.72))));
            col = mix(col, trim * 0.92 * (1.0 - 0.18 * slab * sharp), broad);
        } else {
            float bandWin = bakedBand(y, vBakedGrid.z - 0.08, vBakedGrid.w + 0.08, pixel.y);
            col = mix(col, col * 0.84, bandWin * sharp * 0.78);
            float spandrel = bakedBand(y, 0.16, max(0.20, vBakedGrid.z - 0.22), pixel.y) * step(0.55, fract(y * 9.0));
            col *= 1.0 - 0.10 * spandrel * fine;
        }
        historicMoulding(col, vec2(along, height), vec2(0.0, storey - 0.08), vec2(wallLength, storey + 0.06), pixel, 0.16, trim, sunX, broad);
        historicMoulding(col, vec2(along, height), vec2(0.0, wallTop - 0.26), vec2(wallLength, wallTop), pixel, 0.32, trim * 1.02, sunX, broad);
    }
    return col;
}

// Per-opening ornament: window surrounds, triangular & segmental pediments, balustrade/cartouche/fluted
// aprons, sills and ground-floor keystones. Drawn before the opening glass/frame is laid over it.
vec3 historicWindowDress(vec3 near, vec3 plain, vec3 n, float seed, vec2 p, float hw, float lo, float hi,
        float row, float colIdx, float bayWidth, float storey, bool isPlainWindow, bool onGroundShop,
        vec2 pixel, float coarse) {
    float sharp = 1.0 - smoothstep(0.20, 0.80, coarse);
    if (sharp <= 0.0) return near;
    int style = historicStyleOf(seed);
    vec3 trim = historicTrimTone(plain);
    float sunX = dot(vec3(0.5582, 0.0, 0.8297), vec3(-n.z, 0.0, n.x));
    vec3 col = near;

    if (row < 0.5) {
        // Bold carved keystone above ground-floor shopfronts / portals on Historicism & Brick facades.
        if ((onGroundShop || isPlainWindow) && (style == 0 || style == 2 || style == 4) && hi + 0.32 < storey) {
            historicMoulding(col, p, vec2(-0.15, hi - 0.04), vec2(0.15, hi + 0.30), pixel, 0.13, trim * 1.05, sunX, sharp);
        }
        return col;
    }
    if (!isPlainWindow) return col;

    float maxPedW = min(hw + 0.28, bayWidth * 0.45);
    float pedRoom = storey - hi - 0.18;

    if (style == 0 || style == 4) {
        // Neo-Renaissance & Brick & Stucco: moulded casing, triangular pediment on piano nobile, straight hood above, balustrades.
        historicMoulding(col, p, vec2(-hw - 0.15, lo - 0.05), vec2(hw + 0.15, hi + 0.14), pixel, 0.08, trim, sunX, sharp);
        if (row < 1.5 && pedRoom >= 0.46) {
            historicTriPediment(col, p, maxPedW, hi + 0.16, min(0.46, pedRoom - 0.04), pixel, trim, sunX, sharp);
            if (style == 0 && lo > 0.48) {
                float apron = bakedRect(p, vec2(-hw - 0.04, 0.16), vec2(hw + 0.04, lo - 0.12), pixel);
                float spindles = step(0.45, fract(p.x * 5.2));
                col = mix(col, mix(trim * 0.72, trim * 1.02, spindles), apron * sharp * 0.85);
            }
        } else if (pedRoom >= 0.28) {
            historicMoulding(col, p, vec2(-maxPedW * 0.92, hi + 0.16), vec2(maxPedW * 0.92, hi + 0.30), pixel, 0.12, trim, sunX, sharp);
        }
        if (lo > 0.24) historicMoulding(col, p, vec2(-hw - 0.17, lo - 0.12), vec2(hw + 0.17, lo - 0.01), pixel, 0.10, trim, sunX, sharp);
    } else if (style == 1) {
        // Classicism: crisp moulded surround, clean linear lintel, sunken wall panel under sill.
        historicMoulding(col, p, vec2(-hw - 0.12, lo - 0.04), vec2(hw + 0.12, hi + 0.12), pixel, 0.06, trim, sunX, sharp);
        if (pedRoom >= 0.26) historicMoulding(col, p, vec2(-maxPedW * 0.92, hi + 0.14), vec2(maxPedW * 0.92, hi + 0.27), pixel, 0.11, trim * 1.03, sunX, sharp);
        if (lo > 0.46) {
            float panel = bakedRect(p, vec2(-hw, 0.18), vec2(hw, lo - 0.16), pixel);
            float rim = bakedRect(p, vec2(-hw - 0.05, 0.13), vec2(hw + 0.05, lo - 0.11), pixel) - panel;
            col = mix(col, col * 0.88, panel * sharp * 0.68);
            col = mix(col, trim, max(0.0, rim) * sharp * 0.72);
        }
        if (lo > 0.24) historicMoulding(col, p, vec2(-hw - 0.15, lo - 0.10), vec2(hw + 0.15, lo - 0.01), pixel, 0.08, trim, sunX, sharp);
    } else if (style == 2) {
        // Neo-Baroque: bold surround, alternating segmental-arched & triangular pediments, oval cartouche apron.
        historicMoulding(col, p, vec2(-hw - 0.17, lo - 0.06), vec2(hw + 0.17, hi + 0.16), pixel, 0.10, trim, sunX, sharp);
        if (pedRoom >= 0.44) {
            if (mod(colIdx + row, 2.0) < 0.5) historicArchPediment(col, p, maxPedW, hi + 0.17, min(0.44, pedRoom - 0.04), pixel, trim, sharp);
            else historicTriPediment(col, p, maxPedW, hi + 0.17, min(0.48, pedRoom - 0.04), pixel, trim, sunX, sharp);
        }
        if (lo > 0.48) {
            float cart = bakedRect(p, vec2(-hw * 0.80, 0.20), vec2(hw * 0.80, lo - 0.16), pixel);
            float oval = 1.0 - smoothstep(0.32, 0.42, length(vec2(p.x / max(hw * 0.62, 0.1), (p.y - (lo + 0.12) * 0.42) / 0.20)));
            col = mix(col, trim * 0.88, cart * sharp * 0.72);
            col = mix(col, trim * 1.06, oval * sharp * 0.82);
        }
        if (lo > 0.24) historicMoulding(col, p, vec2(-hw - 0.18, lo - 0.13), vec2(hw + 0.18, lo - 0.01), pixel, 0.11, trim, sunX, sharp);
    } else if (style == 3) {
        // Secession: clean surround, triple-groove apron, gold-ochre geometric motif on piano nobile.
        vec3 gold = mix(vBakedAccent.rgb, vec3(0.56, 0.42, 0.14), 0.55);
        historicMoulding(col, p, vec2(-hw - 0.11, lo - 0.04), vec2(hw + 0.11, hi + 0.10), pixel, 0.06, trim, sunX, sharp);
        if (lo > 0.46) {
            float apron = bakedRect(p, vec2(-hw * 0.72, 0.16), vec2(hw * 0.72, lo - 0.12), pixel);
            float bars = step(0.58, fract(p.x * 6.5));
            col = mix(col, mix(gold, trim, 0.35), apron * bars * sharp * 0.72);
        }
        if (row < 1.5 && pedRoom >= 0.38) {
            float tile = bakedRect(p, vec2(-0.20, hi + 0.14), vec2(0.20, hi + 0.44), pixel);
            float inner = bakedRect(p, vec2(-0.10, hi + 0.21), vec2(0.10, hi + 0.37), pixel);
            col = mix(col, gold, (tile - inner * 0.65) * sharp * 0.90);
        }
        if (lo > 0.24) historicMoulding(col, p, vec2(-hw - 0.14, lo - 0.10), vec2(hw + 0.14, lo - 0.01), pixel, 0.08, trim, sunX, sharp);
    } else {
        // Interwar Modern: crisp recessed window reveal edge & continuous sill line.
        if (lo > 0.24) historicMoulding(col, p, vec2(-hw - 0.06, lo - 0.09), vec2(hw + 0.06, lo - 0.01), pixel, 0.07, trim, sunX, sharp);
    }
    return col;
}
`;
