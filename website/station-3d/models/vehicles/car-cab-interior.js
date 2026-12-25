// Unobtrusive first-person road-vehicle driver cockpit (steering wheel, low
// instrument binnacle, slim A-pillars, mirrors, wipers, and painted hood lip).
// Pure Three.js factory (headless Node safe, no DOM). Built in eye-relative
// vehicle coordinates: (0, 0, 0) = driver's eye, +Z = forward through
// windshield, +Y = up, +X = driver left, -X = passenger right.
// All cockpit geometry sits at z >= 0.58 m so camera.near = 0.5 m never clips.

import * as THREE from 'three';
import { compassReading } from '../../core/compass.js';

// ~1.85 turns lock-to-lock (±335°), readable without obscuring gauges
export const MAX_WHEEL_VISUAL_TURN_RAD = Math.PI * 1.85;

const TRIM_DARK = 0x1a1e24;
const DASH_CHARCOAL = 0x222831;
const COWL_MATTE = 0x151920;
const LEATHER_RIM = 0x1e2229;
const SPOKE_METAL = 0x7d8794;
const CHROME_ACCENT = 0xc5ced8;
const MIRROR_GLASS = 0x5c7285;
const WIPER_RUBBER = 0x111418;

function makeBox(w, h, d, mat) {
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), mat);
    mesh.castShadow = false;
    mesh.receiveShadow = false;
    return mesh;
}

function makeCyl(rt, rb, h, segs, mat) {
    const mesh = new THREE.Mesh(new THREE.CylinderGeometry(rt, rb, h, segs, 1), mat);
    mesh.castShadow = false;
    mesh.receiveShadow = false;
    return mesh;
}

export function carCabVehicleClass(typeOrKind) {
    const raw = typeof typeOrKind === 'string'
        ? typeOrKind
        : (typeOrKind?.kind || typeOrKind?.id || typeOrKind?.name || '');
    const key = String(raw).trim().toLowerCase();
    if (key.includes('bus') || key.includes('coach')) return 'bus';
    if (key.includes('truck') || key.includes('semi') || key.includes('tipper')
        || key.includes('van') || key.includes('ambulance') || key.includes('minibus')) {
        return 'van';
    }
    if (key.includes('suv') || key.includes('pickup') || key.includes('technical')) return 'suv';
    return 'car';
}

export function carCabDriverEyeOffset(typeOrKind) {
    const cls = carCabVehicleClass(typeOrKind);
    if (cls === 'bus') {
        return { x: 0.76, y: 2.06, z: 3.85 };
    }
    if (cls === 'van') {
        return { x: 0.45, y: 1.56, z: 0.86 };
    }
    if (cls === 'suv') {
        return { x: 0.38, y: 1.34, z: 0.14 };
    }
    return { x: 0.35, y: 1.16, z: 0.10 };
}

