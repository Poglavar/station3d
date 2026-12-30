// Driver's cab of a low-floor tram, seen from the driver's eye.
//
// The desk is one moulded surface: a cross-section swept along a path that is
// straight ahead of the driver and curves back past both hands. Everything that
// sits on it (display, lever, buttons) asks that same surface where it is, so
// nothing floats above the desk or sinks into it.
//
// Local frame: the driver's eye is the origin, -z is ahead, y is up, metres.
// The camera's near plane is 0.5 m, so nothing may come closer to the eye.
// Pure Three.js factory (runs headlessly); live state is in
// `vehicles/cab-interior.js`.
import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { registerShared } from '../../core/dispose.js';
import { CAB_DISPLAY_HEIGHT, CAB_DISPLAY_WIDTH, CAB_SIGN_HEIGHT } from './cab-display.js';

const DESK_LIGHT = 0xa9adae;
const DESK_ACCENT = 0x1d4f94;
const HOOD = 0x24272b;
const LINING = 0x8f9598;
const SEAL = 0x0d0f11;

// ─── The desk surface ──────────────────────────────────────────────────────
const DESK_EDGE_Z = -0.65;      // near edge, straight ahead
const STRAIGHT_HALF = 0.27;     // half-length of the straight middle
const TURN_X = 0.42;
const TURN_Z = 0.55;
const TURN_MAX = 1.42;          // rad, how far the wings come round
const TURN_LENGTH = TURN_MAX * (TURN_X + TURN_Z) / 2;
export const DESK_HALF_LENGTH = STRAIGHT_HALF + TURN_LENGTH;

// Cross-section stations: distance out from the near edge, and height — in the
// middle (instrument hood) and on the wings (low, so the side windows stay clear).
const STATIONS = [
    { name: 'skirt', d: 0.03, y: -1.28, wd: 0.03, wy: -1.28, r: 0 },
    { name: 'edge', d: 0, y: -0.458, wd: 0, wy: -0.458, r: 0.022 },
    { name: 'panelFoot', d: 0.158, y: -0.44, wd: 0.17, wy: -0.445, r: 0.03 },
    { name: 'panelTop', d: 0.232, y: -0.246, wd: 0.235, wy: -0.405, r: 0.006 },
    { name: 'lipUnder', d: 0.196, y: -0.236, wd: 0.243, wy: -0.4, r: 0.006 },
    { name: 'lipTop', d: 0.2, y: -0.216, wd: 0.26, wy: -0.395, r: 0.009 },
    { name: 'deck', d: 0.32, y: -0.207, wd: 0.33, wy: -0.392, r: 0.05 },
    { name: 'glass', d: 0.72, y: -0.33, wd: 0.72, wy: -0.41, r: 0 },
];
const PANEL_FOOT = 2;
const PANEL_TOP = 3;
const FILLET_STEPS = 5;

const lerp = (a, b, t) => a + (b - a) * t;
const smooth = (a, b, v) => {
    const t = Math.max(0, Math.min(1, (v - a) / (b - a)));
    return t * t * (3 - 2 * t);
};

function pathAt(s) {
    const side = Math.sign(s) || 1;
    const along = Math.abs(s);
    if (along <= STRAIGHT_HALF) return { x: s, z: DESK_EDGE_Z, nx: 0, nz: -1 };
    const a = Math.min(TURN_MAX, (along - STRAIGHT_HALF) / TURN_LENGTH * TURN_MAX);
    const nx = Math.sin(a) / TURN_X;
    const nz = -Math.cos(a) / TURN_Z;
    const len = Math.hypot(nx, nz);
    return {
        x: side * (STRAIGHT_HALF + TURN_X * Math.sin(a)),
        z: DESK_EDGE_Z + TURN_Z * (1 - Math.cos(a)),
        nx: side * nx / len,
        nz: nz / len,
    };
}

// The cross-section at path position s, corners not yet rounded.
function sectionAt(s) {
    const wing = smooth(0.44, 0.72, Math.abs(s));
    return STATIONS.map((p) => ({ d: lerp(p.d, p.wd, wing), y: lerp(p.y, p.wy, wing), r: p.r }));
}

