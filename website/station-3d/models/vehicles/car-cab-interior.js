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
const HEADLINER_TONE = 0x262c34;
const FLOOR_DARK = 0x11151b;
const LEATHER_RIM = 0x1e2229;
const SPOKE_METAL = 0x7d8794;
const CHROME_ACCENT = 0xc5ced8;
const MIRROR_GLASS = 0x5c7285;
const WIPER_RUBBER = 0x111418;

const UP_AXIS = new THREE.Vector3(0, 1, 0);

const CAB_LAYOUT_SPECS = Object.freeze({
    car: Object.freeze({
        leftX: 0.60,
        rightX: -1.10,
        headerY: 0.40,
        headerZ: 0.78,
        roofY: 0.60,
        dashTopY: -0.295,
        dashFrontZ: 1.08,
        sillY: -0.295,
        floorY: -1.08,
        rearZ: -0.78,
        wheelPos: [0, -0.265, 0.68],
        wheelTiltX: 0.34,
        wheelScale: 1.0,
        showHood: true,
        hoodDepthScale: 1.0,
        showConsole: true,
    }),
    suv: Object.freeze({
        leftX: 0.62,
        rightX: -1.14,
        headerY: 0.43,
        headerZ: 0.80,
        roofY: 0.62,
        dashTopY: -0.295,
        dashFrontZ: 1.08,
        sillY: -0.295,
        floorY: -1.12,
        rearZ: -0.82,
        wheelPos: [0, -0.265, 0.68],
        wheelTiltX: 0.36,
        wheelScale: 1.02,
        showHood: true,
        hoodDepthScale: 1.0,
        showConsole: true,
    }),
    van: Object.freeze({
        leftX: 0.66,
        rightX: -1.20,
        headerY: 0.46,
        headerZ: 0.84,
        roofY: 0.64,
        dashTopY: -0.30,
        dashFrontZ: 1.04,
        sillY: -0.30,
        floorY: -1.18,
        rearZ: -0.86,
        wheelPos: [0, -0.285, 0.69],
        wheelTiltX: 0.50,
        wheelScale: 1.08,
        showHood: true,
        hoodDepthScale: 0.65,
        showConsole: true,
    }),
    bus: Object.freeze({
        leftX: 0.74,
        rightX: -1.48,
        headerY: 0.56,
        headerZ: 0.94,
        roofY: 0.72,
        dashTopY: -0.32,
        dashFrontZ: 1.06,
        sillY: -0.32,
        floorY: -1.28,
        rearZ: -0.92,
        wheelPos: [0, -0.31, 0.70],
        wheelTiltX: 0.76,
        wheelScale: 1.18,
        showHood: false,
        hoodDepthScale: 1.0,
        showConsole: false,
    }),
});

function makeBox(w, h, d, mat) {
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), mat);
    mesh.castShadow = false;
    mesh.receiveShadow = false;
    return mesh;
}

function makeUnitBox(mat) {
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), mat);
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

// Places a unit-box mesh as a solid structural beam spanning exact 3D points p0 -> p1.
function placeStrutBetween(mesh, p0, p1, thicknessX, thicknessZ) {
    const delta = new THREE.Vector3().subVectors(p1, p0);
    const length = Math.max(0.01, delta.length());
    mesh.position.addVectors(p0, p1).multiplyScalar(0.5);
    mesh.quaternion.setFromUnitVectors(UP_AXIS, delta.normalize());
    mesh.scale.set(thicknessX, length, thicknessZ);
}

