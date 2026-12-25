// Sparse symmetric positive-definite solver: greedy minimum-degree ordering plus
// an up-looking LDL^T factorisation. Road and rail graphs are long chains with few
// junctions, so the factor stays almost as sparse as the graph itself.

// `adjacency[i]` is a Set of the off-diagonal neighbours of row i (symmetric).
export function minimumDegreeOrder(adjacency) {
    const n = adjacency.length;
    const adj = adjacency.map(s => new Set(s));
    const buckets = [];
    const push = (i) => {
        const d = adj[i].size;
        (buckets[d] || (buckets[d] = [])).push(i);
    };
    for (let i = 0; i < n; i += 1) push(i);
    const done = new Uint8Array(n);
    const order = new Int32Array(n);
    let count = 0;
    let d = 0;
    while (count < n) {
        while (!buckets[d] || buckets[d].length === 0) d += 1;
        const v = buckets[d].pop();
        // A node re-enters the queue each time its degree changes; skip stale entries.
        if (done[v] || adj[v].size !== d) continue;
        done[v] = 1;
        order[count] = v;
        count += 1;
        const nb = [...adj[v]];
        for (const u of nb) {
            const au = adj[u];
            au.delete(v);
            for (const w of nb) if (w !== u) au.add(w);
        }
        for (const u of nb) {
            push(u);
            if (adj[u].size < d) d = adj[u].size;
        }
        adj[v] = null;
    }
    return order;
}

// Builds a reusable factoriser for a fixed sparsity pattern.
//   n        number of unknowns
//   rowsI/J  coordinates of the lower or upper off-diagonal entries (each pair once, may repeat)
export function createLdlSolver(n, rowsI, rowsJ) {
    const adjacency = Array.from({ length: n }, () => new Set());
    for (let k = 0; k < rowsI.length; k += 1) {
        const i = rowsI[k];
        const j = rowsJ[k];
        if (i === j) continue;
        adjacency[i].add(j);
        adjacency[j].add(i);
    }
    const order = minimumDegreeOrder(adjacency);
    const inv = new Int32Array(n);
    for (let k = 0; k < n; k += 1) inv[order[k]] = k;

    // Permuted strict upper triangle in compressed columns.
    const colPtr = new Int32Array(n + 1);
    for (let i = 0; i < n; i += 1) {
        const pi = inv[i];
        for (const j of adjacency[i]) if (inv[j] < pi) colPtr[pi + 1] += 1;
    }
    for (let k = 0; k < n; k += 1) colPtr[k + 1] += colPtr[k];
    const rowIdx = new Int32Array(colPtr[n]);
    const fill = colPtr.slice();
    const slot = new Map();
    for (let i = 0; i < n; i += 1) {
        const pi = inv[i];
        for (const j of adjacency[i]) {
            const pj = inv[j];
            if (pj >= pi) continue;
            slot.set(pi * n + pj, fill[pi]);
            rowIdx[fill[pi]] = pj;
            fill[pi] += 1;
        }
    }
    const entrySlot = new Int32Array(rowsI.length);
    for (let k = 0; k < rowsI.length; k += 1) {
        const a = inv[rowsI[k]];
        const b = inv[rowsJ[k]];
        entrySlot[k] = a === b ? -1 : slot.get(a > b ? a * n + b : b * n + a);
    }

    // Symbolic analysis: elimination tree and column counts.
    const parent = new Int32Array(n);
    const flag = new Int32Array(n);
    const lnz = new Int32Array(n);
    for (let k = 0; k < n; k += 1) {
        parent[k] = -1;
        flag[k] = k;
        for (let p = colPtr[k]; p < colPtr[k + 1]; p += 1) {
            for (let i = rowIdx[p]; flag[i] !== k; i = parent[i]) {
                if (parent[i] === -1) parent[i] = k;
                lnz[i] += 1;
                flag[i] = k;
            }
        }
    }
    const lp = new Int32Array(n + 1);
    for (let k = 0; k < n; k += 1) lp[k + 1] = lp[k] + lnz[k];
    const li = new Int32Array(lp[n]);
    const lx = new Float64Array(lp[n]);
    const dInv = new Float64Array(n);
    const values = new Float64Array(rowIdx.length);
    const diag = new Float64Array(n);
    const work = new Float64Array(n);

    return {
        factorNonZeros: lp[n],
        // `offDiag[k]` is the value of entry k; repeated coordinates are summed.
        factorize(diagonal, offDiag) {
            values.fill(0);
            for (let i = 0; i < n; i += 1) diag[inv[i]] = diagonal[i];
            for (let k = 0; k < entrySlot.length; k += 1) {
                if (entrySlot[k] >= 0) values[entrySlot[k]] += offDiag[k];
                else diag[inv[rowsI[k]]] += 2 * offDiag[k];
            }
            const y = new Float64Array(n);
            const pattern = new Int32Array(n);
            lnz.fill(0);
            flag.fill(-1);
            for (let k = 0; k < n; k += 1) {
                let top = n;
                flag[k] = k;
                for (let p = colPtr[k]; p < colPtr[k + 1]; p += 1) {
                    let i = rowIdx[p];
                    y[i] += values[p];
                    let len = 0;
                    for (; flag[i] !== k; i = parent[i]) {
                        pattern[len] = i;
                        len += 1;
                        flag[i] = k;
                    }
                    while (len > 0) {
                        top -= 1;
                        len -= 1;
                        pattern[top] = pattern[len];
                    }
                }
                let dk = diag[k];
                for (; top < n; top += 1) {
                    const i = pattern[top];
                    const yi = y[i];
                    y[i] = 0;
                    const end = lp[i] + lnz[i];
                    for (let p = lp[i]; p < end; p += 1) y[li[p]] -= lx[p] * yi;
                    const lki = yi * dInv[i];
                    dk -= lki * yi;
                    li[end] = k;
                    lx[end] = lki;
                    lnz[i] += 1;
                }
                // Guard against near-zero pivots on ill-conditioned disconnected subgraphs.
                dInv[k] = 1 / Math.max(1e-12, dk);
            }
        },
        solve(rhs, out) {
            const x = work;
            for (let k = 0; k < n; k += 1) x[k] = rhs[order[k]];
            for (let j = 0; j < n; j += 1) {
                const xj = x[j];
                if (xj !== 0) for (let p = lp[j]; p < lp[j + 1]; p += 1) x[li[p]] -= lx[p] * xj;
            }
            for (let j = n - 1; j >= 0; j -= 1) {
                let s = x[j] * dInv[j];
                for (let p = lp[j]; p < lp[j + 1]; p += 1) s -= lx[p] * x[li[p]];
                x[j] = s;
            }
            for (let k = 0; k < n; k += 1) out[order[k]] = x[k];
            return out;
        },
    };
}
