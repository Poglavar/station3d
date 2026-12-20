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
    // The spot cone and range test already tells us whether the direct
    // contribution is zero. Keep cookie and shadow lookups in their original
    // control flow, only skip the material calculation for unlit pixels.
    const direct = source.indexOf('RE_Direct(', spot);
    const spotEnd = source.indexOf(endMarker, spot);
    if (direct < spot || direct >= spotEnd || !source.slice(spot, direct).includes('getSpotLightInfo(')) return;
    chunks.lights_fragment_begin = source.slice(0, start) + pointBounds
        + source.slice(start, after) + endPointBounds + source.slice(after, direct)
        + '\n#ifdef STANDARD\n    if (directLight.visible)\n#endif\n    ' + source.slice(direct);
}
