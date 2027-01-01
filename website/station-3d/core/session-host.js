// Small host boundary shared by the lazy facade and runtime. World rules stay
// in the engine; the embedding app owns where an explicit exit takes the user
// and whether the localhost diagnostics overlays open by themselves.

export const SESSION_HOST_CONFIGURED_EVENT = 'station3d:host-configured';

function optionalString(value) {
    return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function projectLinks(entries = []) {
    if (!Array.isArray(entries)) throw new TypeError('Explorer projects must be an array');
    return Object.freeze(entries.map(entry => {
        const name = optionalString(entry?.name);
        const url = new URL(entry?.url);
        if (!name || !['https:', 'http:'].includes(url.protocol)) {
            throw new TypeError('Explorer projects require a name and an HTTP(S) URL');
        }
        return Object.freeze({ name, url: url.href });
    }));
}

function menuActions(entries = []) {
    return Object.freeze(entries.map(({ icon, label, onSelect }) => {
        if (!optionalString(label) || typeof onSelect !== 'function') {
            throw new TypeError('More menu actions require a label and an onSelect function');
        }
        return Object.freeze({ icon: optionalString(icon) || '', label: label.trim(), onSelect });
    }));
}

function loadingScreenConfiguration(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const loadingScreen = Object.freeze({
        logoUrl: optionalString(value.logoUrl),
        logoAlt: typeof value.logoAlt === 'string' ? value.logoAlt.trim() : '',
        background: optionalString(value.background),
        foreground: optionalString(value.foreground),
        accent: optionalString(value.accent),
    });
    return Object.values(loadingScreen).some(Boolean) ? loadingScreen : null;
}

function sessionHost(options) {
    return Object.freeze({
        basePath: options.basePath || null,
        name: options.name || null,
        onExit: typeof options.onExit === 'function' ? options.onExit : null,
        // The More menu is in every session outside a campaign. A host that restores a view from its
        // address takes the changes itself, which also adds the planned buildings switch.
        explorerControls: Object.freeze({
            plannedBuildingsLabel: optionalString(options.explorerControls?.plannedBuildingsLabel),
            projects: projectLinks(options.explorerControls?.projects),
            actions: menuActions(options.explorerControls?.actions),
            onChange: typeof options.explorerControls?.onChange === 'function' ? options.explorerControls.onChange : null,
        }),
        // Loading-screen presentation belongs to the embedding product. The
        // engine supplies the layout and progress behavior, but no regional
        // logo or product palette of its own.
        loadingScreen: loadingScreenConfiguration(options.loadingScreen),
        // The planner keeps its dev default (FPS + PERF panels on localhost);
        // a player-facing host such as Sloboda starts clean and opts in with
        // F, ?stats or the stored preference.
        devOverlays: options.devOverlays !== false,
        // The language a visitor sees before choosing one. Their own choice
        // (the header toggle, a ?lang= link) always wins over it.
        language: optionalString(options.language)?.toLowerCase() || null,
        // Campaign support is an engine capability, not an obligation for
        // every embedding product. Story hosts keep the default; planners and
        // inspectors can omit the entry point without forking the runtime.
        campaigns: options.campaigns !== false,
    });
}

let host = sessionHost({});

export function configureSessionHost(options = {}) {
    host = sessionHost(options);
    // State derived from the host (the interface language) is refreshed on this,
    // so a host configured after text was first drawn does not leave it stale.
    if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
        window.dispatchEvent(new CustomEvent(SESSION_HOST_CONFIGURED_EVENT));
    }
    return host;
}

export function getSessionHost() { return host; }
