// First-person cab interior lifecycle & live glass-cockpit instrumentation renderer.
// Drives the 3D dual-MFD canvas displays (ETCS circular speedometer + traction bar,
// scrolling heading compass tape, altitude, track grade, trip chainage, annunciators),
// smoothly animates the physical 3D master controller lever and windshield wipers,
// and adapts subtle interior cab lighting for tunnels and night driving.

import { camera, renderer, scene } from '../scene/setup.js';
import { createCabInterior } from '../models/vehicles/cab-interior.js';
import { compassReading } from '../core/compass.js';
import { getCurrentHour } from '../scene/sky.js';
import { getRainIntensity } from '../core/weather.js';

let group = null;
let prewarmed = false;
let leverAngle = 0;
let lastDrawKey = '';
let lastDrawMs = 0;
let wiperPhase = 0;
let lastFrameMs = 0;

function formatClock(hour) {
    if (!Number.isFinite(hour)) return '12:00';
    const totalMin = Math.floor((((hour % 24) + 24) % 24) * 60);
    const hh = String(Math.floor(totalMin / 60)).padStart(2, '0');
    const mm = String(totalMin % 60).padStart(2, '0');
    return `${hh}:${mm}`;
}

function drawRoundedRect(ctx, x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.lineTo(x + w - r, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + r);
    ctx.lineTo(x + w, y + h - r);
    ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
    ctx.lineTo(x + r, y + h);
    ctx.quadraticCurveTo(x, y + h, x, y + h - r);
    ctx.lineTo(x, y + r);
    ctx.quadraticCurveTo(x, y, x + r, y);
    ctx.closePath();
}

