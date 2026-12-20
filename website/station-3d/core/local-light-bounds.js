// Three expands every point light into every lit shader, even for pixels
// hundreds of metres outside its reach. Bound the group with the same view
// space uniforms Three already uploads. Moving lamps, origin shifts and
// camera turns need no scene traversal or change of shader program.
const pointBounds = `
#if defined( STANDARD ) && NUM_POINT_LIGHTS > 1
    vec3 reachMin = pointLights[ 0 ].position;
    vec3 reachMax = reachMin;
    bool unlimited = false;
    #pragma unroll_loop_start
    for ( int i = 0; i < NUM_POINT_LIGHTS; i ++ ) {
        unlimited = unlimited || pointLights[ i ].distance <= 0.0;
        reachMin = min( reachMin, pointLights[ i ].position - pointLights[ i ].distance );
        reachMax = max( reachMax, pointLights[ i ].position + pointLights[ i ].distance );
    }
    #pragma unroll_loop_end
    if ( unlimited || ( all( greaterThanEqual( geometryPosition, reachMin - 0.01 ) ) &&
                        all( lessThanEqual( geometryPosition, reachMax + 0.01 ) ) ) ) {
#endif
`;

const endPointBounds = `
#if defined( STANDARD ) && NUM_POINT_LIGHTS > 1
    }
#endif
`;

// On an unshadowed group the direct-light loop has no sampler array.
// It can keep a variable index instead of making the driver compile one
// copy of the physical material response for each bulb. Shadow samplers
// still require Three's constant (unrolled) indices in WebGL 2.
function pointLoop(source, start, end) {
    const body = source.slice(start, end);
    const direct = body.indexOf('RE_Direct(');
    const close = body.indexOf(';', direct);
    if (direct < 0 || close < 0 || !body.slice(0, direct).includes('getPointLightInfo(')) return null;
    return `
#if defined( STANDARD ) && NUM_POINT_LIGHTS > 1 && NUM_POINT_LIGHT_SHADOWS == 0
    for ( int localLight = 0; localLight < NUM_POINT_LIGHTS; ++localLight ) {
        PointLight pointLight = pointLights[ localLight ];
        vec3 ray = pointLight.position - geometryPosition;
        float reach = pointLight.distance * 1.00001 + 0.01;
        if ( pointLight.distance > 0.0 && dot( ray, ray ) > reach * reach ) continue;
        getPointLightInfo( pointLight, geometryPosition, directLight );
        if ( directLight.visible ) ${body.slice(direct, close + 1)}
    }
#else
${body}
#endif
`;
}

// Preserve Three's exact attenuation, shadow sampling and material response
// inside the padded box. A zero cutoff means infinite range. Leave unknown
// chunk layouts alone rather than risk wrapping a different light loop.
export function useLocalLightBounds(chunks) {
    const source = chunks.lights_fragment_begin;
    if (!source || source.includes(pointBounds)) return;
    const start = source.indexOf('PointLight pointLight;');
    const endMarker = '#pragma unroll_loop_end';
    const end = source.indexOf(endMarker, start);
    const spot = source.indexOf('SpotLight spotLight;');
    if (start < 0 || end < 0 || end >= spot || !source.slice(start, end).includes('getPointLightInfo(')) return;
    const after = end + endMarker.length;
    const points = pointLoop(source, start, after);
    if (!points) return;
    // The spot cone and range test already tells us whether the direct
    // contribution is zero. Keep cookie and shadow lookups in their original
    // control flow, only skip the material calculation for unlit pixels.
    const direct = source.indexOf('RE_Direct(', spot);
    const spotEnd = source.indexOf(endMarker, spot);
    if (direct < spot || direct >= spotEnd || !source.slice(spot, direct).includes('getSpotLightInfo(')) return;
    chunks.lights_fragment_begin = source.slice(0, start) + pointBounds
        + points + endPointBounds + source.slice(after, direct)
        + '\n#ifdef STANDARD\n    if (directLight.visible)\n#endif\n    ' + source.slice(direct);
}

// Standard multiplies both terms of the direct response by
// max(0, dot(N, L)) * color. On a wall facing away from the sun we can
// skip even the shadow samples. Fully shadowed pixels still pay for the
// samples but have no direct response. Keep ambient and indirect lighting
// outside the guards. Physical can have a separate clearcoat normal.
export function useDirectionalLightBounds(chunks) {
    const source = chunks.lights_fragment_begin;
    const info = 'getDirectionalLightInfo( directionalLight, directLight );';
    const guard = 'if ( dot( geometryNormal, directLight.direction ) > 0.0 ) {';
    if (!source || source.includes(guard)) return;
    const start = source.indexOf(info);
    const shadow = source.indexOf('getShadow( directionalShadowMap', start);
    const direct = source.indexOf('RE_Direct( directLight, geometryPosition, geometryNormal,', start);
    const end = source.indexOf(';', direct);
    const loop = source.indexOf('#pragma unroll_loop_end', start);
    if (start < 0 || shadow < start || direct < shadow || end < direct || end >= loop) return;
    const standard = '#if defined( STANDARD ) && ! defined( PHYSICAL ) && ! defined( USE_CLEARCOAT )';
    chunks.lights_fragment_begin = source.slice(0, start + info.length)
        + '\n' + standard + '\n    ' + guard + '\n#endif\n'
        + source.slice(start + info.length, direct)
        + '\n' + standard + '\n    if ( directLight.color != vec3( 0.0 ) )\n#endif\n    '
        + source.slice(direct, end + 1)
        + '\n' + standard + '\n    }\n#endif\n'
        + source.slice(end + 1);
}
