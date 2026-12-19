// Reuse the background readers of the performance overlay. Only build
// detail rows and request idle counters while the popover is visible.
import { getBackgroundActivitySnapshot } from '../core/background-activity.js';
import { t } from '../core/i18n.js';
import { computeWorldStatus, worldStatusLabel, worldStatusDetails, worldLoadingProgress, WORLD_STATUS_COLORS } from '../core/world-status.js';
import { onBeforeRender } from '../scene/animate.js';

const SAMPLE_INTERVAL_MS = 250;
let dotEl, panel, unregisterHook;
let lastSampleMs = 0;
let expanded = false;

function positionPanel() {
    const rect = dotEl.getBoundingClientRect();
    panel.style.setProperty('--anchor-x', (rect.left + rect.width / 2) + 'px');
    panel.style.setProperty('--anchor-y', (rect.bottom + 8) + 'px');
}

function sample() {
    const now = performance.now();
    if (now - lastSampleMs < SAMPLE_INTERVAL_MS) return;
    lastSampleMs = now;
    refreshWorldStatusDot();
}

export function refreshWorldStatusDot() {
    const entries = getBackgroundActivitySnapshot({ includeIdle: expanded });
    const status = computeWorldStatus(entries);
    if (!dotEl) return status;
    if (dotEl.dataset.state !== status.state) {
        dotEl.dataset.state = status.state;
        dotEl.style.setProperty('--status-color', WORLD_STATUS_COLORS[status.state]);
    }
    const label = worldStatusLabel(status, t);
    if (dotEl.title !== label) {
        dotEl.title = label;
        dotEl.setAttribute('aria-label', label);
    }
    if (!expanded) return status;
    const heading = t('status.heading.' + status.state);
    const title = panel.querySelector('strong');
    if (title.textContent !== heading) title.textContent = heading;
    const progress = worldLoadingProgress(entries, status);
    const counter = panel.querySelector('header b');
    const remaining = progress ? t('status.remaining', { n: progress.remaining }) : '';
    if (counter.textContent !== remaining) counter.textContent = remaining;
    const list = panel.querySelector('ul');
    const rows = worldStatusDetails(entries, status);
    if (progress?.total) {
        rows.unshift({ group: 'tiles', stage: 'loaded', count: `${progress.loaded} / ${progress.total}` });
    }
    // Keep the list and scroll position stable while the counts change.
    rows.forEach(({ group, stage, count }, i) => {
        let line = list.children[i];
        if (!line) {
            line = document.createElement('li');
            line.innerHTML = '<span></span><small></small><b></b>';
            list.append(line);
        }
        const text = [t('status.group.' + group), t('status.stage.' + stage), String(count)];
        text.forEach((value, j) => {
            if (line.children[j].textContent !== value) line.children[j].textContent = value;
        });
    });
    while (list.children.length > rows.length) list.lastChild.remove();
    return status;
}

function createStatusControl() {
    dotEl = document.createElement('button');
    dotEl.type = 'button';
    dotEl.className = 'station-3d-world-status';
    panel = document.createElement('div');
    panel.className = 's3d-world-details';
    panel.id = 'station3DWorldDetails';
    panel.popover = 'auto';
    panel.setAttribute('role', 'region');
    panel.setAttribute('aria-labelledby', 'station3DWorldHeading');
    panel.innerHTML = '<header><strong id="station3DWorldHeading" aria-live="polite"></strong><b></b></header><ul></ul>';
    dotEl.setAttribute('aria-controls', panel.id);
    dotEl.setAttribute('aria-expanded', 'false');
    dotEl.popoverTargetElement = panel;
    panel.addEventListener('beforetoggle', event => {
        expanded = event.newState === 'open';
        dotEl.setAttribute('aria-expanded', String(expanded));
        if (expanded) {
            positionPanel();
            window.addEventListener('resize', positionPanel);
            refreshWorldStatusDot();
        } else {
            window.removeEventListener('resize', positionPanel);
        }
    });
}

export function getWorldStatusDotEl() {
    if (!dotEl) createStatusControl();
    if (!panel.isConnected) document.getElementById('station3DModal').append(panel);
    if (!unregisterHook) {
        unregisterHook = onBeforeRender(sample);
        refreshWorldStatusDot();
    }
    dotEl.hidden = false;
    return dotEl;
}

export function stopWorldStatusDot() {
    if (expanded) panel.hidePopover();
    if (dotEl) dotEl.hidden = true;
    unregisterHook?.();
    unregisterHook = null;
    lastSampleMs = 0;
}
