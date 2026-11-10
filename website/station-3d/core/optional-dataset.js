// Loads one optional JSON document that a world provider may or may not serve (detected facade
// openings, measured wall colours and the like). The world renders without it, so a provider that
// does not serve it is quiet, while a failed load is reported and tried again later.

const RETRY_COOLDOWN_MS = 60000;

// `url()` is asked at load time, never captured: the provider can be configured after the module
// that owns the dataset has loaded, and a second world must not keep the first world's address.
// `parse(payload)` turns the response into the value consumers read.
export function createOptionalDataset({
    label,
    url,
    parse,
    fetchImpl = (target) => fetch(target),
    now = () => Date.now(),
    retryCooldownMs = RETRY_COOLDOWN_MS,
}) {
    let value = null;
    // The address the current state was loaded from; null until a load settles.
    let settledUrl = null;
    let pending = null;
    let retryAt = Infinity;

    function load(target) {
        const attempt = { url: target, promise: null };
        attempt.promise = Promise.resolve()
            .then(() => fetchImpl(target))
            .then(async (response) => {
                if (response.status === 404 || response.status === 410) return null;
                if (!response.ok) throw new Error(`HTTP ${response.status}`);
                // A host that answers every unknown path with its HTML page does not serve this either.
                const contentType = response.headers?.get?.('content-type') || '';
                if (contentType && !/json/i.test(contentType)) return null;
                return parse(await response.json());
            })
            .then((loaded) => {
                // A newer address was requested meanwhile: this answer belongs to the old world.
                if (pending !== attempt) return value;
                pending = null;
                settledUrl = target;
                value = loaded;
                retryAt = Infinity;
                return value;
            }, (error) => {
                if (pending !== attempt) return value;
                pending = null;
                settledUrl = target;
                value = null;
                retryAt = now() + retryCooldownMs;
                console.warn(`[${label}] load failed; it will be tried again:`, error);
                return value;
            });
        pending = attempt;
        return attempt.promise;
    }

    return {
        // Resolves with the value (null when absent or failed) once a load for the current
        // address has settled. Never rejects: the dataset is optional.
        ensure() {
            const target = url();
            if (pending?.url === target) return pending.promise;
            if (settledUrl === target && now() < retryAt) return Promise.resolve(value);
            if (settledUrl !== target) value = null;
            return load(target);
        },
        // The loaded value, or null while loading, when absent, or after a failure.
        value: () => value,
        // Whether a load for some address has settled at least once.
        settled: () => settledUrl !== null,
    };
}
