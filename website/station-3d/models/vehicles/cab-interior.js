// First-principles modern European rail/tram first-person driver's cab cockpit.
// Pure Three.js factory (safe in headless Node without DOM). Placement, live
// MFD canvas redraws, animated throttle lever, wipers, and lighting live in
// `vehicles/cab-interior.js`.
import * as THREE from 'three';
import { registerShared } from '../../core/dispose.js';

const FRAME_COLOR = 0x1d2229;
const DASH_COLOR = 0x262c35;
const COWL_TOP_COLOR = 0x181c22;
const TRIM_METAL_COLOR = 0x8e98a6;
const CHROME_COLOR = 0xc8d0da;
const RUBBER_COLOR = 0x101318;

function box(w, h, d, mat) {
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), mat);
    mesh.castShadow = false;
    mesh.receiveShadow = false;
    return mesh;
}

function cyl(rt, rb, h, segs, mat) {
    const mesh = new THREE.Mesh(new THREE.CylinderGeometry(rt, rb, h, segs, 1), mat);
    mesh.castShadow = false;
    mesh.receiveShadow = false;
    return mesh;
}

function plane(w, h, mat, u0 = 0, u1 = 1, v0 = 0, v1 = 1) {
    const geo = new THREE.PlaneGeometry(w, h);
    if (u0 !== 0 || u1 !== 1 || v0 !== 0 || v1 !== 1) {
        const uv = geo.attributes.uv;
        uv.setXY(0, u0, v1);
        uv.setXY(1, u1, v1);
        uv.setXY(2, u0, v0);
        uv.setXY(3, u1, v0);
        uv.needsUpdate = true;
    }
    const mesh = new THREE.Mesh(geo, mat);
    mesh.castShadow = false;
    mesh.receiveShadow = false;
    return mesh;
}

