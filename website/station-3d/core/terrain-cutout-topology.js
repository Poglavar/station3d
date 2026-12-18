// One physical boundary for the terrain receiver and its support mesh.
// Input regions are ordered subtract/restore operations, in engine metres.
// Window clipping is cooperative. Boolean operations and triangulation receive
// explicitly capped local operands, never the loaded world or a complete DTM.
import { Clipper64, PolyTree64, ClipType, FillRule } from 'clipper2-ts';
import { orient2d } from 'robust-predicates';
import { createBoundsGridSteps } from './bounds-grid.js';
import { withoutSpikes } from './grid-region.js';
import { clipRingToWindowSteps } from './render-budgets.js';
import { captureOpeningLowerPlane, openingLowerPlaneHeight } from './surface-opening-plane.js';

function fail(code, message, details = null) { throw Object.assign(new Error(message), { code, details }); }
const finite = value => typeof value === 'number' && Number.isFinite(value);
const cross = (a,b,c) => (b[0]-a[0])*(c[1]-a[1])-(b[1]-a[1])*(c[0]-a[0]);
const same = (a,b) => a[0]===b[0] && a[1]===b[1];
const overlaps = (a,b) => a.minX<=b.maxX && a.maxX>=b.minX && a.minZ<=b.maxZ && a.maxZ>=b.minZ;
// The Boolean kernel's integer lattice. Its results are exact pieces in
// double precision; the receiver alone decides what is stored.
export const TERRAIN_BOOLEAN_LATTICE_M=2**-40;
// A piece vertex this close to a source edge lies on it: the lattice rounds
// edges and crossings by a few units. Far below any storage grid.
const ON_EDGE_M=16*TERRAIN_BOOLEAN_LATTICE_M;

function clockFor(now, isCurrent) {
    let deadline=now()+.5;
    const check=()=>{if(!isCurrent())fail('ground-topology-stale','Terrain topology was superseded');};
    return {check,
        *step(phase) { check(); if(now()>=deadline){yield {phase};check();deadline=now()+.5;} },
    };
}

function* checkOperandsSteps(operands, clock, limits) {
    const segments=[];let scale=1;
    for(const multi of operands)for(const polygon of multi)for(const ring of polygon) {
        const end=ring.length>1&&same(ring[0],ring.at(-1))?ring.length-1:ring.length;
        for(let i=0;i<end;i++) {
            yield* clock.step('ground-topology-capacity');
            if(segments.length>=limits.maxOperandVertices)fail('ground-topology-capacity','Terrain Boolean operand exceeds vertex capacity');
            const a=ring[i],b=ring[(i+1)%end];
            if(!a.every(finite)||!b.every(finite))fail('ground-topology-coordinate','Non-finite terrain Boolean coordinate');
            scale=Math.max(scale,Math.abs(a[0]),Math.abs(a[1]),Math.abs(b[0]),Math.abs(b[1]));
            if(!same(a,b))segments.push([a,b]);
        }
    }
    let crossings=0;
    for(let i=0;i<segments.length;i++)for(let j=i+1;j<segments.length;j++) {
        yield* clock.step('ground-topology-intersections');
        const [a,b]=segments[i],[c,d]=segments[j];
        if(cross(a,b,c)*cross(a,b,d)<0 && cross(c,d,a)*cross(c,d,b)<0
            && ++crossings>limits.maxIntersections)fail('ground-topology-capacity','Terrain Boolean operand exceeds crossing capacity');
    }
    return scale;
}

