// Configures the published facade exactly as an external host would.
const button = document.querySelector('#open-world');
const walkButton = document.querySelector('#open-walk');
// The demo world's start: any point works, the fixture is the same everywhere.
const START = { lat: 48.8566, lon: 2.3522 };
const status = document.querySelector('#status');

try {
    const station3d = await window.__station3DReady;
    station3d.configureWorld({
        id: 'synthetic-demo',
        apiBaseUrl: '/demo-api',
        worldProfile: {
            id: 'synthetic-demo',
            buildings: 'overture',
            farBuildings: false,
            decorEnabled: false,
            apiDecor: false,
            passengers: false,
            water: false,
            terrain: { surfaceStyle: 'grass' },
        },
        attributions: [{ name: 'Synthetic Station3D demonstration data' }],
        // The demo is self-contained: nothing about the session leaves the page.
        liveWeather: false,
        telemetry: false,
    });
    station3d.configureHost({
        name: 'Station3D demo',
        devOverlays: false,
    });
    button.disabled = false;
    walkButton.disabled = false;
    button.textContent = 'Open the 3D world';
    status.textContent = 'Bundle ready. No Zagreb host code or private API is present.';
    button.addEventListener('click', () => {
        station3d.open(START.lat, START.lon, 'Station3D demo');
    });
    walkButton.addEventListener('click', () => {
        station3d.openWalk(START.lat, START.lon);
    });
} catch (error) {
    status.textContent = `Engine load failed: ${error.message}`;
}