// Rounded corners: each becomes a short arc (a quadratic through the corner).
// The point count is the same for every s, so sections join into a grid.
function roundedSection(s) {
    const pts = sectionAt(s);
    const out = [];
    pts.forEach((p, i) => {
        const before = pts[i - 1];
        const after = pts[i + 1];
        if (!before || !after || !p.r) { out.push({ d: p.d, y: p.y, at: i }); return; }
        const toward = (q) => {
            const len = Math.hypot(q.d - p.d, q.y - p.y) || 1;
            const cut = Math.min(p.r, len * 0.48);
            return { d: p.d + (q.d - p.d) / len * cut, y: p.y + (q.y - p.y) / len * cut };
        };
        const a = toward(before);
        const b = toward(after);
        for (let k = 0; k <= FILLET_STEPS; k += 1) {
            const t = k / FILLET_STEPS;
            const u = 1 - t;
            out.push({
                d: u * u * a.d + 2 * u * t * p.d + t * t * b.d,
                y: u * u * a.y + 2 * u * t * p.y + t * t * b.y,
                at: i + (t - 0.5) * 0.02,
            });
        }
    });
    return out;
}

function deskPoint(s, p) {
    const path = pathAt(s);
    return new THREE.Vector3(path.x + path.nx * p.d, p.y, path.z + path.nz * p.d);
}

// Where something mounted on the desk belongs: `from`/`to` name the two
// cross-section stations, `t` how far between them. Its +z looks out of the
// surface and its +y runs up it.
export function deskMount(s, t, from = PANEL_FOOT, to = PANEL_TOP) {
    const section = sectionAt(s);
    const at = { d: lerp(section[from].d, section[to].d, t), y: lerp(section[from].y, section[to].y, t) };
    const position = deskPoint(s, at);
    const up = deskPoint(s, section[to]).sub(deskPoint(s, section[from])).normalize();
    const e = 0.004;
    const across = deskPoint(s + e, at).sub(deskPoint(s - e, at)).normalize();
    const out = new THREE.Vector3().crossVectors(across, up).normalize();
    const right = new THREE.Vector3().crossVectors(up, out);
    return { position, basis: new THREE.Matrix4().makeBasis(right, up, out).setPosition(position) };
}

function tint(geometry, hex, shade = null) {
    const color = new THREE.Color(hex);
    const position = geometry.attributes.position;
    const colors = new Float32Array(position.count * 3);
    for (let i = 0; i < position.count; i += 1) {
        const k = shade ? shade(position.getX(i), position.getY(i), position.getZ(i)) : 1;
        colors.set([color.r * k, color.g * k, color.b * k], i * 3);
    }
    geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3));
    return geometry;
}

// One strip of the desk between two station numbers, in one colour, darker
// where the hood keeps the light out.
function deskStrip(from, to, hex, shadeAt) {
    const cuts = 72;
    const rows = [];
    for (let i = 0; i <= cuts; i += 1) {
        const s = lerp(-DESK_HALF_LENGTH, DESK_HALF_LENGTH, i / cuts);
        const full = roundedSection(s);
        // The strip's own ends, so neighbouring strips share an edge exactly.
        const cut = (at) => {
            const k = full.findIndex((p) => p.at >= at);
            const b = full[Math.max(0, k)];
            const a = full[Math.max(0, k - 1)];
            const t = b.at === a.at ? 0 : (at - a.at) / (b.at - a.at);
            return { d: lerp(a.d, b.d, t), y: lerp(a.y, b.y, t), at };
        };
        rows.push([cut(from), ...full.filter((p) => p.at > from && p.at < to), cut(to)].map((p) => ({ v: deskPoint(s, p), at: p.at })));
    }
    const wide = rows[0].length;
    const position = [];
    const color = [];
    const index = [];
    const c = new THREE.Color(hex);
    rows.forEach((row, i) => row.forEach(({ v, at }, j) => {
        position.push(v.x, v.y, v.z);
        const k = shadeAt(at, Math.abs(lerp(-1, 1, i / cuts)));
        color.push(c.r * k, c.g * k, c.b * k);
        if (i && j) {
            const q = i * wide + j;
            index.push(q - wide - 1, q - 1, q, q - wide - 1, q, q - wide);
        }
    }));
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(position, 3));
    geometry.setAttribute('color', new THREE.Float32BufferAttribute(color, 3));
    geometry.setIndex(index);
    geometry.computeVertexNormals();
    return geometry;
}