export function createCabInterior() {
    const g = new THREE.Group();
    g.name = 'CabInterior';

    const frameMat = new THREE.MeshStandardMaterial({
        color: FRAME_COLOR,
        emissive: 0x16202e,
        emissiveIntensity: 0.16,
        roughness: 0.76,
        metalness: 0.16,
        envMapIntensity: 0.35,
    });
    const dashMat = new THREE.MeshStandardMaterial({
        color: DASH_COLOR,
        emissive: 0x1d2c40,
        emissiveIntensity: 0.22,
        roughness: 0.68,
        metalness: 0.18,
        envMapIntensity: 0.38,
    });
    const cowlTopMat = new THREE.MeshStandardMaterial({
        color: COWL_TOP_COLOR,
        roughness: 0.92,
        metalness: 0.05,
        envMapIntensity: 0.18,
    });
    const trimMetalMat = new THREE.MeshStandardMaterial({
        color: TRIM_METAL_COLOR,
        emissive: 0x2c3e55,
        emissiveIntensity: 0.24,
        roughness: 0.34,
        metalness: 0.72,
        envMapIntensity: 0.65,
    });
    const chromeMat = new THREE.MeshStandardMaterial({
        color: CHROME_COLOR,
        roughness: 0.22,
        metalness: 0.86,
        envMapIntensity: 0.8,
    });
    const rubberMat = new THREE.MeshStandardMaterial({
        color: RUBBER_COLOR,
        roughness: 0.96,
        metalness: 0.02,
        envMapIntensity: 0.12,
    });
    const glassMat = new THREE.MeshStandardMaterial({
        color: 0x8fb6c8,
        transparent: true,
        opacity: 0.11,
        roughness: 0.1,
        metalness: 0,
        side: THREE.DoubleSide,
        depthWrite: false,
    });
    const visorMat = new THREE.MeshBasicMaterial({
        color: 0x070d14,
        transparent: true,
        opacity: 0.42,
        side: THREE.DoubleSide,
        depthWrite: false,
    });
    const emergRedMat = new THREE.MeshStandardMaterial({
        color: 0xd92d20,
        emissive: 0x4a0b07,
        emissiveIntensity: 0.45,
        roughness: 0.35,
        metalness: 0.1,
    });
    const safetyYellowMat = new THREE.MeshStandardMaterial({
        color: 0xf0b400,
        roughness: 0.45,
        metalness: 0.1,
    });

    // Dynamic per-instance indicator & MFD materials (not shared so live updates stay isolated)
    const doorLampMat = new THREE.MeshStandardMaterial({
        color: 0x1f4d36,
        emissive: 0x22e57b,
        emissiveIntensity: 0.25,
        roughness: 0.32,
    });
    const lightLampMat = new THREE.MeshStandardMaterial({
        color: 0x1d3b5c,
        emissive: 0x38a8ff,
        emissiveIntensity: 0.25,
        roughness: 0.32,
    });
    const bellLampMat = new THREE.MeshStandardMaterial({
        color: 0x5c4218,
        emissive: 0xffb733,
        emissiveIntensity: 0.35,
        roughness: 0.32,
    });
    const indicatorMat = new THREE.MeshStandardMaterial({
        color: 0x2b4536,
        emissive: 0x7ef5a2,
        emissiveIntensity: 0.35,
        roughness: 0.35,
    });

    // Live dual-MFD canvas texture (1024x384: left 512px ETCS Speed/Power, right 512px Telemetry/Nav)
    let mfdCanvas = null;
    let mfdTexture = null;
    if (typeof document !== 'undefined') {
        mfdCanvas = document.createElement('canvas');
        mfdCanvas.width = 1024;
        mfdCanvas.height = 384;
        mfdTexture = new THREE.CanvasTexture(mfdCanvas);
        mfdTexture.colorSpace = THREE.SRGBColorSpace;
        mfdTexture.anisotropy = 4;
    }
    const mfdMat = new THREE.MeshBasicMaterial({
        color: mfdTexture ? 0xffffff : 0x102030,
        map: mfdTexture,
        toneMapped: false,
    });

    registerShared(
        frameMat, dashMat, cowlTopMat, trimMetalMat, chromeMat,
        rubberMat, glassMat, visorMat, emergRedMat, safetyYellowMat,
    );

    // ─── 1. Sculpted Ergonomic Driver's Desk & Anti-Glare Instrument Binnacle ───
    // Positioned cleanly below the panoramic windshield (y < -0.25 at z = -0.96)
    // with recessed backing so the dual backlit MFD screens, animated master controller,
    // and tactile switch pod sit proudly above the bottom console bar.
    const deskBase = box(2.14, 0.36, 0.44, dashMat);
    deskBase.position.set(0, -0.60, -0.96);
    g.add(deskBase);

    // Angled instrument binnacle backing recessed behind the glowing MFD screens
    const consoleFace = box(1.96, 0.25, 0.14, dashMat);
    consoleFace.position.set(0, -0.39, -0.99);
    consoleFace.rotation.x = -0.32;
    g.add(consoleFace);

    // Anti-glare matte black cowl top + overhanging instrument visor brow
    const cowlDeck = box(2.16, 0.036, 0.34, cowlTopMat);
    cowlDeck.position.set(0, -0.285, -1.07);
    cowlDeck.rotation.x = 0.04;
    g.add(cowlDeck);

    const visorBrow = box(0.94, 0.024, 0.16, cowlTopMat);
    visorBrow.position.set(0, -0.258, -0.92);
    visorBrow.rotation.x = -0.06;
    g.add(visorBrow);

    // Brushed aluminum horizontal accent trim bar framing the lower desk edge
    const trimBar = box(2.04, 0.012, 0.022, trimMetalMat);
    trimBar.position.set(0, -0.455, -0.78);
    g.add(trimBar);

    // Soft-touch padded driver wrist/armrest lip along the near edge
    const armrest = box(1.88, 0.032, 0.068, rubberMat);
    armrest.position.set(0, -0.482, -0.74);
    armrest.rotation.x = -0.12;
    g.add(armrest);

    // Side ergonomic wing pods curving gently toward the side windows
    for (const side of [-1, 1]) {
        const wing = box(0.32, 0.12, 0.48, dashMat);
        wing.position.set(side * 0.94, -0.44, -0.82);
        wing.rotation.y = -side * 0.22;
        wing.rotation.z = -side * 0.06;
        g.add(wing);
    }

    // ─── 2. Dual Recessed Glass-Cockpit MFD Screens (Left: ETCS Speed, Right: Telemetry) ───
    // Proud in front of consoleFace at z = -0.885 so zero desk geometry clips the displays!
    const mfdAngle = -0.30;
    const mfdZ = -0.885;
    const mfdY = -0.352;
    const mfdW = 0.35;
    const mfdH = 0.162;
    for (const [side, u0, u1] of [[-1, 0, 0.5], [1, 0.5, 1]]) {
        const cx = side * 0.205;
        // Brushed aluminum recessed bezel frame
        const bezel = box(mfdW + 0.022, mfdH + 0.020, 0.016, trimMetalMat);
        bezel.position.set(cx, mfdY, mfdZ - 0.008);
        bezel.rotation.x = mfdAngle;
        g.add(bezel);

        const innerFrame = box(mfdW + 0.008, mfdH + 0.008, 0.016, rubberMat);
        innerFrame.position.set(cx, mfdY, mfdZ - 0.004);
        innerFrame.rotation.x = mfdAngle;
        g.add(innerFrame);

        // Glowing backlit MFD display plane
        const screen = plane(mfdW, mfdH, mfdMat, u0, u1, 0, 1);
        screen.position.set(cx, mfdY + 0.002, mfdZ + 0.007);
        screen.rotation.x = mfdAngle;
        g.add(screen);
    }

    // ─── 3. Left-Hand Animated Master Controller (Traction / Brake Lever) ───
    const gateBase = box(0.11, 0.016, 0.22, trimMetalMat);
    gateBase.position.set(-0.56, -0.40, -0.84);
    gateBase.rotation.x = -0.28;
    g.add(gateBase);

    const gateSlot = box(0.024, 0.018, 0.17, rubberMat);
    gateSlot.position.set(-0.56, -0.397, -0.84);
    gateSlot.rotation.x = -0.28;
    g.add(gateSlot);

    // Pivoting lever assembly (rotates around X: forward = throttle, back = brake)
    const leverPivot = new THREE.Group();
    leverPivot.name = 'CabMasterController';
    leverPivot.position.set(-0.56, -0.415, -0.84);
    const stalk = cyl(0.008, 0.010, 0.125, 10, chromeMat);
    stalk.position.set(0, 0.062, 0);
    leverPivot.add(stalk);
    const handleBar = cyl(0.016, 0.016, 0.12, 12, rubberMat);
    handleBar.rotation.z = Math.PI / 2;
    handleBar.position.set(0, 0.125, 0);
    leverPivot.add(handleBar);
    // Metallic end-caps + red deadman button on the T-grip
    for (const endSide of [-1, 1]) {
        const cap = cyl(0.0165, 0.0165, 0.012, 12, trimMetalMat);
        cap.rotation.z = Math.PI / 2;
        cap.position.set(endSide * 0.060, 0.125, 0);
        leverPivot.add(cap);
    }
    const deadman = cyl(0.009, 0.009, 0.009, 10, emergRedMat);
    deadman.position.set(0.030, 0.140, 0);
    leverPivot.add(deadman);
    g.add(leverPivot);

    // ─── 4. Right-Hand Tactile Switch Pod & Emergency Mushroom Button ───
    const switchPod = box(0.24, 0.020, 0.18, cowlTopMat);
    switchPod.position.set(0.56, -0.375, -0.86);
    switchPod.rotation.x = -0.32;
    g.add(switchPod);

    // Emergency Stop Mushroom Button (red dome on yellow safety collar)
    const eStopCollar = cyl(0.028, 0.032, 0.014, 14, safetyYellowMat);
    eStopCollar.position.set(0.625, -0.355, -0.825);
    eStopCollar.rotation.x = -0.32;
    g.add(eStopCollar);
    const eStopCap = cyl(0.021, 0.017, 0.020, 14, emergRedMat);
    eStopCap.position.set(0.625, -0.342, -0.818);
    eStopCap.rotation.x = -0.32;
    g.add(eStopCap);

    // Illuminated physical pushbuttons (Doors, Headlights, Bell/Horn, Status)
    const btnSpecs = [
        [0.485, -0.342, -0.855, doorLampMat],
        [0.530, -0.342, -0.855, lightLampMat],
        [0.575, -0.342, -0.855, bellLampMat],
        [0.485, -0.382, -0.825, indicatorMat],
        [0.530, -0.382, -0.825, indicatorMat],
    ];
    for (const [bx, by, bz, bMat] of btnSpecs) {
        const bezelBtn = box(0.028, 0.012, 0.028, trimMetalMat);
        bezelBtn.position.set(bx, by - 0.004, bz - 0.003);
        bezelBtn.rotation.x = -0.32;
        g.add(bezelBtn);
        const capBtn = box(0.021, 0.015, 0.021, bMat);
        capBtn.position.set(bx, by, bz + 0.003);
        capBtn.rotation.x = -0.32;
        g.add(capBtn);
    }

    // ─── 5. Panoramic Windshield Framing, A-Pillars, Grab Handrails, Sun Visor & Wipers ───
    // Upper windshield header + roof console
    const header = box(2.38, 0.14, 0.18, frameMat);
    header.position.set(0, 0.57, -1.16);
    g.add(header);
    const headerGasket = box(2.16, 0.026, 0.04, rubberMat);
    headerGasket.position.set(0, 0.495, -1.15);
    g.add(headerGasket);

    // Smoked acrylic overhead sun visor strip (reduces harsh sky glare while staying see-through)
    const sunVisor = plane(1.84, 0.085, visorMat);
    sunVisor.position.set(0, 0.455, -1.12);
    sunVisor.rotation.x = 0.08;
    g.add(sunVisor);
    const visorBar = box(1.86, 0.012, 0.016, trimMetalMat);
    visorBar.position.set(0, 0.498, -1.11);
    g.add(visorBar);

    const roof = box(2.42, 0.06, 2.35, frameMat);
    roof.position.set(0, 0.67, 0.02);
    g.add(roof);

    // Sculpted tapered A-pillars (wider spacing ±0.92 for panoramic view) + inner rubber gasket + handrails
    for (const side of [-1, 1]) {
        const pillar = cyl(0.042, 0.052, 1.38, 12, frameMat);
        pillar.scale.z = 1.65;
        pillar.position.set(side * 0.92, -0.02, -1.12);
        pillar.rotation.z = side * 0.04;
        pillar.rotation.y = side * 0.18;
        g.add(pillar);

        const gasket = box(0.022, 1.24, 0.025, rubberMat);
        gasket.position.set(side * 0.875, 0.02, -1.14);
        gasket.rotation.z = side * 0.04;
        g.add(gasket);

        // Brushed chrome vertical cab grab handrail just inside the pillar
        const rail = cyl(0.011, 0.011, 0.56, 10, chromeMat);
        rail.position.set(side * 0.86, 0.04, -1.03);
        g.add(rail);
        for (const ry of [-0.24, 0.32]) {
            const bracket = box(0.045, 0.018, 0.020, trimMetalMat);
            bracket.position.set(side * 0.885, ry, -1.055);
            g.add(bracket);
        }

        // Exterior aerodynamic side mirror visible just past the A-pillar
        const mirrorArm = box(0.14, 0.016, 0.018, rubberMat);
        mirrorArm.position.set(side * 1.02, -0.10, -1.17);
        g.add(mirrorArm);
        const mirrorHousing = box(0.065, 0.22, 0.042, frameMat);
        mirrorHousing.position.set(side * 1.09, -0.03, -1.17);
        mirrorHousing.rotation.y = -side * 0.22;
        g.add(mirrorHousing);
    }

    // Twin articulated windshield wipers parked cleanly outward along the lower cowl
    const wipers = [];
    for (const side of [-1, 1]) {
        const pivot = new THREE.Group();
        pivot.position.set(side * 0.42, -0.295, -1.16);
        const arm = box(0.009, 0.34, 0.009, rubberMat);
        arm.position.set(0, 0.17, 0);
        pivot.add(arm);
        const blade = box(0.013, 0.30, 0.011, rubberMat);
        blade.position.set(-side * 0.010, 0.30, 0.004);
        blade.rotation.z = side * 0.08;
        pivot.add(blade);
        // Park flat outward along each side of the lower cowl so the center track view stays 100% clear
        pivot.rotation.z = -side * 1.49;
        g.add(pivot);
        wipers.push({ pivot, side });
    }

    // ─── 6. Enclosed Side Cab Windows, Bulkhead, Floor & Driver Seat ───
    const floor = box(2.3, 0.05, 2.4, rubberMat);
    floor.position.set(0, -1.275, 0);
    g.add(floor);

    const frontWall = box(2.3, 0.72, 0.08, frameMat);
    frontWall.position.set(0, -0.95, -1.12);
    g.add(frontWall);

    for (const side of [-1, 1]) {
        const post = box(0.10, 1.55, 0.14, frameMat);
        post.position.set(side * 1.14, -0.02, 0.42);
        g.add(post);
        const sill = box(0.07, 0.08, 1.60, dashMat);
        sill.position.set(side * 1.14, -0.46, -0.32);
        g.add(sill);
        const panel = box(0.06, 0.80, 2.3, frameMat);
        panel.position.set(side * 1.15, -0.88, 0);
        g.add(panel);
        const win = plane(1.95, 1.0, glassMat);
        win.position.set(side * 1.13, 0.05, -0.025);
        win.rotation.y = Math.PI / 2;
        g.add(win);
        const bpost = box(0.12, 1.55, 0.15, frameMat);
        bpost.position.set(side * 1.14, -0.02, 1.1);
        g.add(bpost);
    }

    const bhLower = box(2.3, 0.9, 0.08, frameMat);
    bhLower.position.set(0, -0.80, 1.18);
    g.add(bhLower);
    const bhHeader = box(2.3, 0.25, 0.08, frameMat);
    bhHeader.position.set(0, 0.575, 1.18);
    g.add(bhHeader);
    for (const side of [-1, 1]) {
        const jamb = box(0.25, 0.8, 0.08, frameMat);
        jamb.position.set(side * 1.025, 0.05, 1.18);
        g.add(jamb);
    }
    const bhWindow = plane(1.8, 0.8, glassMat);
    bhWindow.position.set(0, 0.05, 1.18);
    g.add(bhWindow);

    const cushion = box(0.55, 0.12, 0.5, rubberMat);
    cushion.position.set(0, -0.78, 0.30);
    g.add(cushion);
    const backrest = box(0.55, 0.65, 0.10, rubberMat);
    backrest.position.set(0, -0.40, 0.55);
    g.add(backrest);

    // Avoid adding a dynamic THREE.PointLight here: adding one mid-session
    // changes NUM_POINT_LIGHTS (0 -> 1) and forces WebGL to synchronously
    // recompile all ~80 scene shaders (a multi-second freeze on boarding).
    // Subtle emissive lift on frameMat/dashMat/trimMetalMat keeps the sculpted
    // cockpit crisp and dimensional inside tunnels and at night with zero cost.
    g.visible = false;
    g.userData.indicatorMaterial = indicatorMat;
    g.userData.doorLampMaterial = doorLampMat;
    g.userData.lightLampMaterial = lightLampMat;
    g.userData.bellLampMaterial = bellLampMat;
    g.userData.mfdCanvas = mfdCanvas;
    g.userData.mfdTexture = mfdTexture;
    g.userData.mfdMaterial = mfdMat;
    g.userData.leverPivot = leverPivot;
    g.userData.wipers = wipers;
    g.userData.interiorGlowMaterials = [frameMat, dashMat, trimMetalMat];
    g.userData.ownedMaterials = [doorLampMat, lightLampMat, bellLampMat, indicatorMat, mfdMat];
    return g;
}
