// Boots Station3D into a free-roam walk backed by pre-baked S3T1 city tiles.

const status = document.querySelector('#status');
const walkButton = document.querySelector('#open-walk');
const gtaButton = document.querySelector('#open-gta');
const params = new URLSearchParams(location.search);
const manifestUrl = params.get('manifest') || '/baked/manifest.json';
const initialMode = String(params.get('mode') || params.get('st3d') || 'walk').toLowerCase();

try {
    const [station3d, manifest] = await Promise.all([
        window.__station3DReady,
        fetch(manifestUrl).then((r) => {
            if (!r.ok) throw new Error(`Manifest HTTP ${r.status}`);
            return r.json();
        }),
    ]);

    const bounds = manifest.bounds;
    const defaultLat = bounds ? (bounds.south + bounds.north) * 0.5 : 45.813;
    const defaultLon = bounds ? (bounds.west + bounds.east) * 0.5 : 15.977;
    const lat = Number(params.get('lat')) || defaultLat;
    const lon = Number(params.get('lon')) || defaultLon;
    const heading = params.has('heading') ? Number(params.get('heading')) : 90;
    const pitch = params.has('pitch') ? Number(params.get('pitch')) : 0;

    station3d.configureWorld({
        id: 'baked-city-demo',
        apiBaseUrl: '/demo-api',
        bounds,
        worldProfile: {
            id: 'baked-city-demo',
            buildings: 'overture',
            farBuildings: false,
            decorEnabled: false,
            apiDecor: false,
            passengers: false,
            water: false,
            bakedTiles: {
                manifestUrl,
                zoom: manifest.zoom || 16,
                radius: Number(params.get('radius')) || 2,
                keepRadius: Number(params.get('keepRadius')) || 3,
            },
        },
        attributions: [{ name: 'OpenStreetMap & open geodata contributors' }],
    });

    station3d.configureHost({
        name: 'Station3D Baked Tiles',
        devOverlays: true,
        campaigns: false,
        explorerControls: { clock: true },
    });

    const openWalkNow = () => {
        station3d.openWalk(lat, lon, {
            initialHeadingDeg: heading,
            initialLookPitchDeg: Number.isFinite(pitch) ? pitch : 0,
            freeRoam: true,
        });
    };
    const openGtaNow = () => {
        station3d.openGta(lat, lon, {
            initialHeadingDeg: heading,
            initialLookPitchDeg: Number.isFinite(pitch) ? pitch : 0,
        });
    };

    walkButton.disabled = false;
    if (gtaButton) gtaButton.disabled = false;
    const modelNote = manifest.modelCount ? `, ${manifest.modelCount} custom 3D models` : '';
    status.textContent = `Ready (${manifest.tileCount} baked tiles${modelNote}, ${(manifest.totals.brBytes / 1048576).toFixed(1)} MB Brotli).`;
    walkButton.addEventListener('click', openWalkNow);
    gtaButton?.addEventListener('click', openGtaNow);
    if (params.get('auto') !== '0') {
        if (initialMode === 'gta') openGtaNow();
        else openWalkNow();
    }
} catch (error) {
    status.textContent = `Failed to load baked city: ${error.message}`;
    console.error(error);
}
