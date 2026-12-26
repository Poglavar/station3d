// Shared click-to-copy helper for ephemeral toasts, notices, and HUD info pills.

function legacyCopyText(text) {
    if (typeof document === 'undefined' || !document.body) return false;
    const previousFocus = document.activeElement;
    const field = document.createElement('textarea');
    field.value = text;
    field.setAttribute('readonly', '');
    field.style.position = 'fixed';
    field.style.top = '0';
    field.style.opacity = '0';
    document.body.append(field);
    field.select();
    try {
        return Boolean(document.execCommand?.('copy'));
    } catch {
        return false;
    } finally {
        field.remove();
        previousFocus?.focus?.({ preventScroll: true });
    }
}

export async function copyTextToClipboard(text) {
    const clean = String(text || '').trim();
    if (!clean) return false;
    try {
        if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
            await navigator.clipboard.writeText(clean);
            return true;
        }
    } catch {
        // Fall through to legacyCopyText when clipboard API is denied or unavailable.
    }
    return legacyCopyText(clean);
}

const resetTimers = new WeakMap();

export function flashCopiedState(element, ok, durationMs = 1200) {
    if (!element?.dataset) return;
    clearTimeout(resetTimers.get(element));
    delete element.dataset.copied;
    delete element.dataset.copyFailed;
    if (ok) element.dataset.copied = 'true';
    else element.dataset.copyFailed = 'true';
    resetTimers.set(element, setTimeout(() => {
        delete element.dataset.copied;
        delete element.dataset.copyFailed;
    }, durationMs));
}

export function attachClickToCopy(element, {
    getText = () => element?.textContent || '',
    ignoreSelector = 'button, a',
    onCopied = null,
    durationMs = 1200,
    tooltip = 'Click to copy',
} = {}) {
    if (!element) return () => {};
    element.dataset.copyable = 'true';
    if (!element.title && tooltip) element.title = tooltip;
    if (element.tabIndex < 0) element.tabIndex = 0;

    const handleCopy = async (event) => {
        if (ignoreSelector && event?.target !== element && event?.target?.closest?.(ignoreSelector)) {
            return;
        }
        const text = String(getText(event) || '').trim();
        if (!text) return;
        event?.stopPropagation?.();
        const ok = await copyTextToClipboard(text);
        flashCopiedState(element, ok, durationMs);
        onCopied?.(ok, text, event);
    };

    const onKeyDown = (event) => {
        if (event.target !== element) return;
        if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            void handleCopy(event);
        }
    };

    element.addEventListener('click', handleCopy);
    element.addEventListener('keydown', onKeyDown);
    return () => {
        element.removeEventListener('click', handleCopy);
        element.removeEventListener('keydown', onKeyDown);
    };
}