// The upright face that closes the desk at the end of a wing.
function deskEnd(side) {
    const s = side * DESK_HALF_LENGTH;
    const section = roundedSection(s);
    const outline = [...section, { d: section[section.length - 1].d, y: -1.28 }];
    const flat = new THREE.ShapeGeometry(new THREE.Shape(outline.map((p) => new THREE.Vector2(p.d, p.y))));
    const p = flat.attributes.position;
    for (let i = 0; i < p.count; i += 1) {
        const v = deskPoint(s, { d: p.getX(i), y: p.getY(i) });
        p.setXYZ(i, v.x, v.y, v.z);
    }
    flat.computeVertexNormals();
    return tint(flat, HOOD);
}

// ─── Small helpers ─────────────────────────────────────────────────────────
function merged(parts, material, name) {
    const flat = parts.map((g) => {
        const out = g.index ? g.toNonIndexed() : g;
        for (const key of Object.keys(out.attributes)) {
            if (!['position', 'normal', 'color'].includes(key)) out.deleteAttribute(key);
        }
        return out;
    });
    const mesh = new THREE.Mesh(mergeGeometries(flat, false), material);
    mesh.name = name;
    return mesh;
}

const box = (w, h, d, x, y, z) => new THREE.BoxGeometry(w, h, d).translate(x, y, z);

function roundedRect(target, x0, y0, x1, y1, r) {
    target.moveTo(x0 + r, y0);
    target.lineTo(x1 - r, y0);
    target.absarc(x1 - r, y0 + r, r, -Math.PI / 2, 0, false);
    target.lineTo(x1, y1 - r);
    target.absarc(x1 - r, y1 - r, r, 0, Math.PI / 2, false);
    target.lineTo(x0 + r, y1);
    target.absarc(x0 + r, y1 - r, r, Math.PI / 2, Math.PI, false);
    target.lineTo(x0, y0 + r);
    target.absarc(x0 + r, y0 + r, r, Math.PI, Math.PI * 1.5, false);
    return target;
}

// A flat ring with rounded corners: outer rectangle minus an opening.
function frame(outer, opening, depth, bevel = 0.012) {
    const shape = roundedRect(new THREE.Shape(), ...outer);
    shape.holes.push(roundedRect(new THREE.Path(), ...opening));
    return new THREE.ExtrudeGeometry(shape, {
        depth, curveSegments: 10, bevelEnabled: bevel > 0, bevelSize: bevel, bevelThickness: bevel, bevelSegments: 3,
    });
}

const WINDSCREEN_Z = -1.3;
const WINDSCREEN_CURVE = 0.2;
// The windscreen is one curved pane: its frame bends back toward the sides.
function bendAcross(geometry) {
    const p = geometry.attributes.position;
    for (let i = 0; i < p.count; i += 1) p.setZ(i, p.getZ(i) + WINDSCREEN_CURVE * p.getX(i) ** 2);
    geometry.computeVertexNormals();
    return geometry;
}

// Button faces: white pictograms on dark caps, one atlas for the whole desk.
export const CAB_BUTTON_ICONS = Object.freeze(['fan', 'wiper', 'heat', 'light', 'pantograph', 'sand']);
const ICON_PX = 128;