function* booleanSteps(operation, operands, clock, limits) {
    const scale=yield* checkOperandsSteps(operands,clock,limits);
    const clipType={union:ClipType.Union,intersection:ClipType.Intersection,difference:ClipType.Difference}[operation];
    if(!clipType||operands.length<1||operands.length>2)throw new TypeError('Invalid terrain Boolean operation');
    // Operands have already been clipped into one small source-face window.
    // A binary integer grid avoids almost-coincident floating sweep edges.
    // 2^-40 m is below local source-double precision at ordinary world offsets
    // and far below GPU storage; never use pixel or screen resolution here.
    const unit=1/TERRAIN_BOOLEAN_LATTICE_M,clipper=new Clipper64(),tree=new PolyTree64();
    function* pathsFor(multi) {
        const paths=[];
        for(const polygon of multi)for(const [ringIndex,ring] of polygon.entries()) {
            const path=[];let area=0;
            for(let i=0;i<ring.length;i++) {
                yield* clock.step('ground-topology-integer-input');
                const p=ring[i],q=ring[(i+1)%ring.length];
                const x=Math.round(p[0]*unit),y=Math.round(p[1]*unit);
                if(!Number.isSafeInteger(x)||!Number.isSafeInteger(y)||Math.max(Math.abs(x),Math.abs(y))>2**51) {
                    fail('ground-topology-capacity','Terrain Boolean window exceeds exact integer capacity');
                }
                area+=p[0]*q[1]-p[1]*q[0];
                if(!path.length||path.at(-1).x!==x||path.at(-1).y!==y)path.push({x,y});
            }
            const clean=withoutSpikes(path);
            if(!clean.length)continue;
            if(ringIndex?area>0:area<0)clean.reverse();
            paths.push(clean);
        }
        return paths;
    }
    clipper.addSubject(yield* pathsFor(operands[0]));
    if(operands.length===2)clipper.addClip(yield* pathsFor(operands[1]));
    yield* clock.step('ground-topology-boolean');
    if(!clipper.execute(clipType,FillRule.NonZero,tree))fail('ground-topology-boolean','Terrain polygon clipping failed');
    const result=[],pending=[{node:tree,polygon:null}];
    while(pending.length) {
        const {node,polygon}=pending.pop();
        for(let i=0;i<node.count;i++) {
            yield* clock.step('ground-topology-integer-output');
            const child=node.child(i),ring=[];
            for(const p of child.poly) { yield* clock.step('ground-topology-integer-output');ring.push([p.x/unit,p.y/unit]); }
            ring.push(ring[0]);
            const owner=child.isHole?polygon:[ring];
            if(child.isHole)owner.push(ring);else result.push(owner);
            pending.push({node:child,polygon:owner});
        }
    }
    let vertices=0;
    for(const polygon of result)for(const ring of polygon) {
        yield* clock.step('ground-topology-result');
        vertices+=ring.length;
        if(vertices>limits.maxOperandVertices)fail('ground-topology-capacity','Terrain Boolean result exceeds vertex capacity');
    }
    return result;
}

