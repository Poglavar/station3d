// Incremental decoder for large GeoJSON FeatureCollections.
//
// JSON.parse is atomic. A detailed Zagreb building tile can therefore occupy
// the animation thread for well over a frame even though every later geometry
// stage is cooperative. Split only the top-level `features` array, parse its
// features in bounded batches, then parse the now-small collection envelope.
// Downstream code still receives the exact ordinary GeoJSON object shape.

const DEFAULT_SCAN_CHARACTERS_PER_STEP = 128 * 1024;
const DEFAULT_FEATURES_PER_STEP = 8;

const CHAR_QUOTE = 34;
const CHAR_BACKSLASH = 92;
const CHAR_OPEN_OBJECT = 123;
const CHAR_CLOSE_OBJECT = 125;
const CHAR_OPEN_ARRAY = 91;
const CHAR_CLOSE_ARRAY = 93;
const CHAR_COLON = 58;
const CHAR_COMMA = 44;

function isWhitespace(code) {
    return code === 32 || code === 9 || code === 10 || code === 13;
}

function syntaxError(message, cursor) {
    return new SyntaxError(`${message} at JSON offset ${cursor}`);
}

function safePositiveInteger(value, fallback) {
    const number = Number(value);
    return Number.isFinite(number) && number > 0 ? Math.floor(number) : fallback;
}