export function createCarCabInterior() {
    const root = new THREE.Group();
    root.name = 'CarCabInterior';

    const frameMat = new THREE.MeshStandardMaterial({
        color: TRIM_DARK,
        emissive: 0x131b26,
        emissiveIntensity: 0.16,
        roughness: 0.78,
        metalness: 0.12,
        envMapIntensity: 0.3,
    });
    const dashMat = new THREE.MeshStandardMaterial({
        color: DASH_CHARCOAL,
        emissive: 0x172230,
        emissiveIntensity: 0.18,
        roughness: 0.72,
        metalness: 0.14,
        envMapIntensity: 0.32,
    });
    const cowlMat = new THREE.MeshStandardMaterial({
        color: COWL_MATTE,
        roughness: 0.92,
        metalness: 0.04,
        envMapIntensity: 0.16,
    });
    const leatherMat = new THREE.MeshStandardMaterial({
        color: LEATHER_RIM,
        emissive: 0x121821,
        emissiveIntensity: 0.18,
        roughness: 0.58,
        metalness: 0.12,
        envMapIntensity: 0.4,
    });
    const spokeMat = new THREE.MeshStandardMaterial({
        color: SPOKE_METAL,
        emissive: 0x202b38,
        emissiveIntensity: 0.2,
        roughness: 0.36,
        metalness: 0.68,
        envMapIntensity: 0.6,
    });
    const chromeMat = new THREE.MeshStandardMaterial({
        color: CHROME_ACCENT,
        roughness: 0.22,
        metalness: 0.85,
        envMapIntensity: 0.75,
    });
    const mirrorGlassMat = new THREE.MeshStandardMaterial({
        color: MIRROR_GLASS,
        emissive: 0x1b2a38,
        emissiveIntensity: 0.25,
        roughness: 0.14,
        metalness: 0.82,
        envMapIntensity: 0.9,
    });
    const wiperMat = new THREE.MeshStandardMaterial({
        color: WIPER_RUBBER,
        roughness: 0.94,
        metalness: 0.05,
    });
    const hoodPaintMat = new THREE.MeshStandardMaterial({
        color: 0x2b578a,
        roughness: 0.36,
        metalness: 0.24,
        envMapIntensity: 0.65,
    });
    const clusterScreenMat = new THREE.MeshBasicMaterial({
        color: 0xffffff,
        toneMapped: false,
    });
    const leftSignalLampMat = new THREE.MeshBasicMaterial({
        color: 0x132b1c,
        toneMapped: false,
    });
    const rightSignalLampMat = new THREE.MeshBasicMaterial({
        color: 0x132b1c,
        toneMapped: false,
    });

    // 1. Low-profile dashboard shelf (leaves >78% of windshield completely unobstructed)
    const dashDeck = makeBox(1.76, 0.16, 0.34, dashMat);
    dashDeck.position.set(-0.24, -0.40, 0.96);
    root.add(dashDeck);

    const dashSill = makeBox(1.82, 0.045, 0.16, cowlMat);
    dashSill.position.set(-0.24, -0.315, 1.07);
    root.add(dashSill);

    // 2. Compact instrument binnacle hood & screen directly ahead of driver (x = 0)
    const binnacleGroup = new THREE.Group();
    binnacleGroup.name = 'CarCabBinnacle';
    binnacleGroup.position.set(0, -0.255, 0.87);

    const binnacleBack = makeBox(0.35, 0.135, 0.06, cowlMat);
    binnacleBack.position.set(0, 0, 0.02);
    binnacleGroup.add(binnacleBack);

    const binnacleBrow = makeBox(0.37, 0.022, 0.09, cowlMat);
    binnacleBrow.position.set(0, 0.072, -0.01);
    binnacleBrow.rotation.x = 0.14;
    binnacleGroup.add(binnacleBrow);

    const screenPlane = new THREE.Mesh(new THREE.PlaneGeometry(0.315, 0.105), clusterScreenMat);
    screenPlane.name = 'CarCabClusterScreen';
    // Face backward (-Z) toward driver's eye at (0, 0, 0)
    screenPlane.rotation.y = Math.PI;
    screenPlane.position.set(0, -0.004, -0.012);
    screenPlane.castShadow = false;
    screenPlane.receiveShadow = false;
    binnacleGroup.add(screenPlane);

    const leftJewel = makeBox(0.016, 0.010, 0.008, leftSignalLampMat);
    leftJewel.position.set(0.13, 0.052, -0.014);
    binnacleGroup.add(leftJewel);

    const rightJewel = makeBox(0.016, 0.010, 0.008, rightSignalLampMat);
    rightJewel.position.set(-0.13, 0.052, -0.014);
    binnacleGroup.add(rightJewel);

    root.add(binnacleGroup);

    // 3. Steering column + 3-spoke wheel (z = 0.68 m clears camera.near = 0.50 m cleanly)
    const columnMount = new THREE.Group();
    columnMount.name = 'CarCabSteeringMount';
    columnMount.position.set(0, -0.275, 0.68);
    // Tilt top of wheel slightly away (+Z) so driver sees cluster cleanly through upper arch
    columnMount.rotation.x = 0.36;

    const columnShroud = makeCyl(0.044, 0.052, 0.22, 14, frameMat);
    columnShroud.rotation.x = Math.PI * 0.5;
    columnShroud.position.set(0, -0.01, 0.12);
    columnMount.add(columnShroud);

    // Stalks (turn indicator left +X, wiper stalk right -X)
    const leftStalk = makeCyl(0.007, 0.009, 0.12, 8, frameMat);
    leftStalk.rotation.z = Math.PI * 0.44;
    leftStalk.position.set(0.085, 0.01, 0.055);
    columnMount.add(leftStalk);

    const rightStalk = makeCyl(0.007, 0.009, 0.12, 8, frameMat);
    rightStalk.rotation.z = -Math.PI * 0.44;
    rightStalk.position.set(-0.085, 0.01, 0.055);
    columnMount.add(rightStalk);

    const wheelSpinPivot = new THREE.Group();
    wheelSpinPivot.name = 'CarCabSteeringWheel';

    const wheelRim = new THREE.Mesh(
        new THREE.TorusGeometry(0.178, 0.0165, 12, 36),
        leatherMat,
    );
    wheelRim.castShadow = false;
    wheelRim.receiveShadow = false;
    wheelSpinPivot.add(wheelRim);

    // Top-center subtle leather stitch marker so wheel angle is effortlessly peripheral-readable
    const topMarker = new THREE.Mesh(
        new THREE.TorusGeometry(0.178, 0.0176, 10, 8, 0.14),
        chromeMat,
    );
    topMarker.rotation.z = Math.PI * 0.5 - 0.07;
    topMarker.castShadow = false;
    wheelSpinPivot.add(topMarker);

    const hubBoss = makeCyl(0.054, 0.058, 0.036, 18, leatherMat);
    hubBoss.rotation.x = Math.PI * 0.5;
    hubBoss.position.set(0, 0, -0.004);
    wheelSpinPivot.add(hubBoss);

    const hubRing = new THREE.Mesh(
        new THREE.TorusGeometry(0.030, 0.0026, 8, 20),
        chromeMat,
    );
    hubRing.position.set(0, 0, -0.023);
    hubRing.castShadow = false;
    wheelSpinPivot.add(hubRing);

    // Left (+X), right (-X), and bottom (-Y) spokes leaving top half completely open for gauges
    const leftSpoke = makeBox(0.118, 0.024, 0.016, spokeMat);
    leftSpoke.position.set(0.105, -0.018, 0.002);
    leftSpoke.rotation.z = 0.16;
    wheelSpinPivot.add(leftSpoke);

    const rightSpoke = makeBox(0.118, 0.024, 0.016, spokeMat);
    rightSpoke.position.set(-0.105, -0.018, 0.002);
    rightSpoke.rotation.z = -0.16;
    wheelSpinPivot.add(rightSpoke);

    const bottomSpoke = makeBox(0.028, 0.112, 0.016, spokeMat);
    bottomSpoke.position.set(0, -0.108, 0.003);
    wheelSpinPivot.add(bottomSpoke);

    columnMount.add(wheelSpinPivot);
    root.add(columnMount);

    // 4. Slim A-pillars & subtle header/mirrors (unobtrusive peripheral framing)
    const leftPillar = makeBox(0.054, 0.78, 0.068, frameMat);
    leftPillar.position.set(0.58, 0.04, 0.88);
    leftPillar.rotation.x = -0.46;
    leftPillar.rotation.z = 0.13;
    root.add(leftPillar);

    const rightPillar = makeBox(0.058, 0.82, 0.072, frameMat);
    rightPillar.position.set(-1.06, 0.04, 0.92);
    rightPillar.rotation.x = -0.46;
    rightPillar.rotation.z = -0.13;
    root.add(rightPillar);

    const headerStrip = makeBox(1.74, 0.048, 0.14, frameMat);
    headerStrip.position.set(-0.24, 0.39, 0.74);
    root.add(headerStrip);

    // Compact center rearview mirror (x = -0.35 m toward car centerline)
    const rearMirrorGroup = new THREE.Group();
    rearMirrorGroup.name = 'CarCabRearMirror';
    rearMirrorGroup.position.set(-0.35, 0.295, 0.76);
    rearMirrorGroup.rotation.y = 0.16;

    const mirrorStem = makeCyl(0.008, 0.008, 0.075, 8, frameMat);
    mirrorStem.position.set(0, 0.055, 0.01);
    rearMirrorGroup.add(mirrorStem);

    const mirrorShell = makeBox(0.21, 0.056, 0.022, frameMat);
    rearMirrorGroup.add(mirrorShell);

    const mirrorFace = new THREE.Mesh(new THREE.PlaneGeometry(0.196, 0.045), mirrorGlassMat);
    mirrorFace.rotation.y = Math.PI;
    mirrorFace.position.set(0, 0, -0.012);
    mirrorFace.castShadow = false;
    rearMirrorGroup.add(mirrorFace);
    root.add(rearMirrorGroup);

    // Driver left side wing mirror (x = +0.72 m outside left A-pillar)
    const leftWingGroup = new THREE.Group();
    leftWingGroup.name = 'CarCabLeftMirror';
    leftWingGroup.position.set(0.71, -0.16, 0.94);
    leftWingGroup.rotation.y = -0.24;

    const leftWingArm = makeBox(0.09, 0.024, 0.028, frameMat);
    leftWingArm.position.set(-0.06, -0.015, 0.01);
    leftWingGroup.add(leftWingArm);

    const leftWingHousing = makeBox(0.145, 0.092, 0.045, hoodPaintMat);
    leftWingGroup.add(leftWingHousing);

    const leftWingFace = new THREE.Mesh(new THREE.PlaneGeometry(0.132, 0.078), mirrorGlassMat);
    leftWingFace.rotation.y = Math.PI;
    leftWingFace.position.set(0, 0, -0.024);
    leftWingFace.castShadow = false;
    leftWingGroup.add(leftWingFace);
    root.add(leftWingGroup);

    // 5. Subtle windshield wipers resting along lower cowl
    const makeWiper = (pivotX) => {
        const pivot = new THREE.Group();
        pivot.position.set(pivotX, -0.305, 1.09);
        const arm = makeBox(0.46, 0.010, 0.012, wiperMat);
        arm.position.set(-0.22, 0.012, 0);
        arm.rotation.z = -0.05;
        pivot.add(arm);
        return pivot;
    };
    const leftWiper = makeWiper(0.32);
    const rightWiper = makeWiper(-0.24);
    root.add(leftWiper);
    root.add(rightWiper);

    // 6. Subtle painted front hood/bonnet lip visible just beyond the wipers
    const hoodGroup = new THREE.Group();
    hoodGroup.name = 'CarCabHoodLip';
    const hoodPanel = makeBox(1.56, 0.04, 0.56, hoodPaintMat);
    hoodPanel.position.set(-0.24, -0.355, 1.40);
    hoodPanel.rotation.x = 0.075;
    hoodGroup.add(hoodPanel);
    root.add(hoodGroup);

    root.userData = {
        vehicleClass: 'car',
        columnMount,
        wheelSpinPivot,
        binnacleGroup,
        leftPillar,
        rightPillar,
        headerStrip,
        rearMirrorGroup,
        leftWingGroup,
        hoodGroup,
        leftWiper,
        rightWiper,
        screenPlane,
        clusterScreenMat,
        hoodPaintMat,
        leftSignalLampMat,
        rightSignalLampMat,
        frameMat,
        dashMat,
        leatherMat,
        spokeMat,
        ownedMaterials: [
            frameMat, dashMat, cowlMat, leatherMat, spokeMat,
            chromeMat, mirrorGlassMat, wiperMat, hoodPaintMat,
            clusterScreenMat, leftSignalLampMat, rightSignalLampMat,
        ],
    };

    return root;
}

