// The glass mask and triangle attributes are fixed for the life of a tile.
// A single shared uniform animates every room, including streamed-in materials.
const profiles = Object.freeze({ residential: 1, office: 2, hotel: 3, public: 4, monument: 5 });
export const roomLevels = { value: new Float32Array(4) };
let lastMinute = -1;

// Art direction, not occupancy statistics. Interpolate through midnight to
// avoid a city-wide switch as the clock or a time slider crosses an hour.
const schedule = [
    // hour, homes, offices, hotels, public
    [0, 0.26, 0.08, 0.45, 0.12],
    [3, 0.08, 0.04, 0.22, 0.07],
    [5, 0.11, 0.08, 0.23, 0.11],
    [7, 0.40, 0.38, 0.50, 0.40],
    [16, 0.38, 0.68, 0.37, 0.56],
    [18, 0.55, 0.50, 0.48, 0.45],
    [20, 0.68, 0.30, 0.62, 0.31],
    [22, 0.52, 0.17, 0.68, 0.21],
    [24, 0.26, 0.08, 0.45, 0.12],
];

export function updateRoomLevels(night, hour = 21) {
    const clock = Number.isFinite(hour) ? (hour % 24 + 24) % 24 : 21;
    const minute = night ? Math.floor(clock * 60 + 1e-8) : -1;
    if (minute === lastMinute) return;
    lastMinute = minute;
    if (!night) return roomLevels.value.fill(0);
    const time = minute / 60;
    const i = schedule.findIndex(row => row[0] > time);
    const a = schedule[i - 1], b = schedule[i];
    const t = (time - a[0]) / (b[0] - a[0]);
    for (let k = 1; k <= 4; k++) roomLevels.value[k - 1] = a[k] + t * (b[k] - a[k]);
}

export function glassProfile(material) {
    if (material.kind !== 'glass' || material.texture || material.emissive) return 0;
    const profile = Object.hasOwn(profiles, material.window_use) ? profiles[material.window_use] : 1;
    if (material.window_layout === 'accent') return 7;
    return material.window_layout === 'curtain' ? 20 + profile : profile;
}

// A pane is commonly two triangles sharing opposite corners. Both answer
// from the bounds, never the triangle index, tile key or render origin.
// Nearby panes share a room, with a different phase on each storey.
export function writePane(uv, points, i, normalY, profile, originX, originZ) {
    const off = i / 3 * 2;
    if (profile === 7) {
        // Explicit decorative glazing is one softly illuminated surface,
        // even when curved and tessellated into small triangles.
        uv[off + 1] = uv[off + 3] = uv[off + 5] = profile;
        return;
    }
    if (Math.abs(normalY) > 0.25) return;
    const bottom = Math.min(points[i + 1], points[i + 4], points[i + 7]);
    const top = Math.max(points[i + 1], points[i + 4], points[i + 7]);
    const height = top - bottom;
    const left = Math.min(points[i], points[i + 3], points[i + 6]);
    const right = Math.max(points[i], points[i + 3], points[i + 6]);
    const near = Math.min(points[i + 2], points[i + 5], points[i + 8]);
    const far = Math.max(points[i + 2], points[i + 5], points[i + 8]);
    const widthSq = (right - left) ** 2 + (far - near) ** 2;
    // Some models supply a whole facade or ribbon as a single glass
    // rectangle, without a layout hint. Treat it as rooms, keeping narrow
    // fins, low rails, decorative glass and monument glazing out of the grid.
    if (profile >= 1 && profile <= 4 && (widthSq > 81 || (height >= 8 && widthSq >= 3.2 ** 2))) {
        profile += 20;
    }
    if (profile > 20) {
        if (height < 1.5 || widthSq < 0.25) return;
        // Interpolate distance along the dominant facade axis. Keep the
        // origin small for float precision and use the same phase on both
        // triangles of each panel, even across a session re-anchor.
        const axis = right - left >= far - near ? 0 : 2;
        const origin = (axis ? originZ : originX) % (3.2 * 128);
        for (let k = 0; k < 3; k++) {
            uv[off + k * 2] = (points[i + k * 3 + axis] + origin) / 3.2;
            uv[off + k * 2 + 1] = profile;
        }
        return;
    }
    // Leave rails, skylights and glass fins reflective.
    if (height < 0.9 || height > 5.5 || widthSq < 0.12 || widthSq > 81) return;
    const floor = Math.floor((bottom + top) / 6);
    const x = Math.floor((originX + (left + right) / 2 + floor * 1.37) / 4.2);
    const z = Math.floor((originZ + (near + far) / 2 - floor * 0.93) / 4.2);
    let h = Math.imul(x, 73856093) ^ Math.imul(z, 19349663) ^ Math.imul(floor, 83492791);
    h = Math.imul(h ^ (h >>> 16), 0x45d9f3b);
    const rank = ((h ^ (h >>> 16)) >>> 0) / 4294967296;
    // Full-height street glazing reads as a lobby or shopfront.
    const type = bottom < 0.65 && height > 1.95 && profile !== 5 ? 6 : profile;
    for (let j = off; j < off + 6; j += 2) {
        uv[j] = rank;
        uv[j + 1] = type;
    }
}

