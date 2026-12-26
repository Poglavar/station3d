// Decides which keyboard events the session's page-wide key handler may claim, so an embedded
// engine never takes a browser shortcut or a keystroke meant for a field on the host page.

// True when a key press is not the session's to handle: a browser or OS
// shortcut (Cmd, Ctrl or Alt held), or typing into an editable element. Shift
// is not a shortcut modifier here; it is the walk boost. Ask this on key-down
// only: a key-up must always be honoured, or a key released while a modifier
// is held would stay latched.
export function sessionKeyPressIsForeign(event) {
    if (!event) return true;
    if (event.metaKey || event.ctrlKey || event.altKey) return true;
    const target = event.target;
    const tag = String(target?.tagName || '').toUpperCase();
    return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT'
        || target?.isContentEditable === true;
}