export function applyCarCabVehicleLayout(group, typeOrKind) {
    if (!group?.userData) return;
    const cls = carCabVehicleClass(typeOrKind);
    if (group.userData.vehicleClass === cls) return;
    group.userData.vehicleClass = cls;

    const {
        columnMount,
        wheelSpinPivot,
        hoodGroup,
        headerStrip,
        leftPillar,
        rightPillar,
    } = group.userData;

    if (cls === 'bus') {
        // Larger, flatter commercial bus steering wheel, taller panoramic glass, flat nose (no hood)
        columnMount.position.set(0, -0.31, 0.70);
        columnMount.rotation.x = 0.78;
        wheelSpinPivot.scale.setScalar(1.18);
        hoodGroup.visible = false;
        headerStrip.position.y = 0.52;
        leftPillar.position.x = 0.68;
        rightPillar.position.x = -1.35;
    } else if (cls === 'van') {
        columnMount.position.set(0, -0.29, 0.69);
        columnMount.rotation.x = 0.52;
        wheelSpinPivot.scale.setScalar(1.06);
        hoodGroup.visible = true;
        hoodGroup.scale.set(1.05, 1, 0.65);
        headerStrip.position.y = 0.44;
        leftPillar.position.x = 0.62;
        rightPillar.position.x = -1.14;
    } else {
        columnMount.position.set(0, -0.275, 0.68);
        columnMount.rotation.x = 0.36;
        wheelSpinPivot.scale.setScalar(1.0);
        hoodGroup.visible = true;
        hoodGroup.scale.set(1, 1, 1);
        headerStrip.position.y = cls === 'suv' ? 0.41 : 0.39;
        leftPillar.position.x = 0.58;
        rightPillar.position.x = -1.06;
    }
}

