// Solid lines as the driving rules see them. Mapped lanes and permitted turns can
// lead across a solid marking; whoever follows them breaks no rule, so the line
// does not count where such a path crosses it. Nor does a lone stub of paint
// between two junctions.

const LANE_HALF_WIDTH_M = 1.75;
const SAMPLE_M = 0.5;
const CELL_M = 32;
// A shorter piece reads as a line only where it joins another one.
const MIN_LINE_M = 4.5;
const JOIN_M = 0.6;

function segmentsCross(a, b, c, d) {
    const side = (u, v, p) => (v[0] - u[0]) * (p.z - u[1]) - (v[1] - u[1]) * (p.x - u[0]);
    const sideLine = (u, v, p) => (v.x - u.x) * (p[1] - u.z) - (v.z - u.z) * (p[0] - u.x);
    return side(a, b, c) * side(a, b, d) < 0 && sideLine(c, d, a) * sideLine(c, d, b) < 0;
}

function pathCrossesLine(path, line) {
    for (let i = 1; i < path.length; i += 1) {
        for (let k = 1; k < line.length; k += 1) {
            if (segmentsCross(path[i - 1], path[i], line[k - 1], line[k])) return true;
        }
    }
    return false;
}

function distanceToPath(point, path) {
    let best = Infinity;
    for (let i = 1; i < path.length; i += 1) {
        const [ax, az] = path[i - 1];
        const dx = path[i][0] - ax;
        const dz = path[i][1] - az;
        const lengthSq = dx * dx + dz * dz;
        const t = lengthSq > 0
            ? Math.max(0, Math.min(1, ((point.x - ax) * dx + (point.z - az) * dz) / lengthSq))
            : 0;
        best = Math.min(best, Math.hypot(point.x - ax - dx * t, point.z - az - dz * t));
    }
    return best;
}

function resample(line) {
    const points = [line[0]];
    for (let k = 1; k < line.length; k += 1) {
        const a = line[k - 1];
        const b = line[k];
        const pieces = Math.max(1, Math.ceil(Math.hypot(b.x - a.x, b.z - a.z) / SAMPLE_M));
        for (let n = 1; n <= pieces; n += 1) {
            points.push({ x: a.x + (b.x - a.x) * (n / pieces), z: a.z + (b.z - a.z) * (n / pieces) });
        }
    }
    return points;
}

function lengthOf(points) {
    return points.reduce((sum, p, i) => (i ? sum + Math.hypot(p.x - points[i - 1].x, p.z - points[i - 1].z) : 0), 0);
}

function cellsOf(points, xOf, zOf) {
    let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
    for (const point of points) {
        minX = Math.min(minX, xOf(point)); maxX = Math.max(maxX, xOf(point));
        minZ = Math.min(minZ, zOf(point)); maxZ = Math.max(maxZ, zOf(point));
    }
    const cells = [];
    for (let cx = Math.floor(minX / CELL_M); cx <= Math.floor(maxX / CELL_M); cx += 1) {
        for (let cz = Math.floor(minZ / CELL_M); cz <= Math.floor(maxZ / CELL_M); cz += 1) {
            cells.push(`${cx}:${cz}`);
        }
    }
    return cells;
}

function withoutStubs(lines) {
    const ends = lines.flatMap(line => [line.points[0], line.points.at(-1)].map(point => ({ line, point })));
    const cellOf = v => Math.floor(v / JOIN_M);
    const endsByCell = new Map();
    for (const end of ends) {
        const key = `${cellOf(end.point.x)}:${cellOf(end.point.z)}`;
        if (!endsByCell.has(key)) endsByCell.set(key, []);
        endsByCell.get(key).push(end);
    }
    const joinsAnother = (line, point) => {
        for (let dx = -1; dx <= 1; dx += 1) {
            for (let dz = -1; dz <= 1; dz += 1) {
                const near = endsByCell.get(`${cellOf(point.x) + dx}:${cellOf(point.z) + dz}`) || [];
                if (near.some(end => end.line !== line
                    && Math.hypot(end.point.x - point.x, end.point.z - point.z) < JOIN_M)) return true;
            }
        }
        return false;
    };
    return lines.filter(line => lengthOf(line.points) >= MIN_LINE_M
        || joinsAnother(line, line.points[0]) || joinsAnother(line, line.points.at(-1)));
}

// solidLines: [{ points: [{ x, z }, …], … }], paths: [[[x, z], …], …].
export function openSolidLines(solidLines, paths) {
    const pathsByCell = new Map();
    for (const path of paths) {
        for (const cell of cellsOf(path, p => p[0], p => p[1])) {
            if (!pathsByCell.has(cell)) pathsByCell.set(cell, []);
            pathsByCell.get(cell).push(path);
        }
    }
    return withoutStubs(solidLines.flatMap(line => {
        const nearby = new Set(cellsOf(line.points, p => p.x, p => p.z).flatMap(cell => pathsByCell.get(cell) || []));
        const crossing = [...nearby].filter(path => pathCrossesLine(path, line.points));
        if (!crossing.length) return [line];
        const kept = [];
        let run = [];
        for (const point of resample(line.points)) {
            if (crossing.some(path => distanceToPath(point, path) < LANE_HALF_WIDTH_M)) {
                if (run.length > 1) kept.push({ ...line, points: run });
                run = [];
            } else {
                run.push(point);
            }
        }
        if (run.length > 1) kept.push({ ...line, points: run });
        return kept;
    }));
}
