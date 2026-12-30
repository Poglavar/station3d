# Station3D provider contract

This document describes the public provider boundary in `0.1.x`.

## Configuration

Call `Station3D.configureWorld(options)` once before the first session:

```js
Station3D.configureWorld({
  id: 'example-world',
  apiBaseUrl: 'https://world.example/api',
  bounds: { west: -1, south: 50, east: 1, north: 52 },
  attributions: [{
    name: 'OpenStreetMap contributors',
    url: 'https://www.openstreetmap.org/copyright',
    license: 'ODbL 1.0',
    licenseUrl: 'https://opendatacommons.org/licenses/odbl/1-0/'
  }],
  worldProfile: {
    id: 'example-world',
    buildings: 'overture',
    farBuildings: true,
    decorEnabled: false,
    apiDecor: true,
    passengers: false,
    water: true,
    terrain: { surfaceStyle: 'grass' }
  }
});
```

Configuration is validated, cloned and frozen. Mutating the original object
after the call does not change an active provider.

`apiBaseUrl` may be root-relative or absolute HTTP(S). When it is cross-origin,
the service must allow the application's origin through CORS. Station3D does
not send credentials by default, so authenticated private services should be
placed behind an application-owned same-origin proxy.

## Photo world tileset

By default the photo world loads Google Photorealistic 3D Tiles through Cesium
ion with the engine's public token. Set `realityMeshEndpoint` to keep the key,
the choice of provider and any limit on your own server. The engine sends one
`GET` per photo session, with an empty `access_token` parameter added, and
expects the answer Cesium ion's asset endpoint gives:

```json
{ "type": "3DTILES", "externalType": "3DTILES", "attributions": [],
  "options": { "url": "https://tile.googleapis.com/v1/3dtiles/root.json?key=…" } }
```

Any other status means the photo world is unavailable for that session.

## World profile

A configured profile overrides the neutral profile field by field. A field you
leave out keeps its neutral default; set a field to `false` or `null` to switch
that capability off. The grouped settings (`terrain`, `naturalGround`,
`urbanGround`) merge the same way one level down.

The neutral profile currently recognizes these common capability fields:

| Field | Typical value | Effect |
| --- | --- | --- |
| `id` | `'example-world'` | Stable profile/debug identity. |
| `buildings` | `'overture'`, `'mesh'`, `'gdi'` | Selects the compatible building endpoint/decoder. |
| `buildingMeshFormat` | `'indexed-v1'` | Experimental [shared building parts](#shared-building-parts) on the streamed mesh endpoint only. |
| `buildingEndpoint` | `'buildings-overture'` | Optional endpoint override without changing the decoder family. |
| `farBuildings` | `true` | Enables the horizon building ring. |
| `farBuildingEndpoint` | `'buildings-render'` | Optional far-building endpoint override. |
| `decorEnabled` | `false` | Enables legacy/static decor only when a product supplies it. |
| `apiDecor` | `true` | Streams decor from the provider API. |
| `passengers` | `false` | Enables passenger/fare systems when the product provides demand data. |
| `water` | `true` | Streams water polygons. |
| `laneTopology` | `{ endpoint: 'roads/lane-topology' }` | Optional solved lane-topology tile endpoint (`GET <apiBaseUrl>/<endpoint>?bbox=…`) returning `{ coveredWayIds, surfaceLanes, lanes, connections, signals, nodes }`. Replaces generic buffered road surfaces, curbs, lane markings, signal phasing and vehicle movement graphs on covered ways with diagonal lane-count tapers and explicit movement curves. |
| `plannedBuildings` | `{ endpoint: 'plans/future-buildings', radiusM: 1500 }` | Offers buildings that will be built. A session opened with `plannedBuildings: true` requests `<apiBaseUrl>/<endpoint>?bbox=…` once for the square of ±`radiusM` (default 1,500 m) around its start and shows them as proposed buildings. In free roam with explorer controls, the first activation can instead request the area around the current position. |
| `radio` | `{ url: 'https://…/live.mp3', name: 'Station' }` | Offers a radio station: a live audio stream (`https`, played by an `<audio>` element) and its name for the header button. Off by default; the player turns it on with the button beside the sound button, or a walk opened with `radio: true` (`?radio=1` on an explorer link) starts with it on. Nothing is downloaded while it is off, and it follows the simulator's mute. Without it there is no radio button. |
| `bakedTiles` | `{ manifestUrl: 'station3d/baked-city/manifest.json', zoom: 16, radius: 2, keepRadius: 3 }` | Draws the world from ready-made tiles instead of streaming its layers one by one. The manifest is asked for below `apiBaseUrl`; without an answer the session streams as before. A server makes the tiles with `createCityTileBaker` from `station3d/city-tile-baker`: seconds of computing each, so bake outside the process that answers requests. |
| `waterSounds` | `{ wade: 'https://…/wade.mp3', splash: 'https://…/splash.mp3' }` | Optional recordings for a walker in water: a loop while wading and a splash on entering or landing. `https` or root-relative; another origin must allow cross-origin reads. Without them both are synthesised. |
| `buildingInteriors` | `{ endpoint: 'building-by-object/{objectId}/interior', buildingEndpoint: 'building/{buildingId}/interior' }` | Offers the floor plans of buildings a walker enters. Asked for once per entry, never while walking or driving past. Without `endpoint` every building is entered as an empty shell built from what the engine draws. `buildingEndpoint` offers the same answer for a planned building by its `building_id` (see Planned buildings); without it planned buildings cannot be entered. |
| `terrain.surfaceStyle` | `'grass'` | Selects the generic ground appearance. |
| `terrain.source` | provider-defined key | Selects a terrain source passed to `/terrain/grid`. |
| `naturalGround` | sizing/style object | Controls the natural-ground ring. |
| `urbanGround` | sizing object | Controls the near urban composite. |
| `solar` | `{ latitude, longitude, timeZone }` | The site the sky's clock, sunrise and sunset are computed for: degrees and an IANA time zone, all three required. Without it a built-in site in central Europe is used, whatever the world's location. |
| `cityCentre` | `{ lat, lon, label?, title? }` or `null` | The point the free-roam minimap guide leads to, and that facade proportions are graded from. `null` switches both off. Without it a built-in centre is used, and the guide only shows within 50 km of it. |
| `architecture` | `{ style?, flatRoofMinFloors? }` | `style` is `'continental'` or `'dalmatian'` and selects the roof, low-rise wall and window recipe. `flatRoofMinFloors` gives procedural buildings of at least that many floors a flat roof; `null` switches that off. A part left out follows a built-in rule keyed on the profile `id`. |
| `tramOverhead` | `'street-spans'` or `'poles'` | How road-running tram wire is carried: `'street-spans'` keeps a continuous wire with a mast every third bay (wires hung from facades), `'poles'` puts a mast at every bay. Without it a built-in rule keyed on the profile `id` decides. |
| `massiveCurtainBuildingIds` | array of building ids, or `null` | Buildings that are always treated as large flat-roofed halls with terminal-scale glazing. `[]` or `null` means none. Without it three built-in ids are used. |
| `legacyBuildingCarves` | `true`, `false` or `null` | Whether proposal sessions ask the proposal backend's legacy carve service which existing buildings a plan removes. Without it a built-in rule keyed on the city id decides. |

Do not advertise a capability that the data service cannot answer. Optional
visual systems should be disabled explicitly rather than returning invented
data.

## HTTP service in 0.1

The current provider abstraction supplies one base URL. Engine layers append
endpoint paths and geographic bounding boxes. Common endpoint families are:

| Family | Examples | Expected form |
| --- | --- | --- |
| Buildings | `/buildings-overture`, `/buildings-mesh`, `/buildings-lod1` | GeoJSON `FeatureCollection`; geometry/properties must match the selected building decoder. |
| Roads | `/roads`, `/roads/cab`, `/roads/curbs`, `/roads/vertical-alignments` | GeoJSON `FeatureCollection`. `/roads/cab` is requested with `format=bin`; answer in the versioned `RTL1` binary format or, if the provider does not implement it, in GeoJSON as usual. |
| Street labels | `/roads/labels?bbox=…` | `{ labels: [{ name, lat, lng, … }] }`; an empty world answers `{ labels: [] }`. |
| Terrain | `/terrain/grid?bbox=…&res=…&source=…` | JSON metadata plus base64-encoded typed height/source arrays. |
| Water | `/water?bbox=…` | GeoJSON `FeatureCollection`. |
| Decor | `/decor?kind=…&bbox=…` | GeoJSON `FeatureCollection`. |
| Coverage | `/prepared-coverage` | Prepared-area metadata used for honest missing-data warnings. |
| Telemetry | `/telemetry` | Optional product-owned diagnostics sink. |
| Planned buildings | `worldProfile.plannedBuildings.endpoint` | GeoJSON `FeatureCollection` of Polygon/MultiPolygon building outlines with `properties.height_m` in metres. An outline without a positive `height_m` is not drawn and does not hide today's building. An outline may carry `properties.model_url` (a path below `apiBaseUrl`, or an absolute URL) naming a modelled mesh of the building in the `/buildings-mesh` feature format (`{ features }`, one MultiPolygon Z of triangles per stated material, absolute `z_min`). The solid view then draws that mesh once per URL instead of extruding the outlines, which still hide today's buildings; ghost view extrudes them as glass, and a mesh that cannot be loaded falls back to the extrusion. A world drawn from `bakedTiles` loads that model from its ready-made models instead: `properties.model_id` and `properties.model_version` fill `{id}` and `{version}` of the manifest's model address; without both the outline is extruded there. In such a world a building of today goes whole once a tenth of its plan lies under planned outlines, and otherwise stays whole. An outline may carry `properties.building_id`, the provider's id of the building: a walker at it (inside its outline or within 2.5 m, at its street door or on a balcony) can enter it through `worldProfile.buildingInteriors.buildingEndpoint`. |
| Building interiors | `worldProfile.buildingInteriors.endpoint` | `GET <apiBaseUrl>/<endpoint>?lon=…&lat=…&floor=0`, with `{objectId}` replaced by the entered building's object id and `lon`/`lat` the door the walker stands at. Redirects are followed. JSON: `status` (only `'full'` is drawn; an answer with `retry_after_s` is asked again after that many seconds, and any other answer, an HTTP error or no full answer within 10 s enters the empty shell), `storeys.levels[]` (`key`, `elevationM`, `heightM`, `planKey`, `planSource`), and plans in `published[]` and `estimate.choices[].plan`, found by `key`; a plan with `sameAs` repeats the plan it names. A drawn plan has `widthM`, `depthM`, `registration.corners` (the lon/lat of plan points `[0,0]`, `[W,0]`, `[W,H]`, `[0,H]`), `outline`, `openings` (`kind`, `a`, `b`; doors with `hinge` and `openTip`) and `parts3d` prisms `{ kind, baseM, heightM, rings }` in plan metres above the storey floor (`wall`, `slab`, `stair`, `glass`, `frame`, `door`, `railing`). A plan without an `outline` of at least three points is not drawn. A lift is a `slidingDoor` opening (its leaves are `door` parts without a `hinge`) with `wall` parts standing close on both sides behind it, found at the same place on two storeys or more; E at its landing rides it to any of them. The storeys drawn are the unbroken run with plans around storey `0`; the walker enters at the plan's street door nearest the door they stood at, and a plan without one enters the empty shell. A planned building is asked for at `GET <apiBaseUrl>/<buildingEndpoint>` with `{buildingId}` replaced, in the same answer format: the walker enters on the storey whose `elevationM` is nearest their height above the building's ground (within half a storey, at least 1.2 m), through that plan's door or glazed door on its `outline` nearest them; a planned building is never entered as an empty shell. |

### Optional building detail

With buildings enabled, the engine also asks once for four optional
whole-world documents keyed by building `object_id`. A world renders without
them. A `404` or `410`, or an answer that is not JSON, means "not served" and
is not asked for again on that page; any other failure is logged and retried
later.

| Document | Path | Shape |
| --- | --- | --- |
| Detected facade openings | `/facade-openings` | `{ buildings: { [object_id]: { a_lonlat, b_lonlat, windows, doors } } }` |
| Wall-material corrections | `/buildings/massing-overrides` | `{ overrides: { [key]: … }, index: { [object_id]: key } }` |
| Measured wall colours | `/buildings/facade-colors` | `{ colors: { [object_id]: [hex, confidence] } }` |
| Facade specifications | `json/facade-specs.json`, relative to the page | `{ version, buildings: { [object_id]: spec } }` |

This is a compatibility contract, not a complete standalone backend
specification yet. The binary road and terrain decoders are versioned in
`core/road-tile-binary.js` and `core/terrain-api-grid.js`. If you are building
a new backend, begin with JSON/empty fixtures and one enabled capability at a
time, or proxy an existing compatible provider. Do not infer response fields
from screenshots or silently replace missing measurements with zero.

## Empty development provider

`tools/serve-demo.mjs` serves a deterministic development fixture.
`/demo-api/terrain/grid` returns a flat 2 × 2 height grid for the requested
bounds and HTTP 400 for missing or invalid bounds. Catchment statistics
are zero, `/demo-api/roads/labels` returns `{ labels: [] }` and feature
requests return empty GeoJSON collections, so walking sessions load as well.
This fixture proves that packaging, loader,
host configuration and session startup do not depend on a regional app or a
private service.

An empty provider is useful for integration work but is not an OSM importer.
Station3D does not download or preprocess a planet extract in the browser.

## Services outside the provider

Four things reach beyond the data API. Each has a `configureWorld` option;
set the ones that apply to your product.

| Option | Without it | With it |
| --- | --- | --- |
| `photoreal: { ionToken, assetId? }` | Unless `realityMeshEndpoint` is set, the photorealistic base world (`?rw`) uses a built-in Cesium ion token that is restricted to the reference product's origins, so it fails elsewhere. | Streams with your token, and your ion asset when `assetId` is given. |
| `proposals: { apiBaseUrl }` | Proposal documents named in a link (`?proposals=`, `?plan=`) are fetched from the reference product's backend. | They are fetched from your backend. |
| `liveWeather: false` | While a session is open, its position (five decimal places) is sent to Open-Meteo at most once every ten minutes to read the current rain. | No request is made; weather stays at its preset. |
| `telemetry: false` or `{ url }` | Session, mode and campaign events are posted to `<apiBaseUrl>/telemetry`. | `false` sends nothing; `{ url }` posts to the sink you name. |

The defaults suit the reference product. A product that embeds Station3D
should decide each of these deliberately and say so in its privacy notice.

## Attribution and data licences

Every provider/world pack owns its data attribution. Include at least the
upstream name and, where available, source URL, licence name and licence URL.
OSM-derived databases and produced works remain subject to ODbL requirements;
the Station3D MIT licence applies only to the engine and explicitly MIT-licensed
project assets.

### Planned building openings

For an outline, an optional positive integer `storeys` sets the number of
window rows when the height allows at least two metres per floor. Otherwise
the engine estimates the count from height. Outlines use the standard
procedural façade, including when a model request fails.

A planned model made entirely of bare `solid`, `concrete` or `stone` parts
uses the survey mesh pipeline to fit openings to its actual wall faces.
A plain MultiPolygon Z with an absolute `z_min` can also omit its material.
Glazing, textures, explicit emission and layout hints preserve the model's
authored materials. The decision covers the entire model so its opaque
frames do not receive another set of windows.

## Modelled surface depth

For custom building meshes with plain `material.kind: "glass"`, the optional
`properties.material.window_use` sets the visual schedule for night lighting.
Recognized values are `residential` (also the fallback), `office`, `hotel`,
`public` and `monument`. These presets convey no surveyed occupancy data.
Vertical panes participate. Broad glass walls and long horizontal window
bands on ordinary buildings can also carry a grid of rooms without a hint.
Street glazing and upper floors of tall office and hotel glass parts get
additional accent lighting.
For a known continuous glass wall, set `material.window_layout` to `curtain`
to generate a filtered grid of rooms. Use `accent` for explicitly identified
decorative glazing that needs a single soft glow over its tessellated surface.
Omit the field for ordinary panes. Textures and explicit emissive materials
keep their authored treatment.
Older consumers can ignore the hint.

For detailed and planned meshes, an optional `properties.material.depth_lift_mm`
array separates overlapping finishes. Each run is `[firstTriangle, count, mm]`
in the expanded triangle order of this part, starting at zero. Runs must be
sorted and disjoint, with integer indices, positive integer counts and finite
lifts from −12 to +12 mm. A positive lift puts the finish closer to the camera
for perspective depth testing. Unspecified triangles and older responses use
zero. The field changes neither geometry nor pedestrian support. Old clients
ignore it. Recompute runs when retessellating or reordering faces. The same
order applies to inline and indexed parts.

## Shared building parts

Opt in with `worldProfile: { buildings: 'mesh', buildingMeshFormat: 'indexed-v1' }`.
Only streamed detailed `buildings-mesh` tiles change. Other endpoints, static
radius requests, plans and the horizon retain their existing formats. Publish
the parts before the manifests and retain them while those manifests can be
served. Configure the same CORS policy as for tiles. Use HTTPS or loopback
for Web Crypto and allow module workers.

* `GET /buildings-mesh?bbox=…&fill=overture&format=indexed-v1` returns the
  usual FeatureCollection envelope with `meshFormat: "indexed-v1"`. Keep
  feature order, IDs, properties, materials, footprint and absolute heights.
  A feature with a stated material may replace its MultiPolygon geometry with
  `{"type":"IndexedMesh","id":"<sha256>","bytes":1234}`. The lowercase
  hexadecimal digest and length cover the exact uncompressed packet. Reuse
  across features is independent of material, object ID and tile. Leave
  survey meshes, non-triangles, holes and oversized parts inline.
* `GET /buildings-mesh/parts?ids=<sha256>,<sha256>` returns
  `application/octet-stream` with packets concatenated in request order.
  Accept up to 32 distinct IDs and 8 MiB expanded per batch, or one packet
  up to 16 MiB. HTTP compression is independent. Fail the complete request
  for a missing ID. If an indexed manifest or part fails, including a
  missing format marker or a failed digest check, the streamed source
  discards the failed tile and requests the same bbox without the format
  suffix in its existing request slot. Serve complete ordinary GeoJSON
  there. Timeouts, interrupted transfers and HTTP 408, 429 and 5xx responses
  affect only the tiles waiting for that read. Other failures, including
  incompatible manifests and invalid packets, keep the source on ordinary
  tiles until the next session. The usual retry policy applies if the
  ordinary read also fails.
  Cancellation never starts a fallback read.
* Each little-endian packet begins with ASCII `SBM1`, uint32 vertex count,
  uint32 index count and a reserved uint32 zero. Next come packed float64
  triples of longitude, latitude and absolute height in metres, then
  zero-based triangle indices (uint16 through 65,536 vertices, uint32 above).
  No padding or trailing data. Both counts are positive. Each three indices
  in order form one polygon with one closed outer ring. Repeat the first
  point implicitly. Preserve winding and triangle order.

The worker can reuse previously decoded parts between visits. A current
manifest supplies the digest and byte length for each lookup. Always publish
a new digest when a packet changes and keep manifest freshness independent
of immutable packet caching. The worker verifies the packet before reuse,
and checks the stored projection against the packet ID and local origin.
A changed origin or a damaged projection causes a fresh projection. An
obsolete or corrupt packet is a cache miss. The client requests only the
missing IDs, in manifest order, and restores the original feature order.

The repository includes a Node reference encoder and batch reader in
`tools/lib/indexed-building-provider.mjs`. Call `indexBuildingTile(collection,
putPart)` during baking, store the bytes supplied to `putPart(id, packet)`
by digest, then serve `readBuildingBatch(ids, getPart)` with a reader returning
those buffers. The callbacks are storage operations in provider tooling.
The browser still takes only a data configuration and uses the HTTP base.