// Places a unit-box panel spanning exact front-to-back slope from (y0, z0) to (y1, z1).
function placeSlopedPanelYZ(mesh, centerX, width, y0, z0, y1, z1, thickness) {
    const dy = y1 - y0;
    const dz = z1 - z0;
    const span = Math.max(0.01, Math.hypot(dy, dz));
    mesh.position.set(centerX, (y0 + y1) * 0.5, (z0 + z1) * 0.5);
    mesh.rotation.set(-Math.atan2(dy, dz), 0, 0);
    mesh.scale.set(width, thickness, span);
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
    const headlinerMat = new THREE.MeshStandardMaterial({
        color: HEADLINER_TONE,
        emissive: 0x121820,
        emissiveIntensity: 0.14,
        roughness: 0.88,
        metalness: 0.04,
        envMapIntensity: 0.18,
    });
    const floorMat = new THREE.MeshStandardMaterial({
        color: FLOOR_DARK,
        roughness: 0.96,
        metalness: 0.02,
        envMapIntensity: 0.10,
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

    // 1. Sealed dashboard, lower knee bolster/firewall, center console & floor pan
    // All structural shell pieces use unit boxes sized dynamically by applyCarCabVehicleLayout
    // so every seam overlaps solidly across car, SUV, van, and bus widths with zero gaps.
    const dashDeck = makeUnitBox(dashMat);
    dashDeck.name = 'CarCabDashDeck';
    root.add(dashDeck);

    const dashSill = makeUnitBox(cowlMat);
    dashSill.name = 'CarCabDashSill';
    root.add(dashSill);

    const firewallWall = makeUnitBox(cowlMat);
    firewallWall.name = 'CarCabFirewall';
    root.add(firewallWall);

    const footwellSkirt = makeUnitBox(floorMat);
    footwellSkirt.name = 'CarCabFootwellSkirt';
    root.add(footwellSkirt);

    const floorPan = makeUnitBox(floorMat);
    floorPan.name = 'CarCabFloorPan';
    root.add(floorPan);

    const centerConsole = makeUnitBox(dashMat);
    centerConsole.name = 'CarCabCenterConsole';
    root.add(centerConsole);

    const consoleTrim = makeUnitBox(cowlMat);
    consoleTrim.name = 'CarCabConsoleTrim';
    root.add(consoleTrim);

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

    // 4. Sealed structural enclosure: exact corner-to-corner A-pillars, mirror corner sails,
    // full door panels & sills, B-pillars, side roof rails, windshield header, headliner & rear bulkhead.
    const leftPillar = makeUnitBox(frameMat);
    leftPillar.name = 'CarCabLeftAPillar';
    root.add(leftPillar);

    const rightPillar = makeUnitBox(frameMat);
    rightPillar.name = 'CarCabRightAPillar';
    root.add(rightPillar);

    const leftMirrorSail = makeUnitBox(cowlMat);
    leftMirrorSail.name = 'CarCabLeftMirrorSail';
    root.add(leftMirrorSail);

    const rightMirrorSail = makeUnitBox(cowlMat);
    rightMirrorSail.name = 'CarCabRightMirrorSail';
    root.add(rightMirrorSail);

    const leftDoorPanel = makeUnitBox(dashMat);
    leftDoorPanel.name = 'CarCabLeftDoorPanel';
    root.add(leftDoorPanel);

    const rightDoorPanel = makeUnitBox(dashMat);
    rightDoorPanel.name = 'CarCabRightDoorPanel';
    root.add(rightDoorPanel);

    const leftDoorSill = makeUnitBox(cowlMat);
    leftDoorSill.name = 'CarCabLeftDoorSill';
    root.add(leftDoorSill);

    const rightDoorSill = makeUnitBox(cowlMat);
    rightDoorSill.name = 'CarCabRightDoorSill';
    root.add(rightDoorSill);

    const leftRoofRail = makeUnitBox(frameMat);
    leftRoofRail.name = 'CarCabLeftRoofRail';
    root.add(leftRoofRail);

    const rightRoofRail = makeUnitBox(frameMat);
    rightRoofRail.name = 'CarCabRightRoofRail';
    root.add(rightRoofRail);

    const leftBPillar = makeUnitBox(frameMat);
    leftBPillar.name = 'CarCabLeftBPillar';
    root.add(leftBPillar);

    const rightBPillar = makeUnitBox(frameMat);
    rightBPillar.name = 'CarCabRightBPillar';
    root.add(rightBPillar);

    const headerStrip = makeUnitBox(frameMat);
    headerStrip.name = 'CarCabWindshieldHeader';
    root.add(headerStrip);

    const roofSlope = makeUnitBox(headlinerMat);
    roofSlope.name = 'CarCabRoofSlope';
    root.add(roofSlope);

    const roofPanel = makeUnitBox(headlinerMat);
    roofPanel.name = 'CarCabRoofHeadliner';
    root.add(roofPanel);

    const rearBulkhead = makeUnitBox(frameMat);
    rearBulkhead.name = 'CarCabRearBulkhead';
    root.add(rearBulkhead);

    // Compact center rearview mirror (positioned from header center in layout)
    const rearMirrorGroup = new THREE.Group();
    rearMirrorGroup.name = 'CarCabRearMirror';
    rearMirrorGroup.rotation.y = 0.16;

    const mirrorStem = makeCyl(0.008, 0.008, 0.095, 8, frameMat);
    mirrorStem.position.set(0, 0.062, 0.01);
    rearMirrorGroup.add(mirrorStem);

    const mirrorShell = makeBox(0.21, 0.056, 0.022, frameMat);
    rearMirrorGroup.add(mirrorShell);

    const makeMirroredPlane = (w, h) => {
        const geo = new THREE.PlaneGeometry(w, h);
        const uv = geo.getAttribute('uv');
        if (uv) {
            for (let i = 0; i < uv.count; i += 1) {
                uv.setX(i, 1 - uv.getX(i));
            }
            uv.needsUpdate = true;
        }
        return geo;
    };

    const mirrorFace = new THREE.Mesh(makeMirroredPlane(0.196, 0.045), mirrorGlassMat);
    mirrorFace.name = 'CarCabRearMirrorFace';
    mirrorFace.rotation.y = Math.PI;
    mirrorFace.position.set(0, 0, -0.012);
    mirrorFace.castShadow = false;
    rearMirrorGroup.add(mirrorFace);
    root.add(rearMirrorGroup);

    // Driver left & passenger right exterior wing mirrors anchored directly into the mirror sails
    const buildWingMirror = (name, sideSign) => {
        const wing = new THREE.Group();
        wing.name = name;
        wing.rotation.y = -sideSign * 0.22;

        const arm = makeBox(0.11, 0.026, 0.032, frameMat);
        arm.position.set(-sideSign * 0.075, -0.022, 0.006);
        wing.add(arm);

        const housing = makeBox(0.145, 0.092, 0.046, hoodPaintMat);
        wing.add(housing);

        const face = new THREE.Mesh(makeMirroredPlane(0.132, 0.078), mirrorGlassMat);
        face.name = `${name}Face`;
        face.rotation.y = Math.PI;
        face.position.set(0, 0, -0.024);
        face.castShadow = false;
        wing.add(face);
        wing.userData.mirrorFace = face;
        return wing;
    };
    const leftWingGroup = buildWingMirror('CarCabLeftMirror', 1);
    const rightWingGroup = buildWingMirror('CarCabRightMirror', -1);
    root.add(leftWingGroup);
    root.add(rightWingGroup);

    // 5. Subtle windshield wipers resting along lower cowl
    const makeWiper = (pivotX) => {
        const pivot = new THREE.Group();
        pivot.position.set(pivotX, -0.295, 1.10);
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
    const hoodPanel = makeBox(1.66, 0.045, 0.62, hoodPaintMat);
    hoodPanel.position.set(-0.25, -0.345, 1.44);
    hoodPanel.rotation.x = 0.075;
    hoodGroup.add(hoodPanel);
    root.add(hoodGroup);

    root.userData = {
        vehicleClass: null,
        columnMount,
        wheelSpinPivot,
        binnacleGroup,
        dashDeck,
        dashSill,
        firewallWall,
        footwellSkirt,
        floorPan,
        centerConsole,
        consoleTrim,
        leftPillar,
        rightPillar,
        leftMirrorSail,
        rightMirrorSail,
        leftDoorPanel,
        rightDoorPanel,
        leftDoorSill,
        rightDoorSill,
        leftRoofRail,
        rightRoofRail,
        leftBPillar,
        rightBPillar,
        headerStrip,
        roofSlope,
        roofPanel,
        rearBulkhead,
        rearMirrorGroup,
        leftWingGroup,
        rightWingGroup,
        rearMirrorFace: mirrorFace,
        leftMirrorFace: leftWingGroup.userData.mirrorFace,
        rightMirrorFace: rightWingGroup.userData.mirrorFace,
        mirrorGlassMat,
        hoodGroup,
        hoodPanel,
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
            frameMat, dashMat, cowlMat, headlinerMat, floorMat, leatherMat, spokeMat,
            chromeMat, mirrorGlassMat, wiperMat, hoodPaintMat,
            clusterScreenMat, leftSignalLampMat, rightSignalLampMat,
        ],
    };

    applyCarCabVehicleLayout(root, 'car');
    return root;
}

export function applyCarCabVehicleLayout(group, typeOrKind) {
    if (!group?.userData) return;
    const cls = carCabVehicleClass(typeOrKind);
    if (group.userData.vehicleClass === cls) return;
    group.userData.vehicleClass = cls;

    const spec = CAB_LAYOUT_SPECS[cls] || CAB_LAYOUT_SPECS.car;
    const {
        leftX,
        rightX,
        headerY,
        headerZ,
        roofY,
        dashTopY,
        dashFrontZ,
        sillY,
        floorY,
        rearZ,
        wheelPos,
        wheelTiltX,
        wheelScale,
        showHood,
        hoodDepthScale,
        showConsole,
    } = spec;

    const {
        columnMount,
        wheelSpinPivot,
        dashDeck,
        dashSill,
        firewallWall,
        footwellSkirt,
        floorPan,
        centerConsole,
        consoleTrim,
        leftPillar,
        rightPillar,
        leftMirrorSail,
        rightMirrorSail,
        leftDoorPanel,
        rightDoorPanel,
        leftDoorSill,
        rightDoorSill,
        leftRoofRail,
        rightRoofRail,
        leftBPillar,
        rightBPillar,
        headerStrip,
        roofSlope,
        roofPanel,
        rearBulkhead,
        rearMirrorGroup,
        leftWingGroup,
        rightWingGroup,
        hoodGroup,
        hoodPanel,
        leftWiper,
        rightWiper,
    } = group.userData;

    const spanX = leftX - rightX;
    const centerX = (leftX + rightX) * 0.5;
    const shellWidth = spanX + 0.20;
    const doorDepth = (dashFrontZ + 0.14) - (rearZ - 0.08);
    const doorCenterZ = ((dashFrontZ + 0.14) + (rearZ - 0.08)) * 0.5;
    const doorHeight = (sillY + 0.02) - (floorY - 0.06);
    const doorCenterY = ((sillY + 0.02) + (floorY - 0.06)) * 0.5;

    // 1. Sealed dashboard, lower firewall, knee skirt, floor pan & center console
    dashSill.position.set(centerX, dashTopY - 0.028, dashFrontZ);
    dashSill.scale.set(shellWidth, 0.056, 0.28);

    dashDeck.position.set(centerX, dashTopY - 0.115, 0.94);
    dashDeck.scale.set(shellWidth, 0.21, 0.36);

    const fwHeight = (dashTopY - 0.04) - (floorY - 0.06);
    firewallWall.position.set(centerX, ((dashTopY - 0.04) + (floorY - 0.06)) * 0.5, 0.92);
    firewallWall.scale.set(shellWidth, fwHeight, 0.26);

    // Lower knee bolster skirt angling gently down from under-dash to floor so looking down shows zero gaps
    placeSlopedPanelYZ(
        footwellSkirt,
        centerX,
        shellWidth,
        dashTopY - 0.18,
        0.78,
        floorY - 0.02,
        0.64,
        0.08,
    );

    floorPan.position.set(centerX, floorY, doorCenterZ);
    floorPan.scale.set(shellWidth, 0.08, doorDepth);

    centerConsole.visible = showConsole;
    consoleTrim.visible = showConsole;
    if (showConsole) {
        const consoleTopY = dashTopY - 0.25;
        const consoleH = consoleTopY - floorY;
        const consoleDepth = 0.96 - rearZ;
        const consoleZ = (0.96 + rearZ) * 0.5;
        centerConsole.position.set(centerX - 0.12, floorY + consoleH * 0.5, consoleZ);
        centerConsole.scale.set(0.28, consoleH, consoleDepth);
        consoleTrim.position.set(centerX - 0.12, consoleTopY + 0.012, consoleZ + 0.04);
        consoleTrim.scale.set(0.24, 0.024, consoleDepth - 0.08);
    }

    // 2. Steering column & wheel placement
    columnMount.position.set(wheelPos[0], wheelPos[1], wheelPos[2]);
    columnMount.rotation.x = wheelTiltX;
    wheelSpinPivot.scale.setScalar(wheelScale);

    // 3. Exact corner-to-corner A-pillars (buried inside dash/door at bottom & header/rail at top)
    const leftTopCorner = new THREE.Vector3(leftX - 0.06, headerY + 0.05, headerZ - 0.03);
    const leftBotCorner = new THREE.Vector3(leftX + 0.01, dashTopY - 0.08, dashFrontZ + 0.03);
    placeStrutBetween(leftPillar, leftBotCorner, leftTopCorner, 0.066, 0.082);

    const rightTopCorner = new THREE.Vector3(rightX + 0.06, headerY + 0.05, headerZ - 0.03);
    const rightBotCorner = new THREE.Vector3(rightX - 0.01, dashTopY - 0.08, dashFrontZ + 0.03);
    placeStrutBetween(rightPillar, rightBotCorner, rightTopCorner, 0.068, 0.084);

    // Corner mirror sails solidly sealing the A-pillar / door-sill junction
    leftMirrorSail.position.set(leftX + 0.01, sillY + 0.055, dashFrontZ - 0.06);
    leftMirrorSail.rotation.set(0, 0, 0);
    leftMirrorSail.scale.set(0.08, 0.18, 0.24);

    rightMirrorSail.position.set(rightX - 0.01, sillY + 0.055, dashFrontZ - 0.06);
    rightMirrorSail.rotation.set(0, 0, 0);
    rightMirrorSail.scale.set(0.08, 0.18, 0.24);

    // 4. Full left & right opaque door panels, window beltline sills, B-pillars & upper roof rails
    leftDoorPanel.position.set(leftX + 0.03, doorCenterY, doorCenterZ);
    leftDoorPanel.scale.set(0.08, doorHeight, doorDepth);

    rightDoorPanel.position.set(rightX - 0.03, doorCenterY, doorCenterZ);
    rightDoorPanel.scale.set(0.08, doorHeight, doorDepth);

    leftDoorSill.position.set(leftX + 0.01, sillY - 0.025, doorCenterZ);
    leftDoorSill.scale.set(0.11, 0.065, doorDepth);

    rightDoorSill.position.set(rightX - 0.01, sillY - 0.025, doorCenterZ);
    rightDoorSill.scale.set(0.11, 0.065, doorDepth);

    const bPillarZ = rearZ + 0.24;
    const bPillarH = (roofY + 0.06) - (floorY - 0.04);
    const bPillarY = ((roofY + 0.06) + (floorY - 0.04)) * 0.5;
    leftBPillar.position.set(leftX + 0.02, bPillarY, bPillarZ);
    leftBPillar.scale.set(0.10, bPillarH, 0.26);

    rightBPillar.position.set(rightX - 0.02, bPillarY, bPillarZ);
    rightBPillar.scale.set(0.10, bPillarH, 0.26);

    placeStrutBetween(
        leftRoofRail,
        new THREE.Vector3(leftX - 0.04, headerY + 0.04, headerZ + 0.02),
        new THREE.Vector3(leftX, roofY + 0.01, rearZ - 0.04),
        0.10,
        0.10,
    );
    placeStrutBetween(
        rightRoofRail,
        new THREE.Vector3(rightX + 0.04, headerY + 0.04, headerZ + 0.02),
        new THREE.Vector3(rightX, roofY + 0.01, rearZ - 0.04),
        0.10,
        0.10,
    );

    // 5. Continuous windshield header, sloped front headliner, flat overhead roof & rear bulkhead
    headerStrip.position.set(centerX, headerY + 0.038, headerZ);
    headerStrip.scale.set(shellWidth, 0.076, 0.14);

    placeSlopedPanelYZ(
        roofSlope,
        centerX,
        shellWidth,
        headerY + 0.045,
        headerZ + 0.04,
        roofY + 0.01,
        0.24,
        0.07,
    );

    const flatRoofDepth = 0.30 - (rearZ - 0.08);
    roofPanel.position.set(centerX, roofY + 0.02, (0.30 + (rearZ - 0.08)) * 0.5);
    roofPanel.scale.set(shellWidth, 0.07, flatRoofDepth);

    const rearH = (roofY + 0.08) - (floorY - 0.06);
    rearBulkhead.position.set(centerX, ((roofY + 0.08) + (floorY - 0.06)) * 0.5, rearZ);
    rearBulkhead.scale.set(shellWidth, rearH, 0.08);

    // 6. Mirrors, wipers & front bonnet lip
    rearMirrorGroup.position.set(centerX - 0.08, headerY - 0.085, headerZ + 0.02);
    leftWingGroup.position.set(leftX + 0.135, sillY + 0.115, dashFrontZ - 0.10);
    rightWingGroup.position.set(rightX - 0.135, sillY + 0.115, dashFrontZ - 0.10);

    leftWiper.position.set(0.32, dashTopY + 0.005, dashFrontZ + 0.03);
    rightWiper.position.set(centerX, dashTopY + 0.005, dashFrontZ + 0.03);

    hoodGroup.visible = showHood;
    if (showHood) {
        hoodPanel.position.set(centerX, dashTopY - 0.05, dashFrontZ + 0.36 * hoodDepthScale);
        hoodPanel.scale.set(spanX / 1.70, 1, hoodDepthScale);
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
    const leftOn = (turnSignal === 'left' || turnSignal === 'hazard') && blinkOn;
    const rightOn = (turnSignal === 'right' || turnSignal === 'hazard') && blinkOn;
    ctx.font = '700 24px ui-sans-serif, system-ui, sans-serif';
    ctx.fillStyle = leftOn ? '#22c55e' : '#192a20';
    ctx.fillText('◀', cx - 106, 34);
    ctx.fillStyle = rightOn ? '#22c55e' : '#192a20';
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