// Mark the highest storey in a tall office or hotel glass part. The
// underlying room schedule still controls the windows behind the accent.
export function* markCrownSteps(uv, points, profile, top) {
    if ((profile !== 2 && profile !== 3) || top < 22) return;
    for (let i = 0; i < points.length; i += 9) {
        if (i && i % (128 * 9) === 0) yield 'landmark-crown';
        const k = i / 3 * 2 + 1;
        if (uv[k] !== profile) continue;
        if (Math.max(points[i + 1], points[i + 4], points[i + 7]) >= top - 0.35) {
            uv[k] = uv[k + 2] = uv[k + 4] = profile + 10;
        }
    }
}

export function filterSpecularHighlights(shader) {
    shader.fragmentShader = shader.fragmentShader.replace('#include <roughnessmap_fragment>', `
        #include <roughnessmap_fragment>
        // Broaden glints on subpixel rails and mullions as they recede.
        roughnessFactor = max(roughnessFactor, 0.36 * smoothstep(225., 22500., dot(vViewPosition, vViewPosition)));
    `);
}

export function applyPaneLighting(shader) {
    shader.uniforms.uRooms = roomLevels;
    const varyings = 'varying vec2 vRoom;\nvarying float vRoomHeight;\n';
    shader.vertexShader = varyings + shader.vertexShader.replace(
        '#include <begin_vertex>', '#include <begin_vertex>\nvRoom = uv; vRoomHeight = position.y;');
    shader.fragmentShader = varyings + 'uniform vec4 uRooms;\n' + shader.fragmentShader.replace(
        '#include <emissivemap_fragment>', `
        #include <emissivemap_fragment>
        if (vRoom.y > 0.5 && uRooms.x > 0.0) {
            bool curtain = vRoom.y > 20.0;
            bool crown = !curtain && vRoom.y > 10.0;
            float kind = curtain ? vRoom.y - 20.0 : crown ? vRoom.y - 10.0 : vRoom.y;
            float rank = vRoom.x;
            float coverage = 1.0;
            if (curtain) {
                vec2 cell = vec2(vRoom.x, vRoomHeight / 3.15);
                vec2 index = mod(floor(cell), 128.0);
                rank = fract(52.982 * fract(dot(index, vec2(0.06711, 0.005838))));
                vec2 edge = abs(fract(cell) - 0.5);
                vec2 aa = max(fwidth(cell) * 0.5, vec2(0.003));
                vec2 pane = 1.0 - smoothstep(vec2(0.455, 0.34) - aa, vec2(0.455, 0.34) + aa, edge);
                coverage = pane.x * pane.y;
                if (vRoomHeight < 3.15) kind = 6.0;
            }
            float occupancy = kind < 1.5 ? uRooms.x : kind < 2.5 ? uRooms.y :
                kind < 3.5 ? uRooms.z : kind < 4.5 ? uRooms.w : kind > 5.5 && kind < 6.5 ? 0.78 : 1.0;
            float on = coverage * smoothstep(rank - 0.045, rank + 0.045, occupancy);
            vec3 tint = (kind > 1.5 && kind < 2.5) || (kind > 3.5 && kind < 4.5)
                ? vec3(0.74, 0.84, 1.0) : vec3(1.0, 0.64, 0.31);
            float strength = kind > 6.5 ? 0.16 : kind > 5.5 ? 0.38 + uRooms.w : kind > 4.5 ? 0.15 : 0.78;
            if (crown) totalEmissiveRadiance += vec3(0.13, 0.095, 0.055);
            totalEmissiveRadiance += tint * on * strength * (0.72 + 0.38 * fract(rank * 23.0));
        }`);
}

// The channels in a fitted mask are late, evening and street windows.
// Filtering and mipmaps therefore blend radiance rather than random seeds.
export function applyFacadeLighting(shader, office) {
    shader.uniforms ??= {};
    shader.uniforms.uRooms = roomLevels;
    shader.fragmentShader = 'uniform vec4 uRooms;\n' + shader.fragmentShader.replace(
        '#include <lights_physical_fragment>', `
        #ifdef USE_EMISSIVEMAP
            vec3 rooms = totalEmissiveRadiance;
            float occupancy = ${office ? 'uRooms.y' : 'uRooms.x'};
            float late = smoothstep(0.0, 0.20, occupancy);
            float evening = smoothstep(0.10, 0.58, occupancy);
            vec3 tint = ${office ? 'vec3(0.72, 0.84, 1.0)' : 'vec3(1.0, 0.62, 0.29)'};
            totalEmissiveRadiance = tint * (rooms.r * late + rooms.g * evening)
                + vec3(1.0, 0.72, 0.43) * rooms.b * (0.35 + uRooms.w);
        #endif
        #include <lights_physical_fragment>`);
}
