// Persistent non-modal notice for shared tunnel bores where replacing one
// corridor also displaces an adjacent co-bored siding track. Modeled on
// ui/coverage-notice.js with semantic HTML and external styles in ui/shell.css.

import { t, onLangChange } from '../core/i18n.js';
import { containerEl } from './modal.js';

let noticeEl = null;
let textEl = null;
let actionBtnEl = null;
let dismissBtnEl = null;
let currentState = null;
let dismissedSignature = '';
let langBound = false;

function render() {
    if (!noticeEl || !currentState) return;
    const key = currentState.displaced
        ? 'replacement.coBored.displaced'
        : 'replacement.coBored.retained';
    const actionKey = currentState.displaced
        ? 'replacement.coBored.retainAction'
        : 'replacement.coBored.displaceAction';
    textEl.textContent = t(key, { n: currentState.count });
    actionBtnEl.textContent = t(actionKey);
    dismissBtnEl.setAttribute('aria-label', t('replacement.coBored.dismiss'));
    dismissBtnEl.title = t('replacement.coBored.dismiss');
}

export function showCoBoredReplacementNotice({
    count = 1,
    signature = '',
    displaced = true,
    onToggle = null,
} = {}, mountEl = containerEl) {
    if (!(count > 0)) {
        hideCoBoredReplacementNotice();
        return null;
    }
    const sig = String(signature || count);
    if (dismissedSignature && dismissedSignature === sig && currentState?.displaced === displaced) {
        return noticeEl;
    }
    currentState = { count, signature: sig, displaced: Boolean(displaced), onToggle };
    if (!noticeEl) {
        if (!mountEl) return null;
        noticeEl = document.createElement('div');
        noticeEl.className = 'station-3d-replacement-notice';
        noticeEl.setAttribute('role', 'status');
        noticeEl.setAttribute('aria-live', 'polite');

        textEl = document.createElement('span');
        textEl.className = 'station-3d-replacement-notice-text';

        actionBtnEl = document.createElement('button');
        actionBtnEl.type = 'button';
        actionBtnEl.className = 'station-3d-replacement-notice-action';
        actionBtnEl.addEventListener('click', () => {
            dismissedSignature = '';
            currentState?.onToggle?.();
        });

        dismissBtnEl = document.createElement('button');
        dismissBtnEl.type = 'button';
        dismissBtnEl.className = 'station-3d-replacement-notice-dismiss';
        dismissBtnEl.textContent = '×';
        dismissBtnEl.addEventListener('click', () => {
            dismissedSignature = currentState?.signature || '';
            hideCoBoredReplacementNotice();
        });

        noticeEl.append(textEl, actionBtnEl, dismissBtnEl);
        mountEl.appendChild(noticeEl);
        if (!langBound) {
            langBound = true;
            onLangChange(render);
        }
    }
    noticeEl.classList.remove('hidden');
    render();
    return noticeEl;
}

export function hideCoBoredReplacementNotice({ resetDismissed = false } = {}) {
    if (resetDismissed) {
        dismissedSignature = '';
        currentState = null;
    }
    if (noticeEl) noticeEl.classList.add('hidden');
}