export function* createTerrainCutoutTopologySteps({ layers, limits, now=()=>performance.now(), isCurrent=()=>true }={}) {
    for(const key of ['maxSources','maxSourceVertices','maxIndexEntries','maxCellCandidates','maxOperandVertices','maxIntersections','maxOutputTriangles']) {
        if(!Number.isSafeInteger(limits?.[key])||limits[key]<=0)throw new TypeError(`Explicit terrain topology limit required: ${key}`);
    }
    if(!Array.isArray(layers))throw new TypeError('Terrain topology requires ordered captured layers');
    limits=Object.freeze({...limits});
    const clock=clockFor(now,isCurrent), copies=new WeakMap(), prepared=[];
    const cellM=24,maxCellsPerItem=64;
    let sourceCount=0,sourceVertices=0,indexEntries=0;
    function reserveIndex(count=1) {
        indexEntries+=count;
        if(indexEntries>limits.maxIndexEntries)fail('ground-topology-capacity','Terrain topology exceeds spatial index capacity');
    }
    function* gridFor(entries) {
        for(const {bounds} of entries) {
            yield* clock.step('ground-topology-index-capacity');
            const width=Math.floor(bounds.maxX/cellM)-Math.floor(bounds.minX/cellM)+1;
            const height=Math.floor(bounds.maxZ/cellM)-Math.floor(bounds.minZ/cellM)+1;
            reserveIndex(width*height>maxCellsPerItem?1:width*height);
        }
        return yield* createBoundsGridSteps(entries,{cellM,now:()=>{clock.check();return now();}});
    }
    function* copyRing(ring) {
        if(!Array.isArray(ring)||ring.length<3)fail('ground-topology-source','Terrain topology requires valid source rings');
        if(copies.has(ring))return copies.get(ring);
        const copy=[],bounds={minX:Infinity,minZ:Infinity,maxX:-Infinity,maxZ:-Infinity};
        for(const point of ring) {
            yield* clock.step('ground-topology-source');
            if(++sourceVertices>limits.maxSourceVertices)fail('ground-topology-capacity','Terrain topology exceeds source capacity');
            if(!finite(point?.x)||!finite(point?.z))fail('ground-topology-coordinate','Terrain topology contains an absent coordinate');
            copy.push(Object.freeze({x:point.x,z:point.z}));
            bounds.minX=Math.min(bounds.minX,point.x);bounds.maxX=Math.max(bounds.maxX,point.x);
            bounds.minZ=Math.min(bounds.minZ,point.z);bounds.maxZ=Math.max(bounds.maxZ,point.z);
        }
        const edges=[],zBuckets=new Map(),longZ=[];
        for(let i=0;i<copy.length;i++) {
            yield* clock.step('ground-topology-source-edges');
            const a=copy[i],b=copy[(i+1)%copy.length];
            if(a.x===b.x&&a.z===b.z)continue;
            const edge={a,b,bounds:{minX:Math.min(a.x,b.x),minZ:Math.min(a.z,b.z),
                maxX:Math.max(a.x,b.x),maxZ:Math.max(a.z,b.z)}};
            edges.push(edge);
            const low=Math.floor(edge.bounds.minZ/cellM),high=Math.floor(edge.bounds.maxZ/cellM);
            if(high-low+1>maxCellsPerItem){reserveIndex();longZ.push(edge);continue;}
            for(let z=low;z<=high;z++) {
                yield* clock.step('ground-topology-winding-index');
                reserveIndex();let bucket=zBuckets.get(z);
                if(!bucket)zBuckets.set(z,bucket=[]);bucket.push(edge);
            }
        }
        const edgeGrid=yield* gridFor(edges);
        const result=Object.freeze({ring:Object.freeze(copy),bounds:Object.freeze(bounds),edgeGrid,zBuckets,longZ});
        copies.set(ring,result);return result;
    }
    for(const layer of layers) {
        if(!['subtract','restore'].includes(layer?.operation)||!Array.isArray(layer.regions))throw new TypeError('Invalid terrain topology operation');
        const entries=[];
        for(const region of layer.regions) {
            yield* clock.step('ground-topology-regions');
            if(++sourceCount>limits.maxSources)fail('ground-topology-capacity','Terrain topology exceeds region capacity');
            const source=yield* copyRing(region.ring), clips=[], holes=[];
            for(const ring of region.clipRings||[])clips.push(yield* copyRing(ring));
            for(const ring of region.holeRings||[])holes.push(yield* copyRing(ring));
            const minY=region.minY??null,maxY=region.maxY??null,maxYExclusive=region.maxYExclusive??false;
            const minPlane=captureOpeningLowerPlane(region.minPlane);
            if((minY!==null&&!finite(minY))||(maxY!==null&&!finite(maxY))
                ||(minY!==null&&maxY!==null&&minY>=maxY)||typeof maxYExclusive!=='boolean') {
                fail('ground-topology-source','Terrain cut height bounds must form a finite interval');
            }
            entries.push(Object.freeze({...source,clips:Object.freeze(clips),holes:Object.freeze(holes),minY,maxY,maxYExclusive,minPlane}));
        }
        const grid=yield* gridFor(entries);
        prepared.push({operation:layer.operation,grid});
    }
    clock.check();
    const api=Object.freeze({contract:'station3d-terrain-cutout-topology-v1',sourceCount,sourceVertices,indexEntries,
        *clipTriangleSteps(a,b,c,{now=()=>performance.now(),isCurrent=()=>true}={}) {
            const clock=clockFor(now,isCurrent);
            for(const point of [a,b,c])if(!finite(point?.x)||!finite(point?.z))fail('ground-topology-coordinate','Terrain triangle contains an absent coordinate');
            // The local operands were subtracted from session coordinates;
            // their cancellation error follows that coordinate scale too.
            clock.coordinateScale=Math.max(1,...[a,b,c].flatMap(p=>[Math.abs(p.x),Math.abs(p.z)]));
            clock.check();
            if(!sourceCount)return Object.freeze({unchanged:true,fragments:null});
            const bounds={minX:Math.min(a.x,b.x,c.x),minZ:Math.min(a.z,b.z,c.z),
                maxX:Math.max(a.x,b.x,c.x),maxZ:Math.max(a.z,b.z,c.z)};
            const originX=bounds.minX,originZ=bounds.minZ;
            const triangle=[a,b,c].map(p=>[p.x-originX,p.z-originZ]);
            if(cross(...triangle)===0)return Object.freeze({unchanged:true,fragments:null});
            const trianglePolygon=[[triangle]],half=Math.max(bounds.maxX-bounds.minX,bounds.maxZ-bounds.minZ)*.5;
            const centerX=(bounds.minX+bounds.maxX)*.5,centerZ=(bounds.minZ+bounds.maxZ)*.5;
            const windowPolygon=[[[[centerX-half-originX,centerZ-half-originZ],
                [centerX+half-originX,centerZ-half-originZ],[centerX+half-originX,centerZ+half-originZ],
                [centerX-half-originX,centerZ+half-originZ]]]];
            let removed=[],candidates=0;
            const normalized=new Map();
            // A bounded opening intersects this source face's actual plane.
            // Clipping its convex window by the height half-planes preserves
            // roofs/decks outside the volume; the remaining XZ Boolean and
            // triangulation are the same path used by ordinary formation cuts.
            // At most seven window vertices result, independently of source size.
            function heightWindow(minY,maxY,minPlane) {
                if(minY===null&&maxY===null&&minPlane===null)return windowPolygon;
                if(![a,b,c].every(p=>finite(p.y)))fail('ground-topology-coordinate','Height-bounded cuts require source triangle heights');
                const faceArea=cross(...triangle);
                const heightAt=p=>{
                    const wa=cross(p,triangle[1],triangle[2])/faceArea;
                    const wb=cross(triangle[0],p,triangle[2])/faceArea;
                    return wa*a.y+wb*b.y+(1-wa-wb)*c.y;
                };
                let polygon=windowPolygon[0][0].map(p=>({x:p[0],z:p[1],y:heightAt(p)})),changed=false;
                const planes=[];
                if(minY!==null)planes.push({height:minY,distance:p=>p.y-minY});
                if(maxY!==null)planes.push({height:maxY,distance:p=>maxY-p.y});
                if(minPlane!==null)planes.push({distance:p=>p.y-openingLowerPlaneHeight(minPlane,p.x+originX,p.z+originZ)});
                for(const plane of planes) {
                    if(!polygon.length)break;
                    const next=[];
                    let previous=polygon.at(-1),previousDistance=plane.distance(previous),previousInside=previousDistance>=0;
                    for(const point of polygon) {
                        const distance=plane.distance(point),inside=distance>=0;
                        if(inside!==previousInside) {
                            const t=previousDistance/(previousDistance-distance);
                            next.push({x:previous.x+(point.x-previous.x)*t,
                                z:previous.z+(point.z-previous.z)*t,
                                y:plane.height??previous.y+(point.y-previous.y)*t});
                        }
                        if(inside)next.push(point);else changed=true;
                        previous=point;previousInside=inside;previousDistance=distance;
                    }
                    polygon=next;
                }
                if(!changed)return windowPolygon;
                if(polygon.length<3)return [];
                return [[polygon.map(p=>[p.x,p.z])]];
            }
            function* clipRing(source) {
                if(normalized.has(source.ring))return normalized.get(source.ring);
                // A whole triangle has constant winding if no ring boundary
                // enters its bounding rectangle. Index actual edges first;
                // this is containment proof, not a collection of point probes.
                let boundary=false;
                for(const edge of source.edgeGrid.candidateItemsInBox(bounds.minX,bounds.minZ,bounds.maxX,bounds.maxZ)) {
                    yield* clock.step('ground-topology-boundary-candidates');
                    if(overlaps(edge.bounds,bounds)){boundary=true;break;}
                }
                if(!boundary) {
                    let winding=0;
                    for(const edges of [source.longZ,source.zBuckets.get(Math.floor(a.z/cellM))||[]])for(const {a:p,b:q} of edges) {
                        yield* clock.step('ground-topology-winding');
                        if(p.z<=a.z&&q.z>a.z&&orient2d(p.x,p.z,q.x,q.z,a.x,a.z)<0)winding++;
                        if(p.z>a.z&&q.z<=a.z&&orient2d(p.x,p.z,q.x,q.z,a.x,a.z)>0)winding--;
                    }
                    const result=winding?windowPolygon:[];normalized.set(source.ring,result);return result;
                }
                const ring=yield* clipRingToWindowSteps(source.ring,centerX,centerZ,half,{now,isCurrent});
                if(ring.length<3){normalized.set(source.ring,[]);return [];}
                const corners=[[centerX-half,centerZ-half],[centerX+half,centerZ-half],
                    [centerX+half,centerZ+half],[centerX-half,centerZ+half]];
                const closed=ring[0].x===ring.at(-1).x&&ring[0].z===ring.at(-1).z;
                const count=closed?ring.length-1:ring.length;
                const followsWindow=ring.slice(0,count).every((p,i)=>{
                    const next=ring[(i+1)%count];
                    return p.x===next.x||p.z===next.z;
                });
                if(count===4&&followsWindow&&corners.every(([x,z])=>ring.some(p=>p.x===x&&p.z===z))) {
                    normalized.set(source.ring,windowPolygon);return windowPolygon;
                }
                const local=[];
                for(const p of ring){yield* clock.step('ground-topology-localize');local.push([p.x-originX,p.z-originZ]);}
                // Sutherland-Hodgman retains winding across doubled boundary
                // connectors; the Boolean operation normalizes disconnected
                // pieces into simple polygons before triangulation.
                const result=yield* booleanSteps('union',[[[local]]],clock,limits);
                normalized.set(source.ring,result);return result;
            }
            for(const layer of prepared) {
                if(layer.operation==='restore'&&!removed.length)continue;
                const seen=new Set();
                const near=layer.grid.candidateItemsInBox(bounds.minX,bounds.minZ,bounds.maxX,bounds.maxZ);
                for(const region of near) {
                    yield* clock.step('ground-topology-candidates');
                    if(layer.operation==='subtract'&&removed===windowPolygon)break;
                    if(seen.has(region))continue;
                    seen.add(region);
                    if(!overlaps(region.bounds,bounds))continue;
                    if(region.maxYExclusive&&region.maxY!==null&&[a,b,c].every(p=>p.y>=region.maxY))continue;
                    if(++candidates>limits.maxCellCandidates)fail('ground-topology-capacity','Terrain cell exceeds region capacity');
                    const heightCut=heightWindow(region.minY,region.maxY,region.minPlane);
                    if(!heightCut.length)continue;
                    let cut=yield* clipRing(region);
                    if (cut.length && region.holes.length) {
                        for (const hole of region.holes) {
                            if (!overlaps(hole.bounds, bounds)) continue;
                            const part = yield* clipRing(hole);
                            if (part.length) cut = yield* booleanSteps('difference', [cut, part], clock, limits);
                            if (!cut.length) break;
                        }
                    }
                    if(region.clips.length&&cut.length) {
                        let clips=[];
                        for(const clip of region.clips) {
                            if(!overlaps(clip.bounds,bounds))continue;
                            const part=yield* clipRing(clip);
                            if(part.length)clips=clips.length?yield* booleanSteps('union',[clips,part],clock,limits):part;
                        }
                        cut=clips.length?yield* booleanSteps('intersection',[cut,clips],clock,limits):[];
                    }
                    if(cut.length&&heightCut!==windowPolygon)cut=cut===windowPolygon?heightCut
                        :yield* booleanSteps('intersection',[cut,heightCut],clock,limits);
                    if(cut===windowPolygon)removed=layer.operation==='restore'?[]:windowPolygon;
                    else if(cut.length)removed=layer.operation==='subtract'&&!removed.length?cut
                        :yield* booleanSteps(layer.operation==='restore'?'difference':'union',[removed,cut],clock,limits);
                }
            }
            if(!removed.length)return Object.freeze({unchanged:true,fragments:null});
            if(removed===windowPolygon)return Object.freeze({unchanged:false,fragments:[]});
            // Normalize source paths before Boolean composition, then intersect
            // the source triangle only once. Re-intersecting an already clipped
            // sloping edge creates nearly coincident double-precision edges.
            let retained=yield* booleanSteps('difference',[trianglePolygon,removed],clock,limits);
            if(retained.length===1&&retained[0].length===1) {
                const ring=retained[0][0],unique=same(ring[0],ring.at(-1))?ring.slice(0,-1):ring;
                if(unique.length===3&&triangle.every(point=>unique.some(other=>same(point,other))))return Object.freeze({unchanged:true,fragments:null});
            }
            // Exact pieces with their place on the source face. A vertex on a
            // source edge or corner says so exactly through zero weights, so
            // the receiver can give every face of that edge the same points.
            const faceArea=cross(...triangle),fragments=[];
            const altitude=[0,1,2].map(i=>{const p=triangle[(i+1)%3],q=triangle[(i+2)%3];
                return Math.abs(faceArea)/Math.hypot(q[0]-p[0],q[1]-p[1]);});
            const heights=[a,b,c].every(p=>finite(p.y));
            for(const polygon of retained)for(const ring of polygon) {
                const points=same(ring[0],ring.at(-1))?ring.slice(0,-1):ring,fragment=[];
                for(const q of points) {
                    yield* clock.step('ground-topology-fragments');
                    const w=[cross(q,triangle[1],triangle[2])/faceArea,cross(triangle[0],q,triangle[2])/faceArea];
                    w.push(1-w[0]-w[1]);
                    for(let i=0;i<3;i++) {
                        const distance=w[i]*altitude[i];
                        if(distance<-ON_EDGE_M)fail('ground-topology-boolean','Terrain piece leaves its source face');
                        if(distance<=ON_EDGE_M)w[i]=0;
                    }
                    const sum=w[0]+w[1]+w[2],weights=w.map(value=>value/sum);
                    const at=key=>weights.reduce((total,value,i)=>total+value*[a,b,c][i][key],0);
                    fragment.push({x:at('x'),z:at('z'),...(heights?{y:at('y')}:{}),weights});
                }
                if(fragment.length>=3)fragments.push(fragment);
            }
                        clock.check();return Object.freeze({unchanged:false,fragments});
        },
    });
    return api;
}
