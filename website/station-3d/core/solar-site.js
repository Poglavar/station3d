// The place a world's clock and sun belong to: its wall-clock time, sunrise and sunset, and the
// solar angles the sky is drawn from. Pure, so the sky layer only renders what this computes.

// Used until a product states its own site through worldProfile.solar.
export const BUILT_IN_SOLAR_SITE = Object.freeze({
    latitude: 45.815,
    longitude: 15.982,
    timeZone: 'Europe/Zagreb',
    // Only reached where the platform cannot report a zone's offset: this
    // site's standard and daylight-saving offsets, by month.
    fallbackUtcOffsetHours: ({ month }) => (month >= 4 && month <= 10 ? 2 : 1),
});

function clampSignedUnit(value) {
    return Math.max(-1, Math.min(1, value));
}

function coordinate(value, field, limit) {
    if (typeof value !== 'number' || !Number.isFinite(value) || Math.abs(value) > limit) {
        throw new TypeError(`worldProfile.solar.${field} must be a number between -${limit} and ${limit}`);
    }
    return value;
}

// The site a profile configures, validated, or the built-in one when it configures none.
// `configured` is worldProfile.solar: { latitude, longitude, timeZone }, all three required.
export function resolveSolarSite(configured) {
    if (configured === undefined) return BUILT_IN_SOLAR_SITE;
    if (!configured || typeof configured !== 'object' || Array.isArray(configured)) {
        throw new TypeError('worldProfile.solar must be { latitude, longitude, timeZone }');
    }
    const latitude = coordinate(configured.latitude, 'latitude', 90);
    const longitude = coordinate(configured.longitude, 'longitude', 180);
    const { timeZone } = configured;
    if (typeof timeZone !== 'string' || !timeZone.trim()) {
        throw new TypeError('worldProfile.solar.timeZone must be an IANA time zone name');
    }
    try {
        new Intl.DateTimeFormat('en-GB', { timeZone });
    } catch (_error) {
        throw new TypeError(`worldProfile.solar.timeZone "${timeZone}" is not a known time zone`);
    }
    return Object.freeze({ latitude, longitude, timeZone });
}

function getDayOfYear({ year, month, day }) {
    const utc = Date.UTC(year, month - 1, day);
    const start = Date.UTC(year, 0, 1);
    return Math.floor((utc - start) / 86400000) + 1;
}

// The clock and sun of one site. Formatters are built once here; the sky asks every frame.
export function createSolarClock(site) {
    const { latitude, longitude, timeZone } = site;
    const dateFormatter = new Intl.DateTimeFormat('en-CA', {
        timeZone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
    });
    const timeFormatter = new Intl.DateTimeFormat('en-GB', {
        timeZone,
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hourCycle: 'h23',
    });
    const offsetFormatter = new Intl.DateTimeFormat('en-US', {
        timeZone,
        timeZoneName: 'shortOffset',
    });

    function dateParts(date = new Date()) {
        const parts = dateFormatter.formatToParts(date);
        const get = (type) => Number(parts.find((part) => part.type === type)?.value || 0);
        return {
            year: get('year'),
            month: get('month'),
            day: get('day'),
        };
    }

    // Wall-clock hour of the day at the site, as a fraction (13.5 is half past one).
    function hour(date = new Date()) {
        const parts = timeFormatter.formatToParts(date);
        const get = (type) => Number(parts.find((part) => part.type === type)?.value || 0);
        return get('hour') + get('minute') / 60 + get('second') / 3600;
    }

    function utcOffsetHours(date = new Date()) {
        const parts = offsetFormatter.formatToParts(date);
        const zone = parts.find((part) => part.type === 'timeZoneName')?.value || '';
        const match = zone.match(/GMT([+-]\d{1,2})(?::?(\d{2}))?/i);
        if (match) {
            const signHours = Number(match[1]);
            const minutes = Number(match[2] || 0);
            return signHours + Math.sign(signHours || 1) * (minutes / 60);
        }
        // "GMT" alone is an offset of zero, not an unreadable one.
        if (/^(GMT|UTC)$/i.test(zone)) return 0;
        if (typeof site.fallbackUtcOffsetHours === 'function') {
            return site.fallbackUtcOffsetHours(dateParts(date));
        }
        // The zone's offset is unavailable: the site's mean solar offset is the honest estimate.
        return Math.round(longitude / 15);
    }

    // NOAA-style equation of time + solar declination for the given date.
    // Shared by the sunrise/sunset calc and the animated sun direction.
    function solarAngles(date = new Date()) {
        const dayOfYear = getDayOfYear(dateParts(date));
        const gamma = (2 * Math.PI / 365) * (dayOfYear - 1);
        const eqTime = 229.18 * (
            0.000075 +
            0.001868 * Math.cos(gamma) -
            0.032077 * Math.sin(gamma) -
            0.014615 * Math.cos(2 * gamma) -
            0.040849 * Math.sin(2 * gamma)
        );
        const decl = 0.006918 -
            0.399912 * Math.cos(gamma) +
            0.070257 * Math.sin(gamma) -
            0.006758 * Math.cos(2 * gamma) +
            0.000907 * Math.sin(2 * gamma) -
            0.002697 * Math.cos(3 * gamma) +
            0.00148 * Math.sin(3 * gamma);
        return { eqTime, decl };
    }

    // Approximate sunrise and sunset at the site, in its own wall-clock hours.
    function sunHours(date = new Date()) {
        const { eqTime, decl } = solarAngles(date);
        const latRad = latitude * Math.PI / 180;
        const zenithRad = 90.833 * Math.PI / 180;
        const hourAngle = Math.acos(clampSignedUnit(
            (Math.cos(zenithRad) / (Math.cos(latRad) * Math.cos(decl))) -
            Math.tan(latRad) * Math.tan(decl)
        ));
        const offsetHours = utcOffsetHours(date);
        const solarNoonMinutes = 720 - (4 * longitude) - eqTime + (offsetHours * 60);
        const deltaMinutes = hourAngle * 180 / Math.PI * 4;
        return {
            sunriseHour: (solarNoonMinutes - deltaMinutes) / 60,
            sunsetHour: (solarNoonMinutes + deltaMinutes) / 60,
        };
    }

    return Object.freeze({ site, latitude, longitude, dateParts, hour, utcOffsetHours, solarAngles, sunHours });
}