function drawIcon(ctx, name) {
    const line = (...pts) => {
        ctx.beginPath();
        pts.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
        ctx.stroke();
    };
    const arc = (x, y, r, a = 0, b = Math.PI * 2) => { ctx.beginPath(); ctx.arc(x, y, r, a, b); ctx.stroke(); };
    if (name === 'fan') {
        for (let k = 0; k < 3; k += 1) {
            ctx.save(); ctx.rotate(k * Math.PI * 2 / 3);
            ctx.beginPath(); ctx.ellipse(0, -17, 8, 15, 0.35, 0, Math.PI * 2); ctx.stroke(); ctx.restore();
        }
    } else if (name === 'wiper') {
        arc(0, 26, 48, -Math.PI * 0.8, -Math.PI * 0.2); line([0, 26], [22, -14]); arc(0, 26, 3);
    } else if (name === 'heat') {
        for (const x of [-18, 0, 18]) {
            ctx.beginPath(); ctx.moveTo(x, 28); ctx.bezierCurveTo(x - 14, 10, x + 14, -8, x, -28); ctx.stroke();
        }
    } else if (name === 'light') {
        ctx.beginPath(); ctx.arc(4, 0, 22, -Math.PI / 2, Math.PI / 2); ctx.closePath(); ctx.stroke();
        for (const y of [-16, 0, 16]) line([-8, y], [-30, y + 5]);
    } else if (name === 'pantograph') {
        line([-28, -26], [28, -26]); line([0, -26], [22, 0], [0, 26]); line([-20, 26], [20, 26]);
    } else {
        line([-16, -28], [16, -28], [6, -4], [-6, -4], [-16, -28]);
        for (const [x, y] of [[0, 8], [-9, 20], [9, 20], [0, 30]]) arc(x, y, 1.6);
    }
}

function buttonAtlas() {
    if (typeof document === 'undefined') return null;
    const canvas = document.createElement('canvas');
    canvas.width = ICON_PX * CAB_BUTTON_ICONS.length;
    canvas.height = ICON_PX;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.fillStyle = '#343a41';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.lineWidth = 6;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    CAB_BUTTON_ICONS.forEach((name, i) => {
        ctx.save();
        ctx.translate((i + 0.5) * ICON_PX, ICON_PX / 2);
        ctx.strokeStyle = name === 'light' ? '#8fd0ff' : '#e8edf2';
        drawIcon(ctx, name);
        ctx.restore();
    });
    const texture = new THREE.CanvasTexture(canvas);
    texture.colorSpace = THREE.SRGBColorSpace;
    texture.anisotropy = 8;
    return texture;
}

export const CAB_DISPLAY_SIZE_M = Object.freeze({ width: 0.436, height: 0.436 * CAB_DISPLAY_HEIGHT / CAB_DISPLAY_WIDTH });

// The sign stands on the lip of the instrument hood, so it hides the hood and not the track.
const SIGN_HEIGHT_M = CAB_DISPLAY_SIZE_M.width * CAB_SIGN_HEIGHT / CAB_DISPLAY_WIDTH;
const SIGN_FOOT = { y: -0.214, z: DESK_EDGE_Z - 0.212 };
const SIGN_LEAN = 0.2;          // rad, back toward the eye's line

// A canvas shown on the desk at the size it is drawn.
function canvasScreen(width, height) {
    if (typeof document === 'undefined') return { canvas: null, texture: null };
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const texture = new THREE.CanvasTexture(canvas);
    texture.colorSpace = THREE.SRGBColorSpace;
    texture.anisotropy = 16;
    // Drawn at the size it is seen, so it needs no smaller copies.
    texture.generateMipmaps = false;
    texture.minFilter = THREE.LinearFilter;
    return { canvas, texture };
}

const screenMaterial = texture => new THREE.MeshBasicMaterial({
    color: texture ? 0xffffff : 0x0a0d11, map: texture, toneMapped: false,
});