export function computeSteeringWheelRotationZ(steeringRad, maxSteerRad = 0.5) {
    const maxSteer = Math.max(0.15, Number(maxSteerRad) || 0.5);
    const steerRatio = Math.max(-1, Math.min(1, (Number(steeringRad) || 0) / maxSteer));
    // Positive Rapier steering = left turn -> negative local Z rotation moves
    // the top of the wheel (+Y) toward driver's left (+X).
    return -steerRatio * MAX_WHEEL_VISUAL_TURN_RAD;
}

function roundRect(ctx, x, y, w, h, r) {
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

function formatClock(hour) {
    if (!Number.isFinite(hour)) return '12:00';
    const totalMin = Math.floor((((hour % 24) + 24) % 24) * 60);
    const hh = String(Math.floor(totalMin / 60)).padStart(2, '0');
    const mm = String(totalMin % 60).padStart(2, '0');
    return `${hh}:${mm}`;
}

export function computeSimulatedEngineState({
    speedKmh = 0,
    gear = 'D',
    throttle = 0,
    vehicleClass = 'car',
} = {}) {
    const absKmh = Math.max(0, Number(speedKmh) || 0);
    if (gear === 'P' || gear === 'N') {
        return { gearLabel: gear, rpm: Math.round(780 + throttle * 1600), maxRpm: 6500 };
    }
    if (gear === 'R') {
        const rpm = Math.min(4200, Math.round(850 + absKmh * 95 + throttle * 650));
        return { gearLabel: 'R', rpm, maxRpm: 6500 };
    }
    const maxRpm = vehicleClass === 'bus' ? 2600 : 6500;
    const idleRpm = vehicleClass === 'bus' ? 620 : 800;
    const shiftPoints = vehicleClass === 'bus'
        ? [14, 28, 44, 62, 80]
        : [22, 42, 65, 92, 122];
    let ratioIdx = 0;
    while (ratioIdx < shiftPoints.length && absKmh > shiftPoints[ratioIdx]) {
        ratioIdx += 1;
    }
    const gearNumber = ratioIdx + 1;
    const lowKmh = ratioIdx === 0 ? 0 : shiftPoints[ratioIdx - 1] * 0.72;
    const highKmh = shiftPoints[ratioIdx] || (vehicleClass === 'bus' ? 95 : 165);
    const span = Math.max(8, highKmh - lowKmh);
    const bandFrac = Math.max(0, Math.min(1, (absKmh - lowKmh) / span));
    const rpm = Math.min(
        maxRpm,
        Math.round(idleRpm + bandFrac * (maxRpm * 0.72 - idleRpm) + throttle * (maxRpm * 0.14)),
    );
    return { gearLabel: `D${gearNumber}`, rpm, maxRpm };
}

export function drawCarInstrumentCluster(canvas, telemetry = {}) {
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const W = canvas.width;
    const H = canvas.height;

    const speedKmh = Math.max(0, Math.round(Number(telemetry.speedKmh) || 0));
    const cls = carCabVehicleClass(telemetry.vehicleKind);
    const maxSpeedKmh = cls === 'bus' ? 100 : 180;
    const gear = String(telemetry.gear || 'D');
    const throttle = Math.max(0, Math.min(1, Number(telemetry.throttle) || 0));
    const braking = Boolean(telemetry.braking);
    const handbrake = Boolean(telemetry.handbrake);
    const lightsOn = Boolean(telemetry.night);
    const blinkOn = Boolean(telemetry.blinkOn);
    const turnSignal = String(telemetry.turnSignal || 'off');
    const headingDeg = ((Number(telemetry.headingDeg) || 0) % 360 + 360) % 360;
    const compass = compassReading(headingDeg);
    const clockHour = Number.isFinite(telemetry.clockHour) ? telemetry.clockHour : 12;
    const engine = computeSimulatedEngineState({
        speedKmh,
        gear,
        throttle,
        vehicleClass: cls,
    });

    ctx.fillStyle = '#0a0f16';
    ctx.fillRect(0, 0, W, H);

    ctx.strokeStyle = '#1e2c3d';
    ctx.lineWidth = 3;
    roundRect(ctx, 6, 6, W - 12, H - 12, 16);
    ctx.stroke();

    // Left dial: RPM / Engine load arc
    const lx = 152;
    const ly = 150;
    const lr = 86;
    const arcStart = Math.PI * 0.80;
    const arcEnd = Math.PI * 2.20;
    const arcSweep = arcEnd - arcStart;

    ctx.beginPath();
    ctx.arc(lx, ly, lr, arcStart, arcEnd);
    ctx.strokeStyle = '#1a2533';
    ctx.lineWidth = 12;
    ctx.lineCap = 'round';
    ctx.stroke();

    ctx.beginPath();
    ctx.arc(lx, ly, lr, arcStart + arcSweep * 0.82, arcEnd);
    ctx.strokeStyle = 'rgba(239, 68, 68, 0.45)';
    ctx.lineWidth = 12;
    ctx.stroke();

    const rpmFrac = Math.max(0.03, Math.min(1, engine.rpm / engine.maxRpm));
    ctx.beginPath();
    ctx.arc(lx, ly, lr, arcStart, arcStart + arcSweep * rpmFrac);
    ctx.strokeStyle = rpmFrac > 0.84 ? '#f87171' : '#38bdf8';
    ctx.lineWidth = 12;
    ctx.lineCap = 'round';
    ctx.stroke();

    ctx.fillStyle = '#94a3b8';
    ctx.font = '600 15px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('RPM', lx, ly + 36);
    ctx.fillStyle = '#e2e8f0';
    ctx.font = '700 28px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.fillText((engine.rpm / 1000).toFixed(1), lx, ly - 4);
    ctx.fillStyle = '#64748b';
    ctx.font = '600 13px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.fillText('x1000', lx, ly + 18);

    // Center panel: Large digital km/h + gear pill + turn/status icons
    const cx = W * 0.5;
    ctx.font = '700 24px ui-sans-serif, system-ui, sans-serif';
    ctx.fillStyle = (turnSignal === 'left' && blinkOn) ? '#22c55e' : '#192a20';
    ctx.fillText('◀', cx - 106, 34);
    ctx.fillStyle = (turnSignal === 'right' && blinkOn) ? '#22c55e' : '#192a20';
    ctx.fillText('▶', cx + 106, 34);

    ctx.fillStyle = '#94a3b8';
    ctx.font = '600 16px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.fillText(`${compass.point} · ${formatClock(clockHour)}`, cx, 33);

    ctx.fillStyle = '#f8fafc';
    ctx.font = '700 74px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.fillText(String(speedKmh), cx, 114);
    ctx.fillStyle = '#7dd3fc';
    ctx.font = '600 16px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.fillText('km/h', cx, 158);

    ctx.fillStyle = gear === 'R' ? '#451a1a' : '#132235';
    roundRect(ctx, cx - 42, 178, 84, 42, 10);
    ctx.fill();
    ctx.strokeStyle = gear === 'R' ? '#f87171' : '#38bdf8';
    ctx.lineWidth = 2;
    ctx.stroke();
    ctx.fillStyle = gear === 'R' ? '#fecaca' : '#f0f9ff';
    ctx.font = '700 24px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.fillText(engine.gearLabel, cx, 200);

    ctx.font = '700 15px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.fillStyle = handbrake ? '#ef4444' : (braking ? '#f59e0b' : '#263241');
    ctx.fillText('(P)', cx - 78, 200);
    ctx.fillStyle = lightsOn ? '#4ade80' : '#263241';
    ctx.fillText('☼', cx + 78, 200);

    // Right dial: Analog speedometer arc
    const rx = W - 152;
    const ry = 150;
    const rr = 86;

    ctx.beginPath();
    ctx.arc(rx, ry, rr, arcStart, arcEnd);
    ctx.strokeStyle = '#1a2533';
    ctx.lineWidth = 12;
    ctx.lineCap = 'round';
    ctx.stroke();

    const cityLimitFrac = Math.min(1, 50 / maxSpeedKmh);
    const limitAng = arcStart + arcSweep * cityLimitFrac;
    ctx.beginPath();
    ctx.moveTo(rx + Math.cos(limitAng) * (rr - 16), ry + Math.sin(limitAng) * (rr - 16));
    ctx.lineTo(rx + Math.cos(limitAng) * (rr + 8), ry + Math.sin(limitAng) * (rr + 8));
    ctx.strokeStyle = '#f59e0b';
    ctx.lineWidth = 3;
    ctx.stroke();

    const speedFrac = Math.max(0, Math.min(1, speedKmh / maxSpeedKmh));
    if (speedFrac > 0.004) {
        ctx.beginPath();
        ctx.arc(rx, ry, rr, arcStart, arcStart + arcSweep * speedFrac);
        ctx.strokeStyle = speedKmh > 55 ? '#fb923c' : '#22d3ee';
        ctx.lineWidth = 12;
        ctx.lineCap = 'round';
        ctx.stroke();
    }

    const needleAng = arcStart + arcSweep * speedFrac;
    ctx.beginPath();
    ctx.moveTo(rx, ry);
    ctx.lineTo(rx + Math.cos(needleAng) * (rr - 14), ry + Math.sin(needleAng) * (rr - 14));
    ctx.strokeStyle = '#f8fafc';
    ctx.lineWidth = 3.5;
    ctx.stroke();

    ctx.beginPath();
    ctx.arc(rx, ry, 7, 0, Math.PI * 2);
    ctx.fillStyle = '#e2e8f0';
    ctx.fill();

    ctx.fillStyle = '#94a3b8';
    ctx.font = '600 14px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.fillText(`MAX ${maxSpeedKmh}`, rx, ry + 36);
}
