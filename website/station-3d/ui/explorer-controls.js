import { getWorldAttributions, getWorldProvider } from '../core/api.js';
import { getSessionHost } from '../core/session-host.js';
import { t, onLangChange } from '../core/i18n.js';
import { clockLabel } from '../core/time-of-day.js';

function creditList(list, entries) {
    function appendText(parent, name, url) {
        if (!url) return parent.append(name);
        const link = document.createElement('a');
        link.href = url;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        link.textContent = name;
        parent.append(link);
    }
    for (const entry of entries) {
        const item = document.createElement('li');
        appendText(item, entry.name, entry.url);
        if (entry.license) {
            item.append(' · ');
            appendText(item, entry.license, entry.licenseUrl);
        }
        list.append(item);
    }
}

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
      <div class="s3d-options-title">
        <button type="button" data-back hidden>‹</button><strong></strong>
        <button type="button" data-dismiss>×</button>
      </div>
      <div data-settings>
      <button type="button" role="switch" class="s3d-options-plan">
        <span><b></b><small></small></span><i aria-hidden="true"></i>
      </button>
      <div class="s3d-options-clock">
        <div><label for="station3DHour"></label><output for="station3DHour"></output><button type="button" data-live></button></div>
        <input id="station3DHour" type="range" min="0" max="1439" step="1">
        <div aria-hidden="true"><span>00</span><span>06</span><span>12</span><span>18</span><span>24</span></div>
      </div>
      <div class="s3d-options-actions"></div>
      <button class="s3d-about-button" type="button"><span aria-hidden="true">ⓘ</span><span></span></button>
      </div>
      <section class="s3d-about" hidden>
        <p></p>
        <div data-projects><h4></h4><ul></ul></div>
        <h4 data-sources></h4><ul data-credits></ul>
      </section>`;
    const get = selector => panel.querySelector(selector);
    const plan = get('[role=switch]');
    const range = get('input');
    const live = get('[data-live]');
    const dismiss = get('[data-dismiss]');
    const list = get('.s3d-options-actions');
    const about = get('.s3d-about');
    const info = get('.s3d-about-button');
    const back = get('[data-back]');
    const projects = getSessionHost().explorerControls.projects;
    get('[data-projects]').hidden = !projects.length;
    creditList(get('[data-projects] ul'), projects);
    const previous = [];
    for (const action of actions) {
        if (!action) continue;
        const marker = document.createComment('header action');
        action.before(marker);
        previous.push([action, marker]);
        list.append(action);
    }
    for (const { icon, label, onSelect } of getSessionHost().explorerControls.actions) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 's3d-host-action';
        button.textContent = icon;
        button.setAttribute('aria-label', label);
        button.addEventListener('click', onSelect);
        list.prepend(button);
    }
    function translate() {
        trigger.title = t('more.title');
        trigger.setAttribute('aria-label', trigger.title);
        reflectHeading();
        info.lastElementChild.textContent = t('more.about');
        back.setAttribute('aria-label', t('about.back'));
        get('.s3d-about p').textContent = t('about.body');
        get('[data-projects] h4').textContent = t('about.projects');
        get('[data-sources]').textContent = t('about.sources');
        const sources = get('[data-credits]');
        sources.replaceChildren();
        creditList(sources, [...getWorldAttributions(),
            // Credited only where it is used: a product can switch live weather off.
            ...(getWorldProvider().liveWeather === false ? []
                : [{ name: 'Open-Meteo · ' + t('about.weather'), url: 'https://open-meteo.com/' }])]);
        dismiss.setAttribute('aria-label', t('more.close'));
        get('b').textContent = view.plannedBuildingsLabel || t('more.plans');
        reflectPlan();
        get('label').textContent = t('more.time');
        live.textContent = t('more.now');
    }
    function reflectHeading() {
        const title = t(about.hidden ? 'more.title' : 'more.about');
        get('strong').textContent = title;
        panel.setAttribute('aria-label', title);
    }
    function showAbout(visible) {
        about.hidden = back.hidden = !visible;
        get('[data-settings]').hidden = visible;
        panel.scrollTop = 0;
        reflectHeading();
        if (panel.open) (visible ? back : info).focus();
    }
    info.addEventListener('click', () => showAbout(true));
    back.addEventListener('click', () => showAbout(false));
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
        showAbout(false);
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
            if (!about.hidden) showAbout(false);
            else hide();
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
