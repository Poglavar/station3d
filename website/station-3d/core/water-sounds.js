// Recorded sounds of a walker in water that a world brings along
// (worldProfile.waterSounds). Pure.

const soundUrl = value => (typeof value === 'string' && /^(https:\/\/|\/(?!\/))/i.test(value.trim()) ? value.trim() : null);

// { wade, splash } with the addresses the world names, else null.
export function waterSoundsOf(provider) {
    const sounds = provider?.worldProfile?.waterSounds;
    if (!sounds || typeof sounds !== 'object') return null;
    const wade = soundUrl(sounds.wade);
    const splash = soundUrl(sounds.splash);
    return wade || splash ? { wade, splash } : null;
}
