// Synthetic responses for the standalone demo, independent of regional services.
export function demoApiPayload(url) {
    if (url.pathname === '/demo-api/terrain/grid') {
        const parts = url.searchParams.get('bbox')?.split(',');
        if (parts?.length !== 4 || parts.some(value => !value.trim() || !Number.isFinite(Number(value)))) {
            return null;
        }
        const [west, south, east, north] = parts.map(Number);
        if (west >= east || south >= north) return null;
        // Four zero heights give the same flat surface at every requested resolution.
        return {
            grid: { width: 2, height: 2, bounds: { west, south, east, north } },
            encoding: { type: 'uint16', scaleM: 1, offsetM: 0, noDataValue: 65535 },
            dataBase64: Buffer.alloc(2 * 2 * Uint16Array.BYTES_PER_ELEMENT).toString('base64'),
            statistics: { sourceCellCounts: [] },
        };
    }
    if (url.pathname.endsWith('/catchment-stats')) {
        return { catchment_population: 0, catchment_jobs: 0 };
    }
    if (url.pathname === '/demo-api/roads/labels') return { labels: [] };
    return { type: 'FeatureCollection', features: [] };
}
