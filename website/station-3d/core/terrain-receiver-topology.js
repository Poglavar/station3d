// Apply a captured cutout topology to the exact source triangles. Both the
// visible receiver and physics call this compiler; boundary heights/attributes
// are interpolated on their source face, not resampled from a different DTM.
// Terrain cuts and 3D openings both hand back exact pieces of each source
// face; the receiver stores them on its own Float32 grid (receiver-grid-openings.js).
import { clipVolumeReceiverSteps } from './receiver-grid-openings.js';
const finite=value=>typeof value==='number'&&Number.isFinite(value);
const fail=(code,message)=>{throw Object.assign(new Error(message),{code});};

export function* clipReceiverGeometrySteps({geometry,topology,originX=0,originY=0,originZ=0,
    maxVertices,maxTriangles,now=()=>performance.now(),isCurrent=()=>true}={}) {
    if(!['station3d-surface-opening-topology-v1','station3d-terrain-cutout-topology-v1'].includes(topology?.contract)
        ||typeof topology.clipTriangleSteps!=='function') {
        throw new TypeError('Receiver requires captured cutout topology');
    }
    if(!Number.isSafeInteger(maxVertices)||maxVertices<3||!Number.isSafeInteger(maxTriangles)||maxTriangles<1) {
        throw new TypeError('Terrain receiver requires explicit output capacities');
    }
    const source=geometry?.positions,indices=geometry?.indices??null;
    if(!ArrayBuffer.isView(source)||source.length%3||(indices!==null&&(!ArrayBuffer.isView(indices)||indices.length%3))
        ||!finite(originX)||!finite(originY)||!finite(originZ))throw new TypeError('Invalid indexed receiver');
    const sourceCount=source.length/3;
    const sourceIndexCount=indices?.length??sourceCount;
    if(sourceIndexCount%3)throw new TypeError('Nonindexed receiver requires complete triangles');
    if(sourceCount>maxVertices||sourceIndexCount/3>maxTriangles)fail('ground-topology-capacity','Terrain source exceeds mesh capacity');
    const attributes=[['positions',3]];
    for(const [name,size] of [['normals',3],['uvs',2],['colors',3]])if(geometry[name]) {
        if(!ArrayBuffer.isView(geometry[name])||geometry[name].length!==sourceCount*size)throw new TypeError(`Invalid terrain ${name}`);
        attributes.push([name,size]);
    }
    return yield* clipVolumeReceiverSteps({geometry,topology,originX,originY,originZ,
        maxVertices,maxTriangles,attributes,now,isCurrent});
}
