// Lightweight wall-material corrections for survey meshes. Custom landmark geometry and
// source precedence are backend concerns and deliberately do not pass through this module.

import { getApiBase } from '../core/api.js';
import { createOptionalDataset } from '../core/optional-dataset.js';

const overridesDataset = createOptionalDataset({
    label: 'massing-overrides',
    url: () => `${getApiBase()}/buildings/massing-overrides`,
    parse: payload => ({
        overrides: payload?.overrides || {},
        index: payload?.index || {},
    }),
});

export function ensureMassingOverrideData() {
    return overridesDataset.ensure();
}

export function massingOverrideFor(objectId) {
    const data = overridesDataset.value();
    if (!data || objectId == null) return null;
    const key = data.index[String(objectId)];
    return key ? data.overrides[key] : null;
}
