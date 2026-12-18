// The radio station a world offers its players (worldProfile.radio): a live
// audio stream the player turns on in the header, or with ?radio=1. Pure.

// { url, name } when the world offers a playable station, else null.
export function radioStationOf(provider) {
    const radio = provider?.worldProfile?.radio;
    if (!radio || typeof radio !== 'object') return null;
    const url = typeof radio.url === 'string' ? radio.url.trim() : '';
    const name = typeof radio.name === 'string' ? radio.name.trim() : '';
    if (!/^https:\/\//i.test(url) || !name) return null;
    return { url, name };
}
