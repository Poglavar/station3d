# Consuming Station3D

This is the operational checklist for applications such as a transport site,
game or standalone map. The root README contains the full first-use example.

## 1. Install one exact version

Install the exact release from Git with npm. Make pnpm 10.32.1 available
on the build machine for the Git dependency's preparation step.

```sh
npm install --save-exact \
  git+https://github.com/Poglavar/station3d.git#v1.16.1
```

The Git package runs `prepare` to generate its ignored `dist/` before npm packs
it. Never depend on a moving branch. Alternatively, run `npm pack` in
Station3D and install the resulting absolute `.tgz` path. Do not use `npm link`
as release evidence.

## 2. Vendor the browser assets

```sh
npx station3d-vendor --force public/vendor/station3d
```

Run this in the consumer's normal build. Deploy the complete destination
directory; never cherry-pick `index.js` without its chunks, worker scripts,
Draco files, CSS and assets.

The build embeds its exact audited asset inventory. Optional audio omitted
from that inventory does not trigger network requests in a normal vendored
installation. Existing custom media roots remain responsible for their own
files and licences. Required assets still surface missing-file errors.

## 3. Load and configure

```html
<script src="/vendor/station3d/loader.js"></script>
<script type="module">
  const station3d = await window.__station3DReady;
  station3d.configureWorld({
    id: 'product-world',
    apiBaseUrl: '/api',
    attributions: [{ name: 'OpenStreetMap contributors' }],
    worldProfile: { id: 'product-world', buildings: 'overture' }
  });
  station3d.configureHost({
    name: 'Product name',
    loadingScreen: {
      logoUrl: '/brand.svg',
      logoAlt: 'Product name',
      background: '#102030',
      foreground: '#f8fafc',
      accent: '#38bdf8'
    },
    devOverlays: false,
    campaigns: false,
    onExit: () => history.back()
  });
</script>
```