// The normal wire order puts geometry last. One material can contain tens
// of thousands of triangles, so even parsing a single feature can block a
// frame. Split that final coordinates array only at whole polygon boundaries.
// Other layouts keep the general decoder. Both the envelope and every batch
// still go through JSON.parse, including punctuation and number validation.
const COORDINATE_BATCH = 64 * 1024;
function largePolygonTask(text, start, end) {
    if (end - start < 2 * COORDINATE_BATCH || !text.startsWith(']}}', end - 3)) return null;
    const prefix = text.slice(start, start + COORDINATE_BATCH);
    const marker = /"geometry":\{"type":"MultiPolygon","coordinates":\[/u.exec(prefix);
    if (!marker) return null;
    const first = start + marker.index + marker[0].length;
    // A similarly named nested property may be followed by extra fields.
    // Probe the exact path before committing to this fast path.
    let feature;
    try {
        feature = JSON.parse(text.slice(start, first - 1) + 'null}}');
    } catch { return null; }
    if (feature.geometry?.coordinates !== null) return null;
    const coordinates = [];
    feature.geometry.coordinates = coordinates;
    let cursor = first, from = first, depth = 0;
    const last = end - 3;
    const tokens = /[\[\],"{}]/g;
    return function parseNext() {
        const stop = Math.min(cursor + COORDINATE_BATCH, last);
        const chunk = text.slice(cursor, stop);
        tokens.lastIndex = 0;
        let split = -1;
        for (let match; (match = tokens.exec(chunk));) {
            if (match[0] === '[') depth++;
            else if (match[0] === ']') depth--;
            else if (match[0] !== ',') return JSON.parse(text.slice(start, end));
            else if (depth === 0) split = cursor + match.index;
            // The final ]}} can instead belong to a later property. Let
            // the general parser validate the entire original feature.
            if (depth < 0) return JSON.parse(text.slice(start, end));
        }
        cursor = stop;
        if (cursor === last) split = last;
        if (split < 0) return null;
        const batch = JSON.parse('[' + text.slice(from, split) + ']');
        if (!batch.length && (from !== first || split !== last)) {
            throw syntaxError('Empty coordinate batch', from);
        }
        for (const polygon of batch) coordinates.push(polygon);
        from = split + 1;
        return cursor === last ? feature : null;
    };
}

// The task deliberately has the same tiny interface as the other resumable
// Station3D jobs: one bounded step returns { done, result? }. The shared tile
// session owns scheduling and cancellation, so this module stays pure and is
// directly testable without a browser.
export function createFeatureCollectionJsonParseTask(serialized, {
    scanCharactersPerStep = DEFAULT_SCAN_CHARACTERS_PER_STEP,
    featuresPerStep = DEFAULT_FEATURES_PER_STEP,
} = {}) {
    if (typeof serialized !== 'string') {
        throw new TypeError('FeatureCollection JSON decoder requires a string');
    }

    const scanLimit = safePositiveInteger(
        scanCharactersPerStep,
        DEFAULT_SCAN_CHARACTERS_PER_STEP,
    );
    const featureLimit = safePositiveInteger(featuresPerStep, DEFAULT_FEATURES_PER_STEP);
    const containers = [];
    const features = [];
    let text = serialized;
    let cursor = 0;
    let phase = 'locate-features';
    let inString = false;
    let escaped = false;
    let candidateKeyStart = -1;
    let candidateKeyEnd = -1;
    let candidateAwaitingColon = false;
    let awaitingFeaturesValue = false;
    let featuresArrayStart = -1;
    let featuresArrayEnd = -1;
    let featureStart = -1;
    let arrayState = 'value-or-end';
    let done = false;
    let result;

    function pushContainer(code) {
        containers.push(code);
    }

    function popContainer(closeCode, offset) {
        const expected = closeCode === CHAR_CLOSE_OBJECT
            ? CHAR_OPEN_OBJECT
            : CHAR_OPEN_ARRAY;
        if (containers.at(-1) !== expected) {
            throw syntaxError('Mismatched JSON container', offset);
        }
        containers.pop();
    }

    function locateFeaturesArray() {
        let scanned = 0;
        while (cursor < text.length && scanned < scanLimit) {
            const offset = cursor;
            const code = text.charCodeAt(cursor);
            cursor += 1;
            scanned += 1;

            if (inString) {
                if (escaped) {
                    escaped = false;
                } else if (code === CHAR_BACKSLASH) {
                    escaped = true;
                } else if (code === CHAR_QUOTE) {
                    inString = false;
                    if (candidateKeyStart >= 0) {
                        candidateKeyEnd = offset;
                        candidateAwaitingColon = true;
                    }
                }
                continue;
            }

            if (awaitingFeaturesValue) {
                if (isWhitespace(code)) continue;
                if (code !== CHAR_OPEN_ARRAY) {
                    throw syntaxError('FeatureCollection features must be an array', offset);
                }
                pushContainer(code);
                featuresArrayStart = offset;
                phase = 'parse-features';
                return;
            }

            if (candidateAwaitingColon) {
                if (isWhitespace(code)) continue;
                if (code === CHAR_COLON) {
                    awaitingFeaturesValue = text.slice(
                        candidateKeyStart,
                        candidateKeyEnd + 1,
                    ) === '"features"';
                    candidateKeyStart = -1;
                    candidateKeyEnd = -1;
                    candidateAwaitingColon = false;
                    continue;
                }
                candidateKeyStart = -1;
                candidateKeyEnd = -1;
                candidateAwaitingColon = false;
            }

            if (code === CHAR_QUOTE) {
                inString = true;
                escaped = false;
                candidateKeyStart = containers.length === 1
                    && containers[0] === CHAR_OPEN_OBJECT
                    ? offset
                    : -1;
            } else if (code === CHAR_OPEN_OBJECT || code === CHAR_OPEN_ARRAY) {
                pushContainer(code);
            } else if (code === CHAR_CLOSE_OBJECT || code === CHAR_CLOSE_ARRAY) {
                popContainer(code, offset);
            }
        }
        if (cursor >= text.length) {
            throw syntaxError('FeatureCollection has no top-level features array', cursor);
        }
    }

    function finishFeaturesArray(offset) {
        popContainer(CHAR_CLOSE_ARRAY, offset);
        featuresArrayEnd = offset;
        phase = 'parse-envelope';
    }

    // Each entry must be an object. Find its closing brace and let JSON.parse
    // validate all inner arrays and values. A bounded slice keeps even a long
    // stretch of coordinates or a string without delimiters inside this step.
    const boundary = /["\\{}]/g;
    let featureDepth = 0;
    let parseLarge = null;
    function parseFeatures(end) {
        const start = cursor;
        const chunk = text.slice(start, end);
        let parsedFeatures = 0;
        while (cursor < end && parsedFeatures < featureLimit) {
            // Validate separators outside entries since the envelope parser
            // sees the feature array replaced by [].
            if (featureStart < 0) {
                const offset = cursor++;
                const code = text.charCodeAt(offset);
                if (isWhitespace(code)) continue;
                if (arrayState === 'comma-or-end') {
                    if (code === CHAR_COMMA) {
                        arrayState = 'value';
                        continue;
                    }
                    if (code === CHAR_CLOSE_ARRAY) {
                        finishFeaturesArray(offset);
                        return;
                    }
                    throw syntaxError('Expected comma or end of features array', offset);
                }
                if (code === CHAR_CLOSE_ARRAY) {
                    if (arrayState === 'value') {
                        throw syntaxError('Trailing comma in features array', offset);
                    }
                    finishFeaturesArray(offset);
                    return;
                }
                if (code !== CHAR_OPEN_OBJECT) {
                    throw syntaxError('FeatureCollection entries must be objects', offset);
                }
                featureStart = offset;
                featureDepth = 1;
                continue;
            }

            // An escaped character may be the first code unit of the next
            // slice. Skip exactly one, even if it is itself a backslash.
            boundary.lastIndex = cursor - start + (escaped ? 1 : 0);
            escaped = false;
            if (!boundary.test(chunk)) {
                cursor = end;
                break;
            }
            cursor = start + boundary.lastIndex;
            const code = text.charCodeAt(cursor - 1);
            if (code === CHAR_QUOTE) {
                inString = !inString;
            } else if (inString) {
                escaped = code === CHAR_BACKSLASH;
            } else if (code === CHAR_OPEN_OBJECT) {
                featureDepth++;
            } else if (code === CHAR_CLOSE_OBJECT && --featureDepth === 0) {
                parseLarge = largePolygonTask(text, featureStart, cursor);
                if (parseLarge) return;
                features.push(JSON.parse(text.slice(featureStart, cursor)));
                featureStart = -1;
                arrayState = 'comma-or-end';
                parsedFeatures++;
            }
        }
        if (cursor >= text.length) {
            throw syntaxError('Unterminated features array', cursor);
        }
    }

    function parseEnvelope() {
        // Preserve top-level bbox/metadata while removing the expensive array.
        // Parsing this small envelope also validates all punctuation outside the
        // feature list instead of approximating JSON grammar in the scanner.
        const envelopeText = text.slice(0, featuresArrayStart + 1)
            + text.slice(featuresArrayEnd);
        const envelope = JSON.parse(envelopeText);
        if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) {
            throw new SyntaxError('FeatureCollection JSON must contain an object');
        }
        if (!Array.isArray(envelope.features)) {
            throw new SyntaxError('FeatureCollection features must be an array');
        }
        envelope.features = features;
        result = envelope;
        done = true;
        // Let the often multi-megabyte source string go as soon as the decoded
        // object is published; the task may remain referenced by its promise.
        text = '';
    }

    function step() {
        if (done) return { done: true, result, phase: 'done' };
        const currentPhase = phase;
        const scanEnd = Math.min(text.length, cursor + scanLimit);
        if (parseLarge) {
            const feature = parseLarge();
            if (feature) {
                features.push(feature);
                parseLarge = null;
                featureStart = -1;
                arrayState = 'comma-or-end';
            }
            return { done: false, phase: 'parse-coordinates', cursor, featureCount: features.length };
        }
        if (phase === 'locate-features') locateFeaturesArray();
        if (phase === 'parse-features') parseFeatures(scanEnd);
        else if (phase === 'parse-envelope') parseEnvelope();
        return {
            done,
            ...(done ? { result } : {}),
            phase: currentPhase,
            cursor,
            featureCount: features.length,
        };
    }

    return { step };
}
