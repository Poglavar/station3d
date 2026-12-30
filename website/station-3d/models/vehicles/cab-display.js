// What the tram cab's displays show, drawn on 2D canvases: the readings on the desk, and
// the next stop on a sign of its own above them.
//
// Each fact appears once. The panel is about 400 screen pixels wide in the
// driver's view, so nothing is written smaller than MIN_TEXT_PX canvas pixels:
// below that it can no longer be read.
import { formatCurrencyEur } from '../../core/text.js';

export const CAB_DISPLAY_WIDTH = 1408;
export const CAB_DISPLAY_HEIGHT = 560;
export const CAB_SIGN_HEIGHT = 178;
export const MIN_TEXT_PX = 40;

const FONT = 'ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif';
const COLORS = {
    back: '#07090c', text: '#f5f7fa', soft: '#98a4b0', track: '#2a323b',
    drive: '#4cc38a', brake: '#f5a524', speed: '#5ab8ff', over: '#ff5147', limit: '#e5342b',
};
const DIAL = { x: 704, y: 300, r: 236, from: Math.PI * 0.75, sweep: Math.PI * 1.5 };

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const finite = (v, fallback) => (Number.isFinite(v) ? v : fallback);

// How large to draw it so that one canvas pixel is about one screen pixel:
// larger is blurred when it is shrunk to fit, smaller when it is stretched.
export function cabDisplayScale({ viewHeightPx, fovDeg = 60, widthM, distanceM }) {
    const focalPx = viewHeightPx / 2 / Math.tan(fovDeg * Math.PI / 360);
    const shownPx = focalPx * widthM / distanceM;
    const scale = clamp(shownPx * 1.2 / CAB_DISPLAY_WIDTH, 0.3, 1.5);
    return Number.isFinite(scale) ? Math.round(scale * 20) / 20 : 1;
}

// The numbers and states behind the picture, already in the words shown.
export function cabDisplayModel(data = {}, label = (key) => key) {
    const speed = Math.max(0, Math.round(finite(data.speedKmh, 0)));
    const limit = Math.round(finite(data.speedLimitKmh, data.isTrain ? 100 : 50));
    const throttle = clamp(finite(data.throttle, 0), -1, 1);
    const grade = finite(data.gradePct, 0);
    const hour = ((finite(data.hour, 12) % 24) + 24) % 24;
    const minutes = Math.floor(hour * 60 + 1e-6);
    const drive = throttle > 0.05 ? 'cab.power' : (throttle < -0.05 ? 'cab.braking' : 'cab.coasting');
    const gradeText = Math.abs(grade) < 0.05 ? '0.0' : `${grade > 0 ? '+' : '−'}${Math.abs(grade).toFixed(1)}`;
    return {
        speed,
        limit,
        scale: data.isTrain ? 140 : 80,
        overspeed: speed > limit + 2,
        throttle,
        drive: label(drive),
        rows: [
            [label('hud.grade'), `${gradeText} %`],
            [label('hud.altitude'), `${Math.round(finite(data.altitudeM, 0))} m`],
            [label('cab.trip'), `${(Math.max(0, finite(data.tripM, 0)) / 1000).toFixed(2)} km`],
        ],
        clock: `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`,
        doorsOpen: Boolean(data.doorsOpen),
        doors: label(data.doorsOpen ? 'hud.doorsOpen' : 'cab.doorsClosed'),
        lightsOn: Boolean(data.night || data.inTunnel),
        lights: label(data.night || data.inTunnel ? 'cab.lightsOn' : 'cab.lightsOff'),
        // Whom it carries and what they have paid, where the city keeps count.
        account: [
            ...(data.capacity ? [[label('cab.passengers'), `${Math.round(finite(data.passengers, 0))} / ${data.capacity}`]] : []),
            ...(Number.isFinite(data.balanceEur) ? [[label('cab.revenue'), formatCurrencyEur(data.balanceEur)]] : []),
        ],
    };
}

// The stop line of the console, '➡ Kamenarka · 305 m', as the sign shows it: the stop, and
// how far it is or when the tram leaves it.
export function cabSignModel(message) {
    const text = String(message || '').replace(/^[^\p{L}\p{N}]+/u, '').trim();
    const standing = String(message || '').startsWith('🛑');
    const cut = text.lastIndexOf(' · ');
    const stop = cut < 0 ? text : text.slice(0, cut);
    return {
        // 'At station: Murati': the amber colour already says that the tram stands there.
        stop: standing ? stop.replace(/^[^:]*: /, '') : stop,
        detail: cut < 0 ? '' : text.slice(cut + 3),
        standing,
    };
}

