// How the three sections of a TMK 2400 stand in a curve. The end sections follow the track
// at their own bogie; the middle one has no wheels and hangs between the two joints.
//
// Everything is in the frame of the whole tram: origin half-way between the bogie centres,
// front at -z, right at +x. A bend is { frontDeg, rearDeg }, how far each end section is
// turned clockwise from the line between the bogies.

// Between the centres of the two bogies.
export const TRAM_BOGIE_BASE_M = 14.6;
const PIVOT_M = TRAM_BOGIE_BASE_M / 2;
// Each joint, from the middle of the tram.
export const TRAM_JOINT_M = 3.515;
const TIP_M = 10.4;
// The heading of a bogie is that of the track across this length: a little more than its
// two axles are apart, so that it does not twitch at every vertex of the line.
export const BOGIE_HEADING_BASE_M = 3.2;
// The bellows do not fold any further.
const MAX_BEND_DEG = 26;

export const STRAIGHT = Object.freeze({ frontDeg: 0, rearDeg: 0 });

const forward = rad => ({ x: Math.sin(rad), z: -Math.cos(rad) });

// The bend of a tram on this heading, from the headings of the track at its two bogies.
export function tramBend(headingDeg, frontHeadingDeg, rearHeadingDeg) {
    const turn = (deg) => {
        const wrapped = ((deg - headingDeg) % 360 + 540) % 360 - 180;
        return Math.max(-MAX_BEND_DEG, Math.min(MAX_BEND_DEG, wrapped));
    };
    return { frontDeg: turn(frontHeadingDeg), rearDeg: turn(rearHeadingDeg) };
}

// The same tram driving the other way round.
export const reversedBend = bend => ({ frontDeg: bend.rearDeg, rearDeg: bend.frontDeg });

// Front, middle and rear section: { x, z, rad } is where the point at restZ has gone, and
// how far the section is turned clockwise. lengthM and centreZ describe it when straight.
export function tramSections({ frontDeg, rearDeg }) {
    const frontRad = frontDeg * Math.PI / 180;
    const rearRad = rearDeg * Math.PI / 180;
    const armM = PIVOT_M - TRAM_JOINT_M;
    const f = forward(frontRad), r = forward(rearRad);
    const frontJoint = { x: -f.x * armM, z: -PIVOT_M - f.z * armM };
    const rearJoint = { x: r.x * armM, z: PIVOT_M + r.z * armM };
    // Round a curve the bogies are nearer to each other than along the track. The end
    // sections close up by that much, so that both joints stay together.
    const closeUpM = (Math.hypot(frontJoint.x - rearJoint.x, frontJoint.z - rearJoint.z) - 2 * TRAM_JOINT_M) / 2;
    const endLengthM = TIP_M - TRAM_JOINT_M, endCentreM = (TIP_M + TRAM_JOINT_M) / 2;
    return [
        { x: 0, z: -PIVOT_M + closeUpM, rad: frontRad, restZ: -PIVOT_M, centreZ: -endCentreM, lengthM: endLengthM },
        {
            x: (frontJoint.x + rearJoint.x) / 2,
            z: (frontJoint.z + rearJoint.z) / 2,
            rad: Math.atan2(frontJoint.x - rearJoint.x, -(frontJoint.z - rearJoint.z)),
            restZ: 0,
            centreZ: 0,
            lengthM: 2 * TRAM_JOINT_M,
        },
        { x: 0, z: PIVOT_M - closeUpM, rad: rearRad, restZ: PIVOT_M, centreZ: endCentreM, lengthM: endLengthM },
    ];
}

// Where the point at restZ on the middle line of a straight tram is on this section.
export function pointOnSection(section, restZ) {
    const f = forward(section.rad);
    return { x: section.x - f.x * (restZ - section.restZ), z: section.z - f.z * (restZ - section.restZ) };
}

// The sections of a tram at { x, y, z } on headingRad as oriented boxes, front first.
export function tramSectionBodies({ x, y, z }, headingRad, bend, { widthM, heightM }) {
    const f = forward(headingRad);
    return tramSections(bend).map((section) => {
        const at = pointOnSection(section, section.centreZ);
        const turned = forward(headingRad + section.rad);
        return {
            x: x - f.z * at.x - f.x * at.z,
            y,
            z: z + f.x * at.x - f.z * at.z,
            fwdX: turned.x,
            fwdZ: turned.z,
            lengthM: section.lengthM,
            widthM,
            heightM,
        };
    });
}
