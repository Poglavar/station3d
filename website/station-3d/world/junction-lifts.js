function normalizeAngleRad(a) {
    return ((a + Math.PI) % (Math.PI * 2) + Math.PI * 2) % (Math.PI * 2) - Math.PI;
}

export function applyJunctionEndpointLifts(segments, step) {
    const steps = junctionEndpointSteps(segments, step);
    let next;
    do { next = steps.next(); } while (!next.done);
    return next.value;
}

// A two-way continuation needs a shared join, a branching junction needs
// deterministic height separation. One endpoint index answers both.
export function* junctionEndpointSteps(segments, step, {
    prepareSegment = null, joinPair = null, now = () => performance.now(),
} = {}) {
    const incidentsByNode = new Map();
    let started = now();
    // Two lookups and two appends are cheaper than checking the clock
    // for every chord. Always time branching junctions with variable work.
    let checks = 0;
    for (const segment of segments) {
        prepareSegment?.(segment);
        let start = incidentsByNode.get(segment.startKey);
        if (!start) incidentsByNode.set(segment.startKey, start = []);
        start.push({ segment, endpoint: 'start', angle: 0 });
        let end = incidentsByNode.get(segment.endKey);
        if (!end) incidentsByNode.set(segment.endKey, end = []);
        end.push({ segment, endpoint: 'end', angle: 0 });
        if ((checks++ & 15) === 0 && now() - started >= .6) {
            yield { phase: 'endpoint-index' };
            started = now();
        }
    }
    checks = 0;
    for (const incidents of incidentsByNode.values()) {
        if (incidents.length === 2) {
            joinPair?.(incidents[0], incidents[1]);
        } else if (incidents.length > 2) {
            for (const incident of incidents) {
                const angle = incident.segment.angle;
                incident.angle = incident.endpoint === 'start' ? angle : normalizeAngleRad(angle + Math.PI);
            }
            incidents.sort((a, b) => (a.angle - b.angle) || a.segment.sortKey.localeCompare(b.segment.sortKey));
            const center = (incidents.length - 1) * 0.5;
            for (let i = 0; i < incidents.length; i++) {
                const lift = (i - center) * step;
                if (incidents[i].endpoint === 'start') incidents[i].segment.yStart += lift;
                else incidents[i].segment.yEnd += lift;
            }
        }
        if (((checks++ & 15) === 0 || incidents.length > 2) && now() - started >= .6) {
            yield { phase: 'junctions' };
            started = now();
        }
    }
    return segments;
}