// Draws text on a middle line, smaller where it would not fit.
function writer(ctx) {
    return (value, x, y, size, color, align = 'left', weight = 500, maxWidth = Infinity) => {
        let px = Math.max(MIN_TEXT_PX, size);
        ctx.font = `${weight} ${px}px ${FONT}`;
        const wide = ctx.measureText(value).width;
        if (wide > maxWidth) {
            px = Math.max(MIN_TEXT_PX, Math.floor(px * maxWidth / wide));
            ctx.font = `${weight} ${px}px ${FONT}`;
        }
        ctx.fillStyle = color;
        ctx.textAlign = align;
        ctx.textBaseline = 'middle';
        ctx.fillText(value, x, y, Number.isFinite(maxWidth) ? maxWidth : undefined);
    };
}

export function drawCabSign(ctx, message, { scale = 1 } = {}) {
    const m = cabSignModel(message);
    const text = writer(ctx);
    ctx.setTransform(scale, 0, 0, scale, 0, 0);
    ctx.fillStyle = COLORS.back;
    ctx.fillRect(0, 0, CAB_DISPLAY_WIDTH, CAB_SIGN_HEIGHT);
    const y = CAB_SIGN_HEIGHT / 2 + 4;
    const color = m.standing ? COLORS.brake : COLORS.text;
    if (!m.detail) {
        text(m.stop, CAB_DISPLAY_WIDTH / 2, y, 112, color, 'center', 700, CAB_DISPLAY_WIDTH - 100);
        return m;
    }
    // The distance takes the room it needs, up to two fifths; the stop has the rest.
    ctx.font = `600 112px ${FONT}`;
    const detailW = Math.min((CAB_DISPLAY_WIDTH - 150) * 0.4, Math.ceil(ctx.measureText(m.detail).width));
    text(m.stop, 50, y, 112, color, 'left', 700, CAB_DISPLAY_WIDTH - 150 - detailW);
    text(m.detail, CAB_DISPLAY_WIDTH - 50, y, 112, m.standing ? COLORS.text : COLORS.speed, 'right', 600, detailW);
    return m;
}

