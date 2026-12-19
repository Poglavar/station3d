// Reduces the FPS overlay's background-activity entries — the fetching and building of the
// objects the 3D world is made of — to a single traffic-light state for the cab HUD.
//
// Pure on purpose: the overlay prints these counters as text, and the dot has to agree with it,
// so the rule that decides "still loading" lives here and is unit-tested rather than being
// re-derived inside a render loop.
//
// Note a snapshot being NON-EMPTY does not mean work is outstanding: getBackgroundActivitySnapshot
// keeps 'stream' and 'layer' entries around while they merely report `loaded` counts. Only the
// in-progress and failure counters decide the state.

const count = (value) => Math.max(0, Number(value) || 0);

export const WORLD_STATUS_COLORS = {
    loading: '#f59f00',   // amber — objects still being fetched or built
    ready:   '#37b24d',   // green — background caught up
    failed:  '#e03131',   // red — nothing outstanding, but something never arrived
};

// A tile remains pending during both download and construction. Those are
// parts of the total, even for a stream that reports only the stage counters.
function outstanding(entry) {
    return Math.max(count(entry?.pending), count(entry?.fetching) + count(entry?.building));
}

function errors(entry) {
    return count(entry?.failed) + count(entry?.fetchFailed) + count(entry?.buildFailed);
}

export function computeWorldStatus(entries) {
    let pending = 0;
    let retrying = 0;
    let failed = 0;

    for (const entry of entries || []) {
        pending += outstanding(entry);
        retrying += count(entry?.retrying);
        failed += errors(entry);
    }

    const state = (pending > 0 || retrying > 0)
        ? 'loading'
        : (failed > 0 ? 'failed' : 'ready');

    return { state, pending, retrying, failed };
}

// Group related queues under stable, translatable names. Internal job IDs,
// compiler labels and tile keys stay in the diagnostics overlay.
function activityGroup(label) {
    if (/^electrification/.test(label)) return 'wires';
    if (/^rail|^track/.test(label)) return 'rail';
    if (/^facade|^street-facing/.test(label)) return 'facades';
    if (/^planned|^proposal/.test(label)) return 'plans';
    if (/building/.test(label)) return 'buildings';
    if (/^curb/.test(label)) return 'curbs';
    if (/road|street/.test(label)) return 'roads';
    if (/terrain|ground|surface/.test(label)) return 'terrain';
    if (/^water/.test(label)) return 'water';
    if (/^decor|^tree/.test(label)) return 'decor';
    if (/^tile/.test(label)) return 'tiles';
    if (/^startup/.test(label)) return 'layers';
    return 'scene';
}

// Request idle readers only while the panel is open. The green summary counts
// loaded source tiles and active layers separately from unfinished work.
export function worldStatusDetails(entries, status) {
    const rows = new Map();
    function add(group, stage, n) {
        if (!n) return;
        if (!rows.has(group)) rows.set(group, new Map());
        const stages = rows.get(group);
        const row = stages.get(stage) || { group, stage, count: 0 };
        row.count += n;
        stages.set(stage, row);
    }
    for (const entry of entries) {
        if (status.state === 'ready') {
            if (entry.kind === 'stream') add('tiles', 'loaded', count(entry.loaded));
            if (entry.kind === 'layer') add('layers', 'loaded', count(entry.loaded));
            continue;
        }
        const group = activityGroup(entry.label);
        const fetching = count(entry.fetching);
        const building = count(entry.building);
        const remaining = outstanding(entry) - fetching - building;
        add(group, 'fetching', fetching);
        add(group, 'building', building);
        add(group, entry.stalled ? 'waiting' : entry.kind === 'stream' ? 'queued' : 'building', remaining);
        add(group, 'retrying', count(entry.retrying));
        // A failed tile being retried is one job, not two failures.
        add(group, 'failed', Math.max(0, errors(entry) - count(entry.retrying)));
    }
    // Keep each group's stages together as its pending count rises and falls.
    return [...rows.values()].flatMap(stages => [...stages.values()]);
}

// Tooltip text. Says what is outstanding rather than just that something is — the overlay is the
// place for the full breakdown, this is the one-line version.
//
// The translator is injected rather than imported so this module stays pure and
// free of the i18n module's window listener: callers in the browser pass t()
// from core/i18n.js, tests pass a stub and assert on keys and counts.
export function worldStatusLabel(status, translate) {
    if (!status) return '';
    const t = typeof translate === 'function' ? translate : ((key) => key);
    if (status.state === 'loading') {
        const parts = [];
        if (status.pending > 0) parts.push(t('status.loadingPending', { n: status.pending }));
        if (status.retrying > 0) parts.push(t('status.loadingRetrying', { n: status.retrying }));
        if (status.failed > 0) parts.push(t('status.loadingFailed', { n: status.failed }));
        return t('status.loading', { parts: parts.join(', ') });
    }
    if (status.state === 'failed') {
        return t('status.partial', { n: status.failed });
    }
    return t('status.ready');
}