export function createCabInterior() {
    const g = new THREE.Group();
    g.name = 'CabInterior';

    const trimMat = new THREE.MeshStandardMaterial({
        color: 0xffffff, vertexColors: true, roughness: 0.82, metalness: 0,
        emissive: 0x3c4248, emissiveIntensity: 0.2, envMapIntensity: 0.4,
    });
    const metalMat = new THREE.MeshStandardMaterial({
        color: 0xc3c9ce, roughness: 0.28, metalness: 0.75,
        emissive: 0x3c4248, emissiveIntensity: 0.2, envMapIntensity: 0.8,
    });
    const gripMat = new THREE.MeshStandardMaterial({ color: 0x16181b, roughness: 0.55, metalness: 0.05, envMapIntensity: 0.5 });
    const redMat = new THREE.MeshStandardMaterial({
        color: 0xc9241a, emissive: 0x4a0b07, emissiveIntensity: 0.4, roughness: 0.38, metalness: 0,
    });
    registerShared(trimMat, metalMat, gripMat, redMat);

    // ─── Desk ──────────────────────────────────────────────────────────────
    const middle = (away) => 1 - smooth(0.42, 0.72, away);
    const lightShade = (at, away) => lerp(1, 0.62, smooth(1.3, 1.94, at) * lerp(0.35, 1, middle(away))) * (at < 1 ? 0.45 + 0.55 * at : 1);
    const hoodShade = (at) => (at > 3.5 ? 1 : lerp(1.15, 0.6, smooth(2.2, 3.2, at)));
    const trim = [
        deskStrip(0, 1.965, DESK_LIGHT, lightShade),
        deskStrip(1.965, 1.992, DESK_ACCENT, () => 1),
        deskStrip(1.992, 7, HOOD, hoodShade),
        deskEnd(-1),
        deskEnd(1),
    ];

    // ─── Display: one glass panel straight ahead ───────────────────────────
    const { width: dw, height: dh } = CAB_DISPLAY_SIZE_M;
    const mount = deskMount(0, 0.5).basis;
    const housingShape = roundedRect(new THREE.Shape(), -dw / 2 - 0.012, -dh / 2 - 0.01, dw / 2 + 0.012, dh / 2 + 0.01, 0.014);
    trim.push(tint(new THREE.ExtrudeGeometry(housingShape, {
        depth: 0.004, curveSegments: 8, bevelEnabled: true, bevelSize: 0.003, bevelThickness: 0.003, bevelSegments: 3,
    }), SEAL).applyMatrix4(mount));

    const { canvas: displayCanvas, texture: displayTexture } = canvasScreen(CAB_DISPLAY_WIDTH, CAB_DISPLAY_HEIGHT);
    const displayMat = screenMaterial(displayTexture);
    const display = new THREE.Mesh(new THREE.PlaneGeometry(dw, dh).translate(0, 0, 0.0085).applyMatrix4(mount), displayMat);
    display.name = 'CabDisplay';
    g.add(display);

    // ─── The next stop, on a sign of its own above it ──────────────────────
    const { canvas: signCanvas, texture: signTexture } = canvasScreen(CAB_DISPLAY_WIDTH, CAB_SIGN_HEIGHT);
    const signMat = screenMaterial(signTexture);
    const sign = new THREE.Group();
    sign.name = 'CabStopSign';
    sign.position.set(0, SIGN_FOOT.y, SIGN_FOOT.z);
    sign.rotation.x = -SIGN_LEAN;
    const signShape = roundedRect(new THREE.Shape(), -dw / 2 - 0.007, -0.004, dw / 2 + 0.007, SIGN_HEIGHT_M + 0.007, 0.008);
    sign.add(
        merged([tint(new THREE.ExtrudeGeometry(signShape, {
            depth: 0.012, curveSegments: 6, bevelEnabled: true, bevelSize: 0.002, bevelThickness: 0.002, bevelSegments: 2,
        }).translate(0, 0, -0.014), SEAL)], trimMat, 'CabStopSignCase'),
        new THREE.Mesh(new THREE.PlaneGeometry(dw, SIGN_HEIGHT_M).translate(0, SIGN_HEIGHT_M / 2 + 0.0015, 0.0012), signMat),
    );
    sign.visible = false;
    g.add(sign);

    // ─── Left hand: drive and brake lever ──────────────────────────────────
    const metal = [];
    const leverAt = deskMount(-0.35, 0.66, 1, PANEL_FOOT);
    const plate = roundedRect(new THREE.Shape(), -0.042, -0.062, 0.042, 0.062, 0.03);
    trim.push(tint(new THREE.ExtrudeGeometry(plate, {
        depth: 0.004, curveSegments: 8, bevelEnabled: true, bevelSize: 0.002, bevelThickness: 0.002, bevelSegments: 2,
    }), HOOD).applyMatrix4(leverAt.basis));
    for (const [along, wide] of [[-0.046, 0.02], [-0.023, 0.01], [0, 0.026], [0.023, 0.01], [0.046, 0.02]]) {
        metal.push(box(wide, 0.0022, 0.002, 0.018 + wide / 2, along, 0.0068).applyMatrix4(leverAt.basis));
    }
    const leverPivot = new THREE.Group();
    leverPivot.name = 'CabMasterController';
    leverPivot.position.copy(leverAt.position);
    const lathe = (pts, mat) => new THREE.Mesh(new THREE.LatheGeometry(pts.map(([r, y]) => new THREE.Vector2(r, y)), 28), mat);
    leverPivot.add(
        lathe([[0.03, 0.004], [0.027, 0.012], [0.029, 0.016], [0.021, 0.024], [0.023, 0.028], [0.012, 0.038], [0, 0.038]], gripMat),
        lathe([[0.0065, 0.03], [0.0065, 0.078], [0.013, 0.08], [0.013, 0.084], [0, 0.084]], metalMat),
        lathe([[0, 0.082], [0.012, 0.083], [0.0165, 0.094], [0.0185, 0.112], [0.022, 0.134], [0.0225, 0.146], [0.0185, 0.158], [0.01, 0.163], [0, 0.1635]], gripMat),
        lathe([[0.0098, 0.1625], [0.0095, 0.1665], [0.006, 0.168], [0, 0.168]], redMat),
    );
    g.add(leverPivot);

    // ─── Right hand: two rows of round buttons and the emergency stop ──────
    const atlas = buttonAtlas();
    const capMat = new THREE.MeshStandardMaterial({
        color: atlas ? 0xffffff : 0x343a41, map: atlas, emissive: 0xffffff, emissiveMap: atlas,
        emissiveIntensity: atlas ? 0.35 : 0, roughness: 0.45, metalness: 0,
    });
    const caps = [];
    CAB_BUTTON_ICONS.forEach((icon, i) => {
        const at = deskMount(0.305 + (i % 3) * 0.054, i < 3 ? 0.68 : 0.32).basis;
        metal.push(new THREE.TorusGeometry(0.0178, 0.0022, 10, 32).translate(0, 0, 0.0015).applyMatrix4(at));
        trim.push(tint(new THREE.CylinderGeometry(0.0142, 0.0158, 0.008, 32, 1, true).rotateX(Math.PI / 2).translate(0, 0, 0.003), 0x4a5158).applyMatrix4(at));
        const cap = new THREE.CircleGeometry(0.0143, 32).translate(0, 0, 0.007);
        const uv = cap.attributes.uv;
        for (let k = 0; k < uv.count; k += 1) uv.setX(k, (i + uv.getX(k)) / CAB_BUTTON_ICONS.length);
        caps.push(cap.applyMatrix4(at));
    });
    const capMesh = new THREE.Mesh(mergeGeometries(caps, false), capMat);
    capMesh.name = 'CabButtons';
    g.add(capMesh);

    const stopAt = deskMount(0.36, 0.72, 1, PANEL_FOOT);
    const collar = new THREE.CylinderGeometry(0.03, 0.033, 0.01, 30).rotateX(Math.PI / 2).translate(0, 0, 0.005);
    trim.push(tint(collar, 0xe2ab12).applyMatrix4(stopAt.basis));
    const stop = lathe([[0.011, 0.008], [0.011, 0.018], [0.0225, 0.02], [0.024, 0.027], [0.0195, 0.034], [0, 0.0365]], redMat);
    stop.geometry.rotateX(Math.PI / 2).applyMatrix4(stopAt.basis);
    g.add(stop);

    // ─── Cab body: one curved windscreen, side windows, roof, back wall ────
    const windscreen = [-1.0, -0.62, 1.0, 0.56, 0.17];
    trim.push(tint(bendAcross(frame([-1.3, -1.35, 1.3, 0.86, 0.05], windscreen, 0.1).translate(0, 0, WINDSCREEN_Z)), LINING,
        (x, y) => 0.72 + 0.28 * smooth(-0.4, 0.5, y)));
    trim.push(tint(bendAcross(frame([-1.004, -0.624, 1.004, 0.564, 0.172], [-0.972, -0.6, 0.972, 0.534, 0.15], 0.05, 0.004)
        .translate(0, 0, WINDSCREEN_Z + 0.02)), SEAL));
    for (const side of [-1, 1]) {
        const wall = frame([-1.3, -1.35, 1.12, 0.86, 0.02], [-0.42, -0.36, 0.86, 0.52, 0.12], 0.05)
            .rotateY(Math.PI / 2).translate(side > 0 ? 1.13 : -1.18, 0, 0);
        const seal = frame([-0.424, -0.364, 0.864, 0.524, 0.122], [-0.4, -0.34, 0.84, 0.5, 0.104], 0.03, 0.003)
            .rotateY(Math.PI / 2).translate(side > 0 ? 1.12 : -1.15, 0, 0);
        trim.push(tint(wall, LINING, (x, y) => 0.6 + 0.34 * smooth(-0.6, 0.6, y)), tint(seal, SEAL));
    }
    trim.push(
        tint(box(2.5, 0.05, 2.6, 0, 0.78, 0), 0xb4b8ba),
        // The rolled-up sun blind.
        tint(new THREE.CylinderGeometry(0.03, 0.03, 1.72, 18).rotateZ(Math.PI / 2).translate(0, 0.6, -1.08), 0x3a3e43),
        tint(box(2.5, 0.05, 2.6, 0, -1.3, 0), 0x2b2e31),
        tint(frame([-1.2, -1.35, 1.2, 0.86, 0.02], [-0.8, -0.3, 0.8, 0.5, 0.06], 0.05).translate(0, 0, 1.2), LINING, () => 0.8),
        // Dark glass toward the passengers.
        tint(box(1.7, 0.9, 0.02, 0, 0.1, 1.23), 0x14181c),
        tint(box(0.5, 0.12, 0.5, 0, -0.84, 0.28), 0x23262a),
        tint(box(0.48, 0.66, 0.1, 0, -0.5, 0.6), 0x23262a),
    );
    const trimMesh = merged(trim, trimMat, 'CabTrim');
    trimMat.side = THREE.DoubleSide;
    g.add(trimMesh, merged(metal, metalMat, 'CabMetal'));

    // One wiper, parked flat behind the hood until it rains.
    const wiperPivot = new THREE.Group();
    wiperPivot.position.set(0, -0.37, WINDSCREEN_Z - 0.06);
    const wiperParts = [box(0.014, 0.5, 0.01, 0, 0.25, 0), box(0.03, 0.05, 0.014, 0.004, 0.5, 0), box(0.009, 0.6, 0.016, 0.012, 0.52, 0.004)];
    wiperPivot.add(merged(wiperParts, gripMat, 'CabWiper'));
    wiperPivot.rotation.z = CAB_WIPER_PARKED;
    g.add(wiperPivot);

    for (const mesh of g.children) {
        mesh.castShadow = false;
        mesh.receiveShadow = false;
    }
    // No light of its own: a light added mid-ride recompiles every shader in
    // the scene. A little self-light on the trim keeps it readable at night.
    g.visible = false;
    Object.assign(g.userData, {
        displayCanvas, displayTexture, sign, signCanvas, signTexture, leverPivot, wiperPivot,
        glowMaterials: [trimMat, metalMat],
        buttonMaterial: capMat,
        ownedMaterials: [displayMat, signMat, capMat],
        ownedTextures: [displayTexture, signTexture, atlas].filter(Boolean),
    });
    return g;
}

// From the driver's eye to the middle of the display.
export const CAB_DISPLAY_DISTANCE_M = deskMount(0, 0.5).position.length();
export const CAB_WIPER_PARKED = 1.54;
export const CAB_WIPER_SWEPT = -1.15;
