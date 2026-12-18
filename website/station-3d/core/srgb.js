// Colours picked on screen (sRGB) as the linear values vertex colours carry:
// three.js reads vertex colours as linear light, so an sRGB 0.86 written
// as-is shows as 0.94 and every hand-picked palette washes out.

export function srgbChannelToLinear(channel) {
    const value = Math.min(1, Math.max(0, channel));
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
}

// [r, g, b] in sRGB → [r, g, b] linear.
export function linearFromSrgb(rgb) {
    return rgb.map(srgbChannelToLinear);
}