For a provider serving [shared building parts](provider-contract.md#shared-building-parts),
set `buildings: 'mesh', buildingMeshFormat: 'indexed-v1'` inside `worldProfile`.
Use HTTPS or loopback, allow same-origin module workers, and vendor the complete
distribution including `building-mesh-worker.js`. The worker verifies and
projects the geometry. Leave the option unset for ordinary GeoJSON services.
Keep ordinary tiles available at the same endpoint without the format query.
A temporary network failure or timeout switches only the affected tile to
ordinary GeoJSON. An incompatible response, missing part or unavailable
decoder switches the source to ordinary tiles for the rest of the session.
A new session tries the configured format again.

For indexed worlds the building worker uses the host origin's IndexedDB
database `station3d-building-parts` when available. It retains up to 4,096
parts and 128 MiB of binary data across sessions, plus browser storage
overhead. Least recently used parts leave first. Clearing site data removes
the cache. If storage is unavailable or slow, the worker can still load
geometry from the network. A fresh manifest is required on every new visit.
Only indexed geometry is reusable. Materials, metadata and inline geometry
still come from the provider.

Configuration must happen before the first `open*()` call. For provider fields,
endpoint families and data-licence responsibilities, read
[Provider contract](provider-contract.md).

`loadingScreen` is optional. Station3D owns the loading layout and progress
behavior; each product may supply its own logo and palette. With no object, the
engine shows its neutral unbranded curtain. Logo URLs resolve in the embedding
page, so include the asset in the consumer's public build rather than the
Station3D package.

A page that keeps its own bar along the bottom edge covers the engine's
messages there. Set the CSS custom property `--station3d-host-bottom-inset` on
the document root to the height the bar takes, for example `58px`, and update
it when the bar hides or changes size. Bottom messages then stand above it, and
on screens up to 768 px wide so do the touch buttons in the corners.

`campaigns` defaults to `true` because the campaign runtime is a reusable
engine capability. Set it to `false` in planners and inspectors that do not
offer authored play; this removes the campaign entry without forking or
deleting engine behavior used by campaign hosts.

### Free roam controls

Every session outside a campaign has the compact More menu: radio, control
list, campaign, language, time of day and About. Without `explorerControls` the
chosen time is written into the page's own address. Set `explorerControls` in
the options passed to `configureHost()` to add project links, or to take the
changes yourself with `onChange`, which also adds the planned buildings switch
in free roam. The switch appears only when a planned buildings endpoint is
configured and the world uses building meshes. The label is optional.

```js
explorerControls: {
  plannedBuildingsLabel: 'Planned buildings',
  projects: [{ name: 'Transit explorer', url: 'https://example.org/transit/' }],
  onChange({ url }) {
    const next = new URL(url)
    if (next.origin !== location.origin) return
    history.replaceState(history.state, '', next)
  }
}
```

The optional `actions` array adds the page's own entries on top of the menu's
list: `{ icon: '⚙', label: 'Settings', onSelect() { … } }`. Their buttons carry the
class `s3d-host-action`, so a page that shows the same control elsewhere on
wide screens can hide them there.

The optional `projects` array supplies named absolute HTTP(S) links for
More → About the simulator. The engine includes provider attributions
and licence links from `configureWorld()` and credits Open-Meteo there.

The header status light opens a live breakdown of downloads, queued work,
construction and retries. Green gives a short summary of tiles and layers.
Planned outlines beyond the available terrain await a matching terrain
publication outside the active queue. Moving into range resumes placement.

The example assumes the host can restore a free roam session from a camera
share URL. The slider changes the sky in place. On release the callback
receives an absolute URL with `time=HH:MM` (local time) and `reopen: false`.
Live removes that parameter. The plan switch also sends `reopen: false`.
It changes the running scene, including the underlying buildings, and adds
or removes `future=1` in the camera share URL. Keep the session open. The
share button remains in the header. When following a shared link, pass
`plannedBuildings: true` only when the flag is set.

The first activation requests plans around the current position. Successful
results are reused for the session. A second click while loading cancels the
display immediately. A failed or empty response leaves the switch off and
allows another attempt.

## 4. Open the appropriate mode

```js
station3d.open(lat, lon, label);    // static inspection
station3d.openWalk(lat, lon);       // walking
station3d.openGta(lat, lon);        // road/free-roam
```

A host that opens a walk from its own link passes the engine's options on
without naming them, so options added later work without a host change:

```js
station3d.openWalk(lat, lon, { ...station3d.linkSessionOptions(location.search) });
```

The host keeps its own routing (which session, where); the engine reads only
its own session options (`?future=1`, `?radio=1`) from the link.

`openCab(train, line, poseFn, options)` is for an application that already owns
live rail state. It should be wrapped by a product adapter rather than called
directly throughout product UI code. Optional additive driving options let a
planned-track session continue onto an existing surface rail network when a
track endpoint actually connects to it:

- `networkDriverTracks`: existing network `LineString` features (for example
  OSM tramways) stitched into the driving graph only where a gauge-compatible,
  surface-level endpoint of `driverTracks` lands on a network segment.
- `networkStops`: stop records merged into `allStops` when at least one
  `networkDriverTracks` connection is stitched.
- `trackEndLabel`: optional fallback label shown in the end-of-track dialog
  when a planned `driverTracks` feature carries no `trackLabel`, `name`,
  `trackId`, or `proposalId` property.

Source-data checkers can import `/vendor/station3d/inspection.js` for entity
keys, source metadata, selection state and response normalization. This entry
is a small independent bundle; importing it does not initialize the 3D runtime.

Planning applications can import `/vendor/station3d/planning.js` for named-plan
ID merging and proposal-track conversion; `buildProposalTrackFeatures` takes
the published corridor record (`roadProposal.definition` with its `osm`
document). Local scenario launchers can lazily
import `/vendor/station3d/debug.js`. Explorer hosts receive checkpoint-link
parsing through `/vendor/station3d/host.js`. These entries preserve the package
boundary without creating a second Station3D runtime.

Standalone authoring and inspection pages can import
`/vendor/station3d/terrain-tools.js` or `/vendor/station3d/voice-tools.js`.
They expose terrain-viewer and dialogue-preview logic without starting a world
session or adding another render loop.

An authored campaign may build a product distribution with
`station3d-build --overlay-manifest campaign.json --out-dir public/vendor/station3d-campaign --force`.
The manifest maps package-relative `.js` paths to downstream sources. Only
listed paths override the exact installed engine; all other imports resolve
inside Station3D, preventing a copied or duplicate runtime. The output has the
same public entries as the vendored distribution, including `terrain-tools.js`
and `voice-tools.js`. Like `station3d-vendor`, `--force` only replaces a
previous Station3D output (one with a top-level `build-manifest.json`), and the
new build is swapped in only after it completes.

## 5. Keep product content downstream

The consuming application owns:

- its navigation, account state and page shell;
- provider URL, bounds, world profile and visible data attribution;
- regional data adapters and private/proxied credentials;
- named structures, local liveries and authored campaigns;
- product-specific analytics and exit behavior.

The engine owns terrain/surface rules, movement, collision, streaming and
generic rendering. Fix those once in Station3D and upgrade consumers to a new
exact version.

For modelled buildings, keep the provider's [optional triangle depth runs](provider-contract.md#modelled-surface-depth)
with their material and preserve face order when indexing. Mesh and planned-building
worlds test the drawing buffer with its actual antialiasing settings. When
`EXT_clip_control` is available and the buffer separates closely spaced depths,
the renderer uses reversed depth. Other devices keep logarithmic depth. Both
paths preserve lift distances and leave picking, support and collision
geometry unchanged. No host configuration change is needed.

### Spoken lines

Everything a person says out loud belongs to the consuming application; motors,
tyres, rain and other wordless sounds ship with the engine. The engine names
events and plays a random recording the application lists for them in
`station-3d/audio/manifest.json`, resolved beside the page:

```json
{ "buckets": { "collision": [{ "file": "audio/collision/1.mp3", "text": "Watch it!" }] } }
```

| Bucket | Played when |
|---|---|
| `collision`, `collision-severe` | the player's vehicle hits another vehicle |
| `shoot`, `wreck` | a civilian car is hit by gunfire, or destroyed |
| `enemy-shoot`, `enemy-hit`, `enemy-wreck` | an enemy vehicle fires, is hit, or is destroyed |
| `friendly-fire` | the player hits an allied vehicle |

File paths start at `station-3d/`. A missing bucket or manifest means silence.
The same recording may be listed in several buckets.

## Upgrade procedure

1. Change the exact Station3D dependency version.
2. Run the vendor command again.
3. Build the consumer from a clean install.
4. Exercise every mode the product exposes.
5. Verify the deployed `loader.js` and chunks came from the same version.

Do not retain an old vendored directory after upgrading the package; mixed
versions can load valid JavaScript with incompatible chunks or assets.