function drawDualMfd(canvas, data) {
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const W = canvas.width;   // 1024
    const H = canvas.height;  // 384
    const halfW = W / 2;      // 512

    const speedKmh = Math.max(0, Math.round(Number(data.speedKmh) || 0));
    const maxScale = data.isTrain ? 140 : 80;
    const limitKmh = Number.isFinite(data.speedLimitKmh) ? data.speedLimitKmh : (data.isTrain ? 100 : 50);
    const overspeed = speedKmh > limitKmh + 2;
    const throttle = Number(data.throttle) || 0;
    const headingDeg = ((Number(data.headingDeg) || 0) % 360 + 360) % 360;
    const compass = compassReading(headingDeg);
    const altM = Number.isFinite(data.altitudeM) ? data.altitudeM : 0;
    const gradePct = Number.isFinite(data.gradePct) ? data.gradePct : 0;
    const tripKm = Math.max(0, (Number(data.tripM) || 0) / 1000);
    const doorsOpen = Boolean(data.doorsOpen);
    const inTunnel = Boolean(data.inTunnel);
    const lightsOn = Boolean(data.night || inTunnel);
    const rear = Boolean(data.rear);
    const vehicleTag = data.isTrain ? 'EMU 7022' : 'TRAM CAB';
    const clockText = formatClock(getCurrentHour());

    // Clear both MFD halves with deep aviation-grade dark navy-slate backdrop
    ctx.fillStyle = '#090e15';
    ctx.fillRect(0, 0, W, H);

    // Subtle crisp border frames around both displays
    for (const ox of [0, halfW]) {
        ctx.strokeStyle = '#1d2d40';
        ctx.lineWidth = 3;
        drawRoundedRect(ctx, ox + 8, 8, halfW - 16, H - 16, 12);
        ctx.stroke();

        // Subtle header strip
        ctx.fillStyle = '#111b27';
        ctx.fillRect(ox + 10, 10, halfW - 20, 42);
        ctx.fillStyle = '#1e3248';
        ctx.fillRect(ox + 10, 52, halfW - 20, 2);
    }

    // ═══ LEFT MFD (x: 0..512): ETCS Circular Speedometer + Traction/Brake Bar ═══
    ctx.font = '700 18px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.fillStyle = '#7dd3fc';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText('ETCS · SPEED', 26, 31);
    ctx.fillStyle = overspeed ? '#ff5a5f' : '#94a3b8';
    ctx.textAlign = 'right';
    ctx.fillText(`Vmax ${Math.round(limitKmh)}`, 486, 31);

    const cx = 205;
    const cy = 222;
    const r = 132;
    const startAng = Math.PI * 0.78;
    const endAng = Math.PI * 2.22;
    const sweep = endAng - startAng;

    // Outer dial track ring
    ctx.beginPath();
    ctx.arc(cx, cy, r, startAng, endAng);
    ctx.strokeStyle = '#1c2a3a';
    ctx.lineWidth = 14;
    ctx.lineCap = 'round';
    ctx.stroke();

    // Speed-limit ceiling arc (amber-red past limit)
    const limitFrac = Math.max(0, Math.min(1, limitKmh / maxScale));
    if (limitFrac < 0.99) {
        ctx.beginPath();
        ctx.arc(cx, cy, r, startAng + sweep * limitFrac, endAng);
        ctx.strokeStyle = 'rgba(239, 68, 68, 0.42)';
        ctx.lineWidth = 14;
        ctx.lineCap = 'butt';
        ctx.stroke();
    }

    // Active speed progress arc
    const speedFrac = Math.max(0, Math.min(1, speedKmh / maxScale));
    if (speedFrac > 0.005) {
        ctx.beginPath();
        ctx.arc(cx, cy, r, startAng, startAng + sweep * speedFrac);
        ctx.strokeStyle = overspeed ? '#ff4d4f' : '#38bdf8';
        ctx.lineWidth = 14;
        ctx.lineCap = 'round';
        ctx.stroke();
    }

    // Major & minor dial ticks + crisp numbers
    const step = data.isTrain ? 20 : 10;
    const minorStep = step / 2;
    ctx.font = '700 17px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    for (let v = 0; v <= maxScale; v += minorStep) {
        const frac = v / maxScale;
        const ang = startAng + sweep * frac;
        const isMajor = (v % step) === 0;
        const rIn = isMajor ? r - 24 : r - 15;
        const rOut = r - 6;
        ctx.beginPath();
        ctx.moveTo(cx + Math.cos(ang) * rIn, cy + Math.sin(ang) * rIn);
        ctx.lineTo(cx + Math.cos(ang) * rOut, cy + Math.sin(ang) * rOut);
        ctx.strokeStyle = v > limitKmh ? '#f87171' : (isMajor ? '#e2e8f0' : '#64748b');
        ctx.lineWidth = isMajor ? 3 : 1.5;
        ctx.stroke();
        if (isMajor) {
            const tr = r - 44;
            ctx.fillStyle = v > limitKmh ? '#fca5a5' : '#cbd5e1';
            ctx.fillText(String(v), cx + Math.cos(ang) * tr, cy + Math.sin(ang) * tr);
        }
    }

    // Illuminated speedometer needle
    const needleAng = startAng + sweep * speedFrac;
    ctx.save();
    ctx.translate(cx, cy);
    ctx.rotate(needleAng);
    ctx.beginPath();
    ctx.moveTo(-18, -4);
    ctx.lineTo(r - 16, -1.5);
    ctx.lineTo(r - 16, 1.5);
    ctx.lineTo(-18, 4);
    ctx.closePath();
    ctx.fillStyle = overspeed ? '#ff3b30' : '#ff6b35';
    ctx.fill();
    ctx.restore();

    // Central digital hub cap
    ctx.beginPath();
    ctx.arc(cx, cy, 44, 0, Math.PI * 2);
    ctx.fillStyle = '#0e1722';
    ctx.fill();
    ctx.strokeStyle = '#294058';
    ctx.lineWidth = 2.5;
    ctx.stroke();

    ctx.fillStyle = overspeed ? '#ff5a5f' : '#f8fafc';
    ctx.font = '800 42px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(String(speedKmh), cx, cy - 3);
    ctx.fillStyle = '#7dd3fc';
    ctx.font = '700 14px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.fillText('km/h', cx, cy + 24);

    // Vertical Traction / Brake power bar on the right side of Left MFD
    const barX = 408;
    const barY = 92;
    const barW = 52;
    const barH = 236;
    const midY = barY + barH / 2;
    ctx.fillStyle = '#111a24';
    drawRoundedRect(ctx, barX, barY, barW, barH, 8);
    ctx.fill();
    ctx.strokeStyle = '#26384d';
    ctx.lineWidth = 2;
    ctx.stroke();

    // Center 0 line
    ctx.fillStyle = '#64748b';
    ctx.fillRect(barX - 6, midY - 1, barW + 12, 2);

    if (throttle > 0.05) {
        const fillH = (barH / 2 - 8) * Math.min(1, throttle);
        ctx.fillStyle = '#22c55e';
        drawRoundedRect(ctx, barX + 6, midY - fillH - 2, barW - 12, fillH, 5);
        ctx.fill();
    } else if (throttle < -0.05) {
        const fillH = (barH / 2 - 8) * Math.min(1, -throttle);
        ctx.fillStyle = '#f97316';
        drawRoundedRect(ctx, barX + 6, midY + 2, barW - 12, fillH, 5);
        ctx.fill();
    }
    ctx.font = '700 14px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.textAlign = 'center';
    ctx.fillStyle = '#4ade80';
    ctx.fillText('+P', barX + barW / 2, barY - 14);
    ctx.fillStyle = '#fb923c';
    ctx.fillText('-B', barX + barW / 2, barY + barH + 18);

    // ═══ RIGHT MFD (x: 512..1024): Compass Tape, Altitude, Grade, Trip & Status ═══
    const rx = halfW;
    ctx.font = '700 18px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.fillStyle = '#7dd3fc';
    ctx.textAlign = 'left';
    ctx.fillText(`${vehicleTag} · ${rear ? 'CAB R' : 'CAB F'}`, rx + 26, 31);
    ctx.fillStyle = '#e2e8f0';
    ctx.textAlign = 'right';
    ctx.fillText(clockText, rx + halfW - 26, 31);

    // Live scrolling heading compass tape
    const tapeX = rx + 24;
    const tapeY = 68;
    const tapeW = halfW - 48;
    const tapeH = 66;
    ctx.fillStyle = '#0e1722';
    drawRoundedRect(ctx, tapeX, tapeY, tapeW, tapeH, 8);
    ctx.fill();
    ctx.strokeStyle = '#22354a';
    ctx.lineWidth = 2;
    ctx.stroke();

    ctx.save();
    ctx.beginPath();
    ctx.rect(tapeX + 4, tapeY + 4, tapeW - 8, tapeH - 8);
    ctx.clip();
    const pxPerDeg = 3.2;
    const tapeCx = tapeX + tapeW / 2;
    const startDeg = Math.floor((headingDeg - 75) / 15) * 15;
    const endDeg = headingDeg + 75;
    const cardinals = { 0: 'N', 45: 'NE', 90: 'E', 135: 'SE', 180: 'S', 225: 'SW', 270: 'W', 315: 'NW' };
    ctx.font = '700 16px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    for (let deg = startDeg; deg <= endDeg; deg += 15) {
        const norm = ((deg % 360) + 360) % 360;
        const x = tapeCx + (deg - headingDeg) * pxPerDeg;
        const label = cardinals[norm];
        ctx.strokeStyle = label ? '#94a3b8' : '#475569';
        ctx.lineWidth = label ? 2 : 1.5;
        ctx.beginPath();
        ctx.moveTo(x, tapeY + tapeH - 4);
        ctx.lineTo(x, tapeY + tapeH - (label ? 18 : 11));
        ctx.stroke();
        if (label) {
            ctx.fillStyle = norm === 0 ? '#f87171' : '#e2e8f0';
            ctx.fillText(label, x, tapeY + 24);
        }
    }
    ctx.restore();

    // Centered digital heading pill overlapping compass lubber
    ctx.fillStyle = '#0c2338';
    drawRoundedRect(ctx, tapeCx - 54, tapeY + 6, 108, 34, 6);
    ctx.fill();
    ctx.strokeStyle = '#38bdf8';
    ctx.lineWidth = 2;
    ctx.stroke();
    ctx.fillStyle = '#f8fafc';
    ctx.font = '800 18px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.textAlign = 'center';
    ctx.fillText(`${compass.point} ${compass.degreeText}`, tapeCx, tapeY + 23);

    // Three telemetry instrument tiles: ALTITUDE · GRADE · TRIP
    const tileY = 152;
    const tileH = 104;
    const tileGap = 12;
    const tileW = (tapeW - tileGap * 2) / 3;
    const gradeSign = gradePct > 0.05 ? '+' : (gradePct < -0.05 ? '' : '±');
    const gradeCol = Math.abs(gradePct) < 0.3 ? '#86efac' : (gradePct > 0 ? '#38bdf8' : '#fbbf24');
    const tiles = [
        { label: 'ALTITUDE', val: `${altM.toFixed(1)} m`, col: '#a7f3d0' },
        { label: 'GRADE', val: `${gradeSign}${gradePct.toFixed(1)}%`, col: gradeCol },
        { label: 'TRIP', val: `${tripKm.toFixed(2)} km`, col: '#bae6fd' },
    ];
    for (let i = 0; i < tiles.length; i += 1) {
        const tx = tapeX + i * (tileW + tileGap);
        ctx.fillStyle = '#0e1722';
        drawRoundedRect(ctx, tx, tileY, tileW, tileH, 10);
        ctx.fill();
        ctx.strokeStyle = '#22354a';
        ctx.lineWidth = 2;
        ctx.stroke();
        ctx.fillStyle = '#7c93ac';
        ctx.font = '700 14px ui-monospace, SFMono-Regular, Menlo, monospace';
        ctx.textAlign = 'center';
        ctx.fillText(tiles[i].label, tx + tileW / 2, tileY + 28);
        ctx.fillStyle = tiles[i].col;
        ctx.font = '800 24px ui-monospace, SFMono-Regular, Menlo, monospace';
        ctx.fillText(tiles[i].val, tx + tileW / 2, tileY + 68);
    }

    // Bottom illuminated status annunciator pills (DOORS · LIGHTS · CORRIDOR)
    const pillY = 278;
    const pillH = 74;
    const pillW = (tapeW - tileGap * 2) / 3;
    const pills = [
        {
            title: 'DOORS',
            state: doorsOpen ? 'OPEN' : 'LOCKED',
            bg: doorsOpen ? '#452809' : '#0b291a',
            border: doorsOpen ? '#f59e0b' : '#22c55e',
            fg: doorsOpen ? '#fcd34d' : '#4ade80',
        },
        {
            title: 'HEADLAMP',
            state: lightsOn ? 'HIGH' : 'DAY',
            bg: lightsOn ? '#0c2744' : '#131d29',
            border: lightsOn ? '#38bdf8' : '#334155',
            fg: lightsOn ? '#7dd3fc' : '#94a3b8',
        },
        {
            title: 'SECTION',
            state: inTunnel ? 'TUNNEL' : 'OPEN',
            bg: inTunnel ? '#102a38' : '#131d29',
            border: inTunnel ? '#22d3ee' : '#334155',
            fg: inTunnel ? '#67e8f9' : '#cbd5e1',
        },
    ];
    for (let i = 0; i < pills.length; i += 1) {
        const px = tapeX + i * (pillW + tileGap);
        const p = pills[i];
        ctx.fillStyle = p.bg;
        drawRoundedRect(ctx, px, pillY, pillW, pillH, 10);
        ctx.fill();
        ctx.strokeStyle = p.border;
        ctx.lineWidth = 2;
        ctx.stroke();
        ctx.fillStyle = '#94a3b8';
        ctx.font = '700 13px ui-monospace, SFMono-Regular, Menlo, monospace';
        ctx.textAlign = 'center';
        ctx.fillText(p.title, px + pillW / 2, pillY + 23);
        ctx.fillStyle = p.fg;
        ctx.font = '800 20px ui-monospace, SFMono-Regular, Menlo, monospace';
        ctx.fillText(p.state, px + pillW / 2, pillY + 51);
    }
}

