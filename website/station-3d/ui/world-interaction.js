// Small world interactions share a menu, independent of campaign presentation.
import { modalEl } from './modal.js';
import { t } from '../core/i18n.js';
let menu = null;
let previousFocus = null;
let onClose = null;
export const worldChoicesOpen = () => !!menu;
// The menu swallows key-ups while it is open, so a movement key held when it
// opens, or pressed under it, would still be down when it closes. The session
// registers how to release held input, and that runs at both ends of the menu.
let releaseHeldInput = () => {};
export function onWorldChoicesInputBoundary(release) {
    releaseHeldInput = typeof release === 'function' ? release : () => {};
}
function shield(event) {
    if (!menu) return;
    if (event.key === 'Escape' && event.type === 'keydown') { event.preventDefault(); closeWorldChoices(); }
    if (event.key === 'Tab' && event.type === 'keydown' && menu) {
        event.preventDefault();
        const buttons = [...menu.querySelectorAll('button')];
        const index = buttons.indexOf(document.activeElement);
        buttons[(index + (event.shiftKey ? -1 : 1) + buttons.length) % buttons.length]?.focus();
    }
    // Keep keyboard activation and tab navigation in the dialog, but never
    // pass a held movement/E key through to the world underneath it.
    if (!['Tab', 'Enter', ' '].includes(event.key)) event.preventDefault();
    event.stopPropagation();
}
export function closeWorldChoices() {
    if (!menu) return;
    menu.remove(); menu = null;
    releaseHeldInput();
    const finish = onClose; onClose = null; finish?.();
    window.removeEventListener('keydown', shield, true);
    window.removeEventListener('keyup', shield, true);
    previousFocus?.focus?.(); previousFocus = null;
}
export function showWorldChoices({ title, text = '', choices = [], dismissLabel = null, onDismiss = null }) {
    closeWorldChoices();
    previousFocus = document.activeElement;
    onClose = onDismiss;
    menu = document.createElement('div');
    menu.className = 's3d-world-menu';
    menu.setAttribute('role', 'dialog');
    menu.setAttribute('aria-modal', 'true');
    menu.setAttribute('aria-label', title);
    const heading = document.createElement('strong'); heading.textContent = title; menu.append(heading);
    if (text) { const paragraph = document.createElement('p'); paragraph.textContent = text; menu.append(paragraph); }
    for (const choice of [...choices, { label: dismissLabel || t('world.leave'), action: closeWorldChoices }]) {
        const button = document.createElement('button');
        button.type = 'button'; button.textContent = choice.label;
        button.onclick = event => { event.stopPropagation(); choice.action(); };
        menu.append(button);
    }
    for (const type of ['pointerdown', 'pointerup', 'click', 'wheel']) menu.addEventListener(type, e => e.stopPropagation());
    (modalEl || document.body).append(menu);
    window.addEventListener('keydown', shield, true);
    window.addEventListener('keyup', shield, true);
    releaseHeldInput();
    menu.querySelector('button')?.focus();
}
