// The world's radio station (worldProfile.radio), off unless the player turns
// it on with the header button or the session opens with ?radio=1. Nothing is
// downloaded while it is off; turned off, the stream is dropped, not paused.
// It plays only after the page's first click or key (browser autoplay rules)
// and follows the simulator's mute.

import { t, onLangChange } from '../core/i18n.js';
import { registerAudioElement, unregisterAudioElement, whenAudioUnlocked } from '../core/audio-unlock.js';
import { getWorldProvider } from '../core/api.js';
import { radioStationOf } from '../core/radio-station.js';

let buttonEl = null;
let audio = null;
let cancelAudioUnlock = null;
let on = false;
let shown = false;

function log(message) {
    console.info(`[${new Date().toISOString()}] [radio] ${message}`);
}

function iconSvg() {
    return '<svg viewBox="0 0 24 24" aria-hidden="true">'
        + '<rect x="3" y="9" width="18" height="11" rx="2" fill="none" stroke="currentColor" stroke-width="1.8"/>'
        + '<path d="m7 9 10-5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>'
        + '<circle cx="15.5" cy="14.5" r="2.4" fill="currentColor"/>'
        + '<path d="M6.5 13h4M6.5 16h4" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>';
}

function refresh() {
    if (!buttonEl) return;
    const station = radioStationOf(getWorldProvider());
    buttonEl.style.display = shown && station ? 'inline-flex' : 'none';
    if (!station) return;
    const label = t(on ? 'radio.turnOff' : 'radio.turnOn', { station: station.name });
    buttonEl.innerHTML = iconSvg();
    buttonEl.setAttribute('aria-label', label);
    buttonEl.setAttribute('aria-pressed', String(on));
    buttonEl.title = label;
    buttonEl.classList.toggle('is-on', on);
}

function stop() {
    if (!audio) return;
    const element = audio;
    audio = null;
    cancelAudioUnlock?.();
    cancelAudioUnlock = null;
    element.pause();
    element.removeAttribute('src');
    element.load();
    unregisterAudioElement(element);
}

// Turn the world's station on or off. Without a station it stays off.
export function setRadioOn(next) {
    const station = radioStationOf(getWorldProvider());
    const want = next === true && !!station;
    if (want === on) return refresh();
    on = want;
    stop();
    if (on) {
        // A fresh element each time: a live stream that errored is gone.
        const element = registerAudioElement(new Audio());
        element.preload = 'none';
        element.src = station.url;
        audio = element;
        element.addEventListener('error', () => {
            if (audio !== element) return;
            setRadioOn(false);
        }, { once: true });
        cancelAudioUnlock = whenAudioUnlocked(() => {
            if (audio !== element) return;
            const result = element.play();
            result?.catch(error => {
                if (audio !== element) return;
                log(`${station.name} did not start: ${error?.message || error}`);
                setRadioOn(false);
            });
        });
        log(`${station.name} on`);
    } else if (station) {
        log(`${station.name} off`);
    }
    refresh();
}

export function isRadioOn() {
    return on;
}

export function getRadioToggleEl() {
    if (buttonEl) return buttonEl;
    buttonEl = document.createElement('button');
    buttonEl.type = 'button';
    buttonEl.className = 'station-3d-header-sound station-3d-header-radio';
    buttonEl.addEventListener('click', () => setRadioOn(!on));
    onLangChange(refresh);
    refresh();
    return buttonEl;
}

// Shown beside the sound button, and only in a world that offers a station.
export function setRadioToggleVisible(visible) {
    shown = visible;
    refresh();
}