// Per-frame: place the interior at the driver's eye, align with vehicle heading & pitch,
// animate the 3D master controller lever & wipers, and redraw live MFD screens on change.
export function prewarmCabInterior() {
    if (prewarmed || !renderer || typeof renderer.compileAsync !== 'function' || !camera || !scene) return;
    prewarmed = true;
    if (!group) {
        group = createCabInterior();
    }
    const target = group;
    const wasVisible = target.visible;
    const wasParented = Boolean(target.parent);
    if (!wasParented) {
        target.visible = true;
        renderer.compileAsync(target, camera, scene)
            .catch(() => {})
            .finally(() => {
                if (group !== target) return;
                if (!target.parent) {
                    target.visible = wasVisible;
                    scene.add(target);
                }
            });
    }
}

export function updateCabInterior({
    x = 0,
    y = 0,
    z = 0,
    headingRad = 0,
    pitchRad = 0,
    visible = false,
    night = false,
    speedKmh = 0,
    speedLimitKmh = null,
    throttle = 0,
    headingDeg = null,
    altitudeM = 0,
    gradePct = 0,
    tripM = 0,
    doorsOpen = false,
    inTunnel = false,
    isTrain = false,
    rear = false,
} = {}) {
    if (!visible) {
        if (group) group.visible = false;
        return;
    }
    if (!group) {
        group = createCabInterior();
        scene.add(group);
    } else if (!group.parent) {
        scene.add(group);
    }
    group.visible = true;
    group.position.set(x, y, z);
    group.rotation.order = 'YXZ';
    group.rotation.y = -headingRad;
    group.rotation.x = Number.isFinite(pitchRad) ? pitchRad : 0;

    const nowMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const dt = lastFrameMs > 0 ? Math.min(0.1, Math.max(0.001, (nowMs - lastFrameMs) / 1000)) : 0.016;
    lastFrameMs = nowMs;

    // Smoothly animate the 3D Master Controller Lever (forward = throttle, back = brake)
    const targetLever = -Math.max(-1, Math.min(1, Number(throttle) || 0)) * 0.42;
    leverAngle += (targetLever - leverAngle) * Math.min(1, dt * 10);
    if (group.userData.leverPivot) {
        group.userData.leverPivot.rotation.x = leverAngle;
    }

    // Gentle synchronized windshield wiper sweep when raining
    const rain = getRainIntensity(Date.now());
    const wipers = group.userData.wipers;
    if (wipers && wipers.length) {
        if (rain > 0.05) {
            wiperPhase += dt * (2.6 + rain * 2.2);
            const sweep = 0.5 - 0.5 * Math.cos(wiperPhase);
            for (const w of wipers) {
                w.pivot.rotation.z = -w.side * (1.49 - sweep * 1.15);
            }
        } else {
            for (const w of wipers) {
                w.pivot.rotation.z += (-w.side * 1.49 - w.pivot.rotation.z) * Math.min(1, dt * 6);
            }
        }
    }

    // Illuminated physical switch lamps + soft cockpit fill light
    const dimEnv = Boolean(night || inTunnel);
    if (group.userData.indicatorMaterial) {
        group.userData.indicatorMaterial.emissiveIntensity = dimEnv ? 1.15 : 0.40;
    }
    if (group.userData.doorLampMaterial) {
        group.userData.doorLampMaterial.emissiveIntensity = doorsOpen ? 1.65 : (dimEnv ? 0.35 : 0.12);
    }
    if (group.userData.lightLampMaterial) {
        group.userData.lightLampMaterial.emissiveIntensity = dimEnv ? 1.45 : 0.20;
    }
    if (group.userData.bellLampMaterial) {
        group.userData.bellLampMaterial.emissiveIntensity = dimEnv ? 0.65 : 0.25;
    }
    if (group.userData.interiorGlowMaterials) {
        const glow = dimEnv ? 0.58 : 0.20;
        for (const mat of group.userData.interiorGlowMaterials) {
            mat.emissiveIntensity = glow;
        }
    }

    // Throttled live MFD redraw (~18 Hz max, skips redraw entirely when telemetry is unchanged)
    const mfdCanvas = group.userData.mfdCanvas;
    const mfdTexture = group.userData.mfdTexture;
    if (mfdCanvas && mfdTexture && (nowMs - lastDrawMs >= 55 || !lastDrawKey)) {
        const resolvedHeadingDeg = Number.isFinite(headingDeg)
            ? headingDeg
            : (((headingRad * 180) / Math.PI) % 360 + 360) % 360;
        const drawKey = [
            Math.round(Number(speedKmh) || 0),
            Math.round(Number(speedLimitKmh) || 0),
            Math.round((Number(throttle) || 0) * 10),
            Math.round(resolvedHeadingDeg),
            Math.round((Number(altitudeM) || 0) * 10),
            Math.round((Number(gradePct) || 0) * 10),
            Math.round((Number(tripM) || 0) / 10),
            doorsOpen ? 1 : 0,
            inTunnel ? 1 : 0,
            night ? 1 : 0,
            isTrain ? 1 : 0,
            rear ? 1 : 0,
            Math.floor(getCurrentHour() * 60),
        ].join('|');
        if (drawKey !== lastDrawKey) {
            lastDrawKey = drawKey;
            lastDrawMs = nowMs;
            drawDualMfd(mfdCanvas, {
                speedKmh,
                speedLimitKmh,
                throttle,
                headingDeg: resolvedHeadingDeg,
                altitudeM,
                gradePct,
                tripM,
                doorsOpen,
                inTunnel,
                night,
                isTrain,
                rear,
            });
            mfdTexture.needsUpdate = true;
        }
    }
}

export function disposeCabInterior() {
    if (!group) return;
    if (group.parent) group.parent.remove(group);
    group.traverse((child) => {
        if (child.geometry) child.geometry.dispose();
    });
    if (group.userData.mfdTexture) group.userData.mfdTexture.dispose();
    for (const mat of group.userData.ownedMaterials || []) mat.dispose();
    group = null;
    prewarmed = false;
    lastDrawKey = '';
    lastDrawMs = 0;
    leverAngle = 0;
    wiperPhase = 0;
    lastFrameMs = 0;
}
