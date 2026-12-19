import { t, onLangChange } from '../core/i18n.js';
import { clockLabel } from '../core/time-of-day.js';

// Move the original controls so shortcuts, capabilities, mute and share
// feedback still have one owner. Restore them on exit, including a switch
// straight to a cab or a campaign in the same page.
export function mountExplorerControls(close, actions, view) {
    const header = close.parentElement;
    const trigger = document.createElement('button');
    trigger.type = 'button';
    trigger.className = 'station-3d-more';
    trigger.innerHTML = '<svg aria-hidden="true" viewBox="0 0 24 24" fill="currentColor"><circle cx="5" cy="12" r="2"/><circle cx="12" cy="12" r="2"/><circle cx="19" cy="12" r="2"/></svg>';
    trigger.setAttribute('aria-haspopup', 'dialog');
    trigger.setAttribute('aria-expanded', 'false');
    const panel = document.createElement('dialog');
    panel.id = 'station3DMore';
    panel.className = 'station-3d-options';
    trigger.setAttribute('aria-controls', panel.id);
    panel.innerHTML = `
      <div class="s3d-options-title"><strong></strong><button type="button" data-dismiss>×</button></div>
      <button type="button" role="switch" class="s3d-options-plan">
        <span><b></b><small></small></span><i aria-hidden="true"></i>
      </button>
      <div class="s3d-options-clock">
        <div><label for="station3DHour"></label><output for="station3DHour"></output><button type="button" data-live></button></div>
        <input id="station3DHour" type="range" min="0" max="1439" step="1">
        <div aria-hidden="true"><span>00</span><span>06</span><span>12</span><span>18</span><span>24</span></div>
      </div>
      <div class="s3d-options-actions"></div>`;
    const get = selector => panel.querySelector(selector);
    const plan = get('[role=switch]');
    const range = get('input');
    const live = get('[data-live]');
    const dismiss = get('[data-dismiss]');
    const list = get('.s3d-options-actions');
    const previous = [];
    for (const action of actions) {
        if (!action) continue;
        const marker = document.createComment('header action');
        action.before(marker);
        previous.push([action, marker]);
        list.append(action);
    }
    function translate() {
        trigger.title = get('strong').textContent = t('more.title');
        trigger.setAttribute('aria-label', trigger.title);
        panel.setAttribute('aria-label', trigger.title);
        dismiss.setAttribute('aria-label', t('more.close'));
        get('b').textContent = view.plannedBuildingsLabel || t('more.plans');
        reflectPlan();
        get('label').textContent = t('more.time');
        live.textContent = t('more.now');
    }
    let planned = view.planned;
    let loading = false;
    function reflectPlan() {
        plan.setAttribute('aria-checked', String(planned));
        plan.setAttribute('aria-busy', String(loading));
        get('small').textContent = t(loading ? 'more.loading' : planned ? 'more.present' : 'more.compare');
    }
    translate();
    const unsubscribe = onLangChange(translate);
    plan.hidden = !view.available;
    function reflectClock() {
        const hour = view.hour();
        const text = clockLabel(hour);
        range.value = String(Math.round(hour * 60));
        range.setAttribute('aria-valuetext', text);
        get('output').value = text;
        live.setAttribute('aria-pressed', String(view.realTime()));
    }
    range.addEventListener('input', () => {
        view.setHour(range.valueAsNumber / 60, false);
        reflectClock();
    });
    range.addEventListener('change', () => view.setHour(range.valueAsNumber / 60, true));
    live.addEventListener('click', () => {
        view.setHour(null, true);
        reflectClock();
    });
    function hide() {
        if (panel.open) panel.close();
        trigger.setAttribute('aria-expanded', 'false');
    }
    trigger.addEventListener('click', () => {
        if (document.pointerLockElement) document.exitPointerLock();
        reflectClock();
        panel.showModal();
        trigger.setAttribute('aria-expanded', 'true');
    });
    dismiss.addEventListener('click', hide);
    plan.addEventListener('click', () => view.compare(!planned));
    list.addEventListener('click', e => {
        if (e.target.closest('button:not([data-cab-lang-toggle],.station-3d-header-radio)')) hide();
    });
    panel.addEventListener('pointerdown', e => {
        if (e.target !== panel) return;
        const rect = panel.getBoundingClientRect();
        if (e.clientX < rect.left || e.clientX > rect.right || e.clientY < rect.top || e.clientY > rect.bottom) hide();
    });
    panel.addEventListener('keydown', e => e.stopPropagation());
    panel.addEventListener('close', () => trigger.setAttribute('aria-expanded', 'false'));
    header.classList.add('with-explorer-options');
    close.before(trigger, panel);
    return {
        setPlan(state) {
            planned = state.enabled;
            loading = state.loading;
            reflectPlan();
        },
        escape() {
            if (!panel.open) return false;
            hide();
            return true;
        },
        dispose() {
            hide();
            unsubscribe();
            for (const [action, marker] of previous) {
                if (marker.parentElement) marker.replaceWith(action);
                else action.remove();
            }
            trigger.remove();
            panel.remove();
            header.classList.remove('with-explorer-options');
        },
    };
}