export function drawCabDisplay(ctx, data, label, { scale = 1, compact = false } = {}) {
    const m = cabDisplayModel(data, label);
    ctx.setTransform(scale, 0, 0, scale, 0, 0);
    const text = writer(ctx);
    const arc = (r, a, b, width, color, cap = 'butt') => {
        ctx.beginPath();
        ctx.arc(DIAL.x, DIAL.y, r, a, b);
        ctx.lineWidth = width;
        ctx.lineCap = cap;
        ctx.strokeStyle = color;
        ctx.stroke();
    };
    const limitSign = (x, y, r, limit) => {
        ctx.beginPath();
        ctx.arc(x, y, r, 0, Math.PI * 2);
        ctx.fillStyle = '#ffffff';
        ctx.fill();
        ctx.lineWidth = r * 0.28;
        ctx.strokeStyle = COLORS.limit;
        ctx.stroke();
        text(String(limit), x, y + r * 0.06, r * (limit > 99 ? 0.83 : 1.07), '#11151a', 'center', 700);
    };
    const angle = (v) => DIAL.from + DIAL.sweep * clamp(v / m.scale, 0, 1);

    ctx.fillStyle = COLORS.back;
    ctx.fillRect(0, 0, CAB_DISPLAY_WIDTH, CAB_DISPLAY_HEIGHT);

    // Speed: one ring, the limit marked on it, the number in the middle.
    arc(DIAL.r, DIAL.from, DIAL.from + DIAL.sweep, 18, COLORS.track);
    if (m.speed > 0) arc(DIAL.r, DIAL.from, angle(m.speed), 18, m.overspeed ? COLORS.over : COLORS.speed);
    if (m.limit < m.scale) arc(DIAL.r, angle(m.limit) - 0.014, angle(m.limit) + 0.014, 40, m.overspeed ? COLORS.text : COLORS.limit);
    for (let v = 0; v <= m.scale; v += 10) {
        const a = angle(v);
        const main = v % 20 === 0;
        ctx.beginPath();
        ctx.moveTo(DIAL.x + Math.cos(a) * (DIAL.r - 18), DIAL.y + Math.sin(a) * (DIAL.r - 18));
        ctx.lineTo(DIAL.x + Math.cos(a) * (DIAL.r - (main ? 38 : 28)), DIAL.y + Math.sin(a) * (DIAL.r - (main ? 38 : 28)));
        ctx.lineWidth = main ? 6 : 4;
        ctx.lineCap = 'butt';
        ctx.strokeStyle = main ? COLORS.text : COLORS.soft;
        ctx.stroke();
        if (main && !compact) text(String(v), DIAL.x + Math.cos(a) * (DIAL.r - 68), DIAL.y + Math.sin(a) * (DIAL.r - 66), 40, COLORS.soft, 'center');
    }
    text(String(m.speed), DIAL.x, DIAL.y + 14, compact ? 240 : 168, m.overspeed ? COLORS.over : COLORS.text, 'center', 600);
    if (!compact) text('km/h', DIAL.x, DIAL.y + 128, 44, COLORS.soft, 'center');

    if (compact) {
        const bar = { x: 60, y: 70, w: 90, h: 420 };
        ctx.fillStyle = COLORS.track;
        ctx.fillRect(bar.x, bar.y, bar.w, bar.h);
        const half = bar.h / 2;
        ctx.fillStyle = m.throttle >= 0 ? COLORS.drive : COLORS.brake;
        ctx.fillRect(bar.x, bar.y + half - Math.max(0, m.throttle) * half, bar.w, Math.abs(m.throttle) * half);
        ctx.fillStyle = COLORS.text;
        ctx.fillRect(bar.x - 14, bar.y + half - 4, bar.w + 28, 8);
        limitSign(1190, 190, 130, m.limit);
        text(m.doors, 1190, 440, 90, m.doorsOpen ? COLORS.brake : COLORS.soft, 'center', 600, 400);
        return m;
    }

    // Left: how hard it pulls or brakes, then the track's figures.
    const L = { x: 52, w: 350 };
    text(m.drive, L.x, 74, 52, COLORS.text, 'left', 600, L.w);
    const mid = L.x + L.w / 2;
    ctx.fillStyle = COLORS.track;
    ctx.fillRect(L.x, 124, L.w, 26);
    ctx.fillStyle = m.throttle >= 0 ? COLORS.drive : COLORS.brake;
    const pull = (L.w / 2) * m.throttle;
    ctx.fillRect(Math.min(mid, mid + pull), 124, Math.abs(pull), 26);
    ctx.fillStyle = COLORS.text;
    ctx.fillRect(mid - 2, 114, 4, 46);
    m.rows.forEach(([name, value], i) => {
        const y = 262 + i * 100;
        text(name, L.x, y, 48, COLORS.soft, 'left', 500, 150);
        text(value, L.x + L.w, y, 54, COLORS.text, 'right', 600, 200);
    });

    // Right: the limit as its road sign, the clock, doors and lights, then the account.
    const R = { x: 1006, w: 350 };
    limitSign(R.x + 66, 112, 58, m.limit);
    text(m.clock, R.x + R.w, 112, 76, COLORS.text, 'right', 500);
    [
        [m.doors, m.doorsOpen ? COLORS.brake : COLORS.drive, m.doorsOpen ? COLORS.brake : COLORS.text],
        [m.lights, m.lightsOn ? COLORS.speed : COLORS.track, m.lightsOn ? COLORS.text : COLORS.soft],
    ].forEach(([value, dot, color], i) => {
        const y = 236 + i * 82;
        ctx.beginPath();
        ctx.arc(R.x + 12, y, 12, 0, Math.PI * 2);
        ctx.fillStyle = dot;
        ctx.fill();
        text(value, R.x + 44, y, 48, color, 'left', 500, R.w - 44);
    });
    m.account.forEach(([name, value], i) => {
        const y = 400 + i * 82;
        text(name, R.x, y, 48, COLORS.soft, 'left', 500, 170);
        text(value, R.x + R.w, y, 48, COLORS.text, 'right', 600, 176);
    });
    return m;
}
