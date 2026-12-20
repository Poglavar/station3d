# Station3D performance audit

The [delivery comparison](../../performance/station3d/building-delivery-2026-12-12.summary.json)
uses the implementation following the [1.1.1 baseline](../../performance/station3d/building-stream-2026-12-12.summary.json).
See the [remaining work](next-steps.md#order-of-work). The baseline analysis
and older failed comparisons below retain their original scope.

## Verdict

The [dense street comparison](#shared-parts-and-roof-queries) found less
time spent on pedestrian support and much smaller building responses.
The street can still be GPU-bound as more buildings arrive. Keep
the provider choice local to the consumer.

**[Startup](#progressive-building-coverage-and-initial-support) now overlaps
water, curb masks and terrain.** Preparing viaduct clearance in the initial
ground build saved a second generation on the night route. The dense rainy
street still took longer to open in the paired comparison. Individual
buildings can replace their coarse shapes before neighbouring work finishes.
The [scheduler](#building-progress-during-travel-and-after-stopping) also gives
waiting buildings a short turn while ground updates run. The
[packed walk comparison](../../performance/station3d/building-progress-2026-12-20.summary.json)
separates time to enter the street from time to finish nearby buildings.

**v1.2.0 checkpoint.** Building delivery now prioritizes the approaching
street, shares repeated geometry when the provider opts in and preserves
nearby detail during terrain changes. The [last landing comparison](#finishing-a-tile-at-the-edge-of-the-view)
found shorter waits for all work to finish at 30 Hz, mixed results for
nearby delivery and little change in total time at native cadence.
The [next experiment](next-steps.md#5-arrive-before-the-camera) checks
what actually appears after turning toward the delayed buildings.

**Measure the view and background work separately.** The roof in the
[short flight checks](#full-world-arrival) already looked nearly complete
at touchdown. A [long flight into a park](#landing-beyond-the-decor-window)
reproduced bare ground. After batching material draws, the grass and path
were visible at touchdown in the visual replay. In the [30 Hz replay](#streaming-during-a-30-hz-flight),
using spare time in flight cut about 19–20 s from the wait for building
work to finish. Distant trees, buildings and ground continued to change.
Long frames remain.

**[Live façade pages](#uploading-changes-to-live-façade-pages) now send
about 80% fewer level-zero bytes to WebGL** in two flight traces with the
same paint batches priced at full size. The landed textures matched fresh
uploads at every mip level. The largest pauses still need investigation.

**The [startup check](#startup-and-nearby-building-publication) found
a startup timeout on slower frames.** Registering street lamps alongside
roads removed that wait. In a separate building-only replay, sharing a
frame between small meshes and shortening loading slices roughly halved
the median time from decoded delivery to render submission.

**More of the street appears early, and the skyline can fill in while moving.**
The table compares the original engine with the working sources identified
by hash in the [receipt](../../performance/station3d/building-delivery-2026-12-12.summary.json).
Two headed Chrome runs per build alternated in baseline, candidate, candidate,
baseline order. Both layers used the same recorded inputs, high quality,
960 × 540 DPR 1 and a straight 45 m walk at 5 m/s. The four observer tiles
had to own detail before motion began. The isolated renderer ran at about
120 Hz. Both builds eventually owned 47 detail and 12 distant tiles, with
1,286 buildings counted and 1,388 parser steps. No tile remained pending.

| Moving comparison | Original | Updated |
| --- | ---: | ---: |
| First detailed tile, frame from start | 68–69 | 33–38 |
| Four observer tiles ready, frame from start | 103–104 | 68–73 |
| Detail tiles owned after 2 seconds of movement | 16–17 | 23–27 |
| Detail tiles owned after 4 seconds | 32–34 | 37 |
| All 47 detail tiles, seconds after reveal | 5.49–5.70 | 4.94–5.22 |
| Distant tiles published before stopping | 0 | 12 |
| All 12 distant tiles, seconds after reveal | 16.52–16.54 | 6.44–6.45 |
| Peak distant geometry bytes per observed frame | 469,800 | 104,214 |
| Frame interval p95 during movement | 10.4–10.7 ms | 10.4–10.5 ms |
| Frame interval p99 during movement | 17.3–17.6 ms | 12.1–13.0 ms |
| Worst interval during movement | 26.9 ms | 25.9 ms |

**Did the image settle sooner?** In two separate pairs of headed readback
runs, late colour changes fell by **29.6–34.7% at eye level** and
**42.2–47.7% at 45 m height**. The first view starts with only about 3,100
of 518,400 pixels changing. At each height the probe compared six poses from
0 to 8 seconds with the same poses after drain, counted changes of at least
eight levels in any RGB channel and integrated the counts by trapezoids.
Consecutive settled renders agreed. This measures a sampled visual difference,
including late texture changes. It cannot certify coverage by object, depth or
appearance parity across builds.

**The remaining bottleneck is publication.** The median gap between starting
mesh and facade reads fell from 40–43 frames to zero. Synchronous intake p95
fell from 14.3–19.1 ms to 4.4–4.7 ms, with the newly scheduled preparation
steps measured separately at 0.3–0.4 ms p95. Earlier arrivals also built up
behind assembly. The p95 wait from aggregate queueing to ownership rose
from **45–52 to 92–124 frames**. Mesh-request-to-detail p95 was mixed
(130–136 versus 135–169 frames). More work is visible early, but individual
tiles can wait longer. The updated moving runs still pinned about 541 MiB in
58 facade pages and made 293–299 page updates. Check the last outstanding
bucket of each visible tile and the cost of updating live pages before
increasing concurrency.

**Startup wall time remains inconclusive.** One updated walk took 1.47 s
to the four-tile gate versus 1.26 s for its control. The other took 1.16 s
versus 1.23 s. A stationary comparison reached all 45 detail tiles in frame
630 versus 795 and all nine distant tiles in 649 versus 1,268. Its gate
took 1.34 s versus 1.22 s. Loading still had long steps, including 65.5 ms
labelled wall colour noise and 115.1 ms labelled facade surface grouping.
Investigate these with a CPU trace. A stage label alone cannot distinguish
engine cost from a host stall.

These are diagnostics. Host probes varied beyond the contention threshold,
the fixture uses flat ground, and the entire simulation does not compete for
frame time here. The receipt preserves headless experiments and intermediate
failures separately. Keep the existing cross-mode gates, including the
complete-source walk and rail controls, before accepting a release claim.

A separate clean-consumer check installed and vendored the packed engine.
The first attempt faced outside recorded road and building coverage. At the
recorded heading the walk opened with terrain and roads, travelled 49 m,
loaded 47 detail and 12 distant tiles and settled with no failed or pending
work. Optional photographs and a voice manifest were unavailable. This check
establishes that the package works on that short route.

### Frame cadence on the populated walk

The [packed walk comparison](../../performance/station3d/frame-cadence-2026-12-21.summary.json)
uses the same rainy start, provider replies, viewport and timed forward
input. Turning three degrees after spawn keeps the walk on the street.
The original heading reaches a roof corner early and spends much of the
measurement stationary. The comparison separates curtain removal, the
first observed ready state, steady rendering and movement. Averages can
hide stalls. Check the interval distribution, supersampling and host load
alongside FPS.

On capable WebGL devices a small depth test verifies that nearby values
remain distinguishable before opting into reversed depth. Other devices
keep the existing depth path. Native depth rejection helps most where
many detailed walls overlap. The camera can also omit an opaque draw
when intact wall triangles cover its entire projected bound. Passages
and excavations interrupt coverage. Shadow casters and physical surfaces
retain their original geometry. A separate comparison found a small
change in contact shading at window edges with native depth.

With one stable sun and supported opaque casters, moving objects clear
only their old bounds on the shadow map. Redrawing contributors in those
rectangles restores any surface that becomes exposed. Moving casters draw
at their new positions. A changed light or set of casters, uncertain
motion bounds or unsupported depth effects require a complete pass.
Depth samples were checked against full redraws, including overlapping
casters and objects crossing the edge of the map.

Detailed model batches share exact vertices and store normalized normals
in signed shorts. Reuse preserves owner order, support and selection.
The tests cover expansion for campaign capture, edits to hidden exteriors
and cancellation before publication. Street updates also reuse immutable
road evidence and unchanged rail spans, and split long rail and collision
jobs across frames. Automatic quality reserves time for motion when the
display has demonstrated fast cadence.

The measured laptop exceeded 60 FPS on average on this route. Busy
seconds still fell below it. The result covers one GPU and a short walk
with local provider replay. It leaves sustained travel, other controllers,
low-power hardware and network variability open.

### Local lights on dense streets

The [point light comparison](../../performance/station3d/local-light-bounds-2026-12-20.summary.json)
found that even a small group of short-range lamps behind the eye could
dominate GPU time. The building pass shades many overlapping fragments.
Three evaluates every point light for each of those fragments, including
the material response to zero light. Reducing the drawing buffer alone
left the costs of submitting geometry and evaluating the simulation.

Standard and physical materials now bound groups of point lights in view
space using the same positions and cutoffs as Three. A fragment outside
the padded box can skip the whole group. Inside the box, or when any
range is unlimited, individual finite cutoffs can still exclude lights.
Spotlights still evaluate cookies and shadows but skip material response
where Three reports no light. Camera motion changes uniforms without
changing the number of lights or selecting a new shader variant.

The diagnostic pass with shadows disabled exposed a separate vertex
error. Unlit opening materials now supply their world position even when
the built-in shader omits it. The comparison covers working lamps, a
dark view, an unlimited cutoff and a shadow toggle. Pixel differences
were within a single channel step in these views.

CPU profiles also showed repeated frustum construction and shadow cache
scans. Static building draws reuse the last frustum only when all three
matrices, coordinate system and depth convention still match. On the
original shadow path, if a previously moving caster changes again,
the renderer can redraw shadows
without checking every other object. Only a full scan can authorize
reuse. Reestablishing that baseline can cost an extra redraw after motion
stops.

On this laptop the packed high-quality walk without the diagnostic panel
averaged just over 30 FPS. Many frames still missed that budget. Other
sites can differ. A sparse scene with no point lights has no group to
skip. An unlimited light or a group spread across the city defeats this
bound. One opening stalled after the readiness milestone. On the first
lower-profile visit the browser spent most of one long startup task
waiting in WebGL program checks.

### Drawing the populated street

The [rendering comparison](../../performance/station3d/render-visibility-2026-12-20.summary.json)
separates triangle submission from the cost of shading a pixel. Reducing
geometry alone left the dense walk GPU limited. In a separate diagnostic
view, hiding buildings saved most of the GPU time. Switching off just the
passage tests also saved time, but would seal the openings.

Each active passage now has one bit in a set of slices along each world
axis. The fragment shader intersects three masks and checks only the
remaining oriented boxes. This uses the same absolute positions and
cutouts as before. The masks include a margin and spare slices. A singular
basis falls back to the full loop. The index costs 24 integer vector
uniforms and two vectors for coordinates on patched materials.

Trees, hedges and repeated bridge fittings share geometry within smaller
spatial batches. There are more draws and more instance buffers to retire.
Each static building batch can skip whole owners at either end of its
draw range. The camera and shadow passes use independent frusta. Restoring
the original range after each draw keeps picking and support independent
of the last rendered view.

The packed comparison retained the same completed building ring and
sampled support heights. In frozen views at both ends of the walk, forcing
the complete ranges, all instance cells and all passage candidates back
on gave identical pixels. This check covers the same resident scene. It
does not establish full visual equivalence across rebuilds or other modes.
Live tile timing, lighting and the walk endpoint vary. One opening had
an additional long pause after reveal. A repeat captured synchronous
program checks at startup but did not reproduce that pause.

### Stationary streaming after reveal

The [rainy street comparison](../../performance/station3d/stationary-streaming-2026-12-20.summary.json)
separates the first walkable view from the first green status sample. Most
of the road payloads were already on the client at reveal. Every subsequent
six-tile batch prepared terrain, roads, rails and curbs together. The
critical ground queue left little time for visible buildings. Once the
building slots filled, later mesh requests waited behind that work too.

Keep the initial four support tiles independent. During a sealed handoff
the current support ring can buffer up to the existing startup limit.
Delivery stays closed. At rest, combine up to three six-tile groups only
if the remaining corridor fits and every extra tile already has all its
companion payloads. A missing companion, expired corridor or turn keeps
the smaller batch. This reduced the measured ground publications from
five to three without changing the first support or readiness checks.

The frame scheduler looks for six successive display intervals of 30–100 ms
with at least 8 ms of spare time each. While the view stays settled, ground
and buildings can share up to 12 ms for nearby work. Six intervals of at
least 48 ms can allow up to 16 ms under a 32 ms combined ceiling, with a
measured scene cost of at most 23 ms. Panning, movement, flight and route
rides retain their own budgets. One slow frame cannot enable extra work.

The packed runs completed the same building ring and matched the sampled
ground heights. More CPU work can now occur on a stationary frame, and
more local payloads can be parked temporarily. Opening latency varied
between runs. Before the [rendering changes](#drawing-the-populated-street),
the populated street still submitted over four million triangles per frame.

### Predicting turns and reusing building parts

The [packed comparison](../../performance/station3d/predictive-cache-2026-12-20.summary.json)
separates the first view from a second visit to the same street. The
worker reuses verified indexed packets and their local projections. It
still reads each manifest. Inline survey geometry, terrain, roads, scene
assembly and GPU work remain on the path to the first useful view.
Reduced transfer is the most consistent benefit observed so far.

The detailed layer estimates motion every 400 ms. It looks three to eight
seconds ahead, subject to distance and memory limits. It uses loaded traffic
segments to find crossing streets and samples the selected rail branch on
a driven route. A crossing at another elevation can suggest an unnecessary
tile. These suggestions only affect building delivery and build order.
The observer, support and close visible street retain priority. A trail
of at most eight previously visited centre tiles can extend retention
for up to 45 seconds. Memory pressure disables this extension and the
extra predictions. No trail entry can initiate a fetch.

The repeat visits avoided requests for geometry already on disk. A slower
cold traversal and differences in completed detail make an overall frame
rate or startup improvement uncertain. The dense rainy street remained
expensive. Entering it took seconds, loading all detailed tiles took
minutes and the fully populated view was slow to render. Treat those
as separate problems when measuring the next change. The settled night
comparison matched the ground samples and the facade crop. The local
worker test also exercised a moved origin, corrupt bytes and stale records.
The remaining cross-mode
checks are in [the backlog](next-steps.md#5-arrive-before-the-camera).

### Progressive building coverage and initial support

The [packed walk comparisons and delayed responses](../../performance/station3d/progressive-street-2026-12-20.summary.json)
track first shell, whole tile, street opening and settled movement separately.
The [aggregate gate](../../website/station-3d/core/aggregate-gate.js) retires
one coarse building only after the committed meshes include the matching
owner in every required shell bucket. Sharing a bucket with a completed
neighbour is insufficient. A large incoming tile can request one early
upload after eight owners, within the normal frame budget. The complete tile
still controls delivery, selection coverage and startup. Grouped models,
proposal buildings and visual replacements retain their existing handoff.
Walls and openings still share feature preparation. This change lets shell
coverage advance independently of other buildings and later surface detail.

The observer tiles can use local wall classification while waiting for
street-facing data. The proposal cut and demolition decision still comes
first. Late data updates the prepared input. Only a match against an already
classified object needs a retained visual replacement. Give other tiles up
to 250 ms to avoid repeating work. A timed-out frontage transfer retries
once. Keep the existing surfaces if the read ultimately fails.

Initial elevation includes the anchor, nearby sampling margin and any pinned
route. Outer reads get up to 120 ms more and rejoin the ordinary streamed
window, including arrivals during compilation. Water and the shared greenery
index start alongside elevation. If the wide index is slow, a smaller request
can satisfy just the four observer curb tiles and their neighbours. A pending
ground change can be ignored at reveal only for strictly distant curb keys or
terrain evictions. Unknown extents, road grades, rails and changes to local
support still block. Viaducts use available road clearance in the first
generation. A late road index retains the existing follow-up path. Refresh
the walker's ground sample against published roofs before spawn recovery.

### What holds up the first street

The following analysis predates progressive publication.
The [building wait measurements](../../performance/station3d/building-waits-2026-12-20.summary.json)
separate the first network request, inputs available to the builder, publication
of detailed geometry, release of the loading screen and later work. They cover
two live starting locations on the packed engine after the rail snapshot fix. They
measure publication events. A separate pixel comparison is still needed for
visibility and appearance.

**Terrain preparation delayed even the first request.**
[Terrain startup](../../website/station-3d/world/terrain.js) awaits the surrounding
base cells and nine support meshes before the ordinary building layer starts.
The bootstrap path processes one terrain mesh at a time. Previously its
upload iterator spread even cheap checks over separate frames. Four central
tiles yielded 59 times each for validation. In one run the checks used 8.6 ms
of CPU time spread across about 1.94 s.

The old distance order sent four outside tiles ahead of the final corner
of the required square. During startup the engine now sorts the nine
required tiles first. Movement keeps its original distance and direction
priorities.

An in-browser experiment grouped consecutive validation steps and checked
the elapsed time after each one, stopping at 1 ms or 64 steps.
It kept the checks, shader waits and publication boundaries.
The first detailed request moved from 3.19–3.22 s to 1.08 s in two runs per
variant. With animation callbacks paced at about 30 Hz, the first request
moved from 11.34 s to 3.11 s and the street opened in 34.97 s instead of
44.76 s. Both runs published the same four support tile keys before reveal.
The paced result represents one live pair on the same machine.
The serial upload path now uses those limits. Coordinated ground updates keep
their existing deadlines. Shader waits, cancellation, packet rejection and
support publication retain their separate checks.

In the [packaged comparison](../../performance/station3d/building-progress-2026-12-20.summary.json)
with a 33.3 ms median animation interval, the first building request moved
from 12.08 s to 2.38 s. The street opened at 37.30 s, down from 48.11 s.
Both runs reported the same four detailed observer tiles at reveal. The
host probe read 1.00 and 1.09. This pair used paced callbacks on the same
machine. Slower devices may still spend over 30 s loading.

**Data arriving early does not guarantee a detailed street.**
In the dense control all four [building tiles](../../website/station-3d/world/buildings.js)
had their inputs by 7.48 s. All queued features waited for coherent ground at
15.92 s, including parts with authored heights. Rail visual preparation was
still pending near 12.43 s. The coordinated ground pass included 1.49 s of
waiting for terrain compilation. The first detailed tile published at 17.82 s
and the street opened at 18.20 s.

The four observer tiles can now prepare absolute-height model parts and
their walk indices off scene. On the first ground publication, the owners
finish before duplicates can wait on them. Cancellation frees reservations.
Proposal decisions, shared survey walls and foundations retain their
existing order. Walk surfaces, selectable objects and meshes enter the
scene together. Tile finalization still waits for every feature.

Check memory before moving more downloads forward. Of 123.77 MB in the first
four expanded mesh responses, 71.92 MB was repeated feature content. 143 of
420 serialized features were exact repeats. The [shared parts pilot](#shared-geometry-pilot)
needs provider support and ownership checks across tile eviction. These are
expanded bytes and cannot predict compressed transfer savings.

**A single slow response can hold up the whole start.** Each trial after the
control held one response after it reached the browser. Times start at world build.

| Response held | Added wait | First mesh request | First ground | Street open |
| --- | ---: | ---: | ---: | ---: |
| Control | 0 s | 3.25 s | 15.92 s | 18.20 s |
| Outer base terrain cell | 7.60 s | 10.73 s | 22.88 s | 25.49 s |
| Greenery and parking | 7.60 s | 3.22 s | 18.94 s | 21.66 s |
| Tree positions | 7.60 s | 3.20 s | 15.33 s | 17.90 s |
| One street-facing façade tile | 16.95 s | 3.23 s | 15.37 s | 23.62 s |

[Curbs](../../website/station-3d/world/curbs.js) need the parking and green
surface boundaries in the [greenery index](../../website/station-3d/world/decor.js).
A slow index kept the ground transaction waiting. [Street-facing data](../../website/station-3d/world/street-facing.js)
affects window placement. One delayed tile held the last near tile even after
the other three had published. Both reads previously lacked deadlines.

The second location had 0.42 MB of initial meshes. All four tiles had inputs
by 3.59 s. Nearby detail was ready at 12.80 s, but the street opened at 19.60 s
after a second road, rail and curb generation. [Startup readiness](../../website/station-3d/core/initial-world-support.js)
previously required settled ground across the entire window. Skipping a
local change could leave a vehicle on a different surface from the visible road.

### Building progress during travel and after stopping

The [frame scheduler](../../website/station-3d/core/frame-chunk-queue.js)
previously reserved nearby work exclusively for a runnable [ground generation](../../website/station-3d/world/ground-generations.js)
during ordinary interaction. Flight and its arrival window already shared
that budget. In a synthetic 600-frame run at each of four speeds the ordinary
building queue advanced zero steps until ground explicitly waited. In the
dense street after a 70 m walk, 214 building tasks made no progress for
9.41 s. During that interval the scheduler refused runnable building work
210 times while ground advanced 25,415 steps.

**Reject unconditional sharing.** A browser-only trial extended flight
admission to ordinary building work. It improved detail delivery but delayed
ground and worsened frame pacing in the 50 s after stopping.

| Measure | Original | Always share |
| --- | ---: | ---: |
| Detailed tile publications by end of capture | 9 | 15 |
| Oldest item classified in view, maximum age | 23.09 s | 10.06 s |
| Second ground preparation | 25.15 s | 37.29 s |
| Mean frame interval after stopping | 34.48 ms | 40.81 ms |
| 95th percentile after stopping | 50.2 ms | 57.4 ms |
| Worst interval after stopping | 302.9 ms | 422.0 ms |

**Bounded progress during ordinary travel and stops.** A runnable building job
with visible or support work at least 500 ms old can share a ground frame
once the building queue has gone 160 ms without a step. Its allowance is at
most 0.75 ms and comes out of the existing near budget. An indivisible step
can still overrun. The scheduler charges its full cost. A dependency wait
cannot claim the turn. Flight and loading keep their own policies.

The [600-frame check](../../performance/station3d/building-progress-2026-12-20.summary.json)
repeated both callback orders with continuously runnable ground. At 0, 2,
25 and 55 m/s, aged visible work got 171 quarter-millisecond steps instead
of zero. Ground retained over 98% of its previous steps. Route rides also
got 171 building steps at both higher speeds. Flight building counts matched
the original check. These are deterministic scheduling results.

**Settled street at night.** In the first live comparison the average
walking frame interval increased from 16.94 to 21.04 ms. The automatic
resolution differed and host load rose from 9 to 45 across the pair.
The [repeat](../../performance/station3d/building-progress-2026-12-20.summary.json)
ran the candidate first, fixed both builds to high quality at DPR 1 and
waited for the surroundings to settle. Host ratios during the walk were
1.08 for both. In 20 s each of standing and walking, mean frame intervals
went from 19.21 to 18.36 ms standing and 20.26 to 19.09 ms walking.
Neither fixed run ended with a queue backlog or reported a queue item
over 50 ms. The candidate had four long frames standing still, up to 110 ms,
with 61–82 ms in rendering. The different outcomes leave no basis for a
general frame rate improvement claim.

**A short walk in rain.** Each [live pair](../../performance/station3d/building-progress-2026-12-20.summary.json)
used the same start, a roughly 70 m walk and 50 s standing still. The
automatic pair ran the baseline first. The high quality pair reversed
the order and fixed resolution at DPR 1. Both candidate runs staged 107
parts by the last sample before ground. Neither published any early.

| Measure | Auto baseline | Auto updated | Fixed baseline | Fixed updated |
| --- | ---: | ---: | ---: | ---: |
| Median host ratio | 1.03 | 1.03 | 1.03 | 1.06 |
| First building request, s | 3.28 | 2.29 | 3.22 | 1.12 |
| Street open, s | 18.45 | 18.65 | 17.69 | 14.92 |
| Intervals with visible work and no building steps | 45 of 64 | 0 of 38 | 50 of 75 | 0 of 67 |
| Oldest item in view, maximum age in s | 17.57 | 11.53 | 23.33 | 20.46 |
| Detailed tiles published | 8 | 9 | 9 | 9 |
| Second ground preparation, s | 29.02 | 32.63 | 23.65 | 24.28 |
| Mean interval walking, ms | 31.07 | 30.15 | 32.29 | 31.60 |
| Mean interval after stopping, ms | 37.40 | 43.63 | 39.12 | 38.29 |
| Worst interval after stopping, ms | 428.5 | 666.1 | 237.2 | 488.5 |

The longest measured stalls with visible work waiting were 9.85 and
11.33 s on the baseline. Both updated runs progressed between all such
samples, taken roughly 380 ms apart. A step does not guarantee a completed
tile. The updated runs still had 47 and 46 pending building stream entries.
The four initial responses contained the same 123.77 MB expanded. Holding
staged parts can cost memory. The last pre-ground heap estimate rose by
80 MB in one pair and was unchanged in the other.

The automatic run spent longer preparing ground and rendering after the
stop. The fixed run was closer, with a much worse longest frame. No
building queue step exceeded 18 ms. One updated run spent 78 ms parsing
a mesh response. Ground binding work exceeded 50 ms in all four runs.
The largest sampled hitch in the fixed candidate included 457 ms in
pedestrian updates. Trace that work before increasing the building budget.

Track requests waiting behind the four occupied [delivery slots](../../website/station-3d/core/shared-tile-session.js).
The global network slot returns after decoding, but each building delivery
keeps one of four source slots until subscriber work completes. Raising the
count alone risks keeping more large responses in memory.

The second route covered 649 m in flight. The average interval between
frames was 16.95 ms. One gap reached 325 ms during travel and another
reached 633 ms after release. The building stream drained, with no sampled
retries or build failures. Capture a browser trace around the gaps before
assigning a cause. On the dense route, separate
queue measurements identified a 156 ms road-structure shader binding step.
Investigate first-use graphics work alongside delivery and memory pressure.
These live comparisons had clean engine host samples but different arrival
orders and workloads. They leave the existing cross-mode acceptance gates open.

### What a turn exposed

The [turn diagnostic](../../performance/station3d/building-turn-2026-12-12.summary.json)
separates two costs that the straight walk missed. First, the preview replayed
only recorded requests. Turning moved the prefetch corridor beyond that
recording, even while the observer remained near the start. In one session
57 missing mesh tiles generated 949 failed reads as the engine tried to
recover. The interactive preview now uses a separate recording for the
observed misses and reads new tiles from the provider. Both headed walks
loaded ten photos and drained without HTTP failures. Neither qualifies for
the controlled comparison above. Keep acceptance replay isolated from live
data and check HTTP responses alongside the engine's queue counters.

Second, the current provider can return **93.6 MB of JSON for one 100 m
tile**. Across 59 previously missing mesh tiles, gzip reduced 1,163 MB to
131 MB, but the client must still decode the expanded content. Models with
explicit materials accounted for 92.7% of raw feature bytes. **42.0%** of
feature bytes matched an earlier tile exactly. The renderer can skip drawing
a duplicate only after receiving and parsing it. One heading change and walk
received 600 MB of decoded building responses. Chrome reported 3.40 GB
of JavaScript memory in use for the page after the queues drained. This is
a single sample without forced collection. It cannot establish how much
the engine retained or predict the saving from sharing geometry.

### Shared geometry pilot

The [indexed mesh receipt](../../performance/station3d/building-indexed-2026-12-12.summary.json)
separates encoding, reuse and rendering. The provider keeps IDs, materials
and footprints on the tile, replacing eligible closed triangle meshes with
content hashes. A session worker checks the hashes and projects each unique
vertex once. A tile still waits for all its pieces. The
[provider contract](../provider-contract.md#shared-building-parts) is opt-in.

The last preview supplied 98 ordered requests for 87 tile keys. Two keys
shared a response body. We froze the remaining live responses and compared
the same inputs, including the return. The following totals use decimal MB,
gzip level 3 per response and an ideal cache for the shared column.

| Transport over 98 requests | Original | Indexed per tile | Shared |
| --- | ---: | ---: | ---: |
| Expanded MB | 570.2 | 160.9 | 128.4 |
| Gzip MB | 60.5 | 48.0 | 33.9 |
| HTTP requests | 98 | 153 | 138 |

All 2,992,151 indexed triangles matched the input point for point, including
closure and order. The overlapping 59-tile stress sample fell from 1,163.4
to 200.1 MB expanded and from 131.3 to 64.1 MB gzip. Its 6,418,960 indexed
triangles also matched.

For rendering, four fresh headed Chrome processes alternated JSON, indexed,
indexed, JSON against the same frozen inputs. The high quality 960 × 540
DPR 1 view moved north, turned east, reversed, then turned back. The
route approximates camera motion from demand. This isolates the detailed
building layer on flat ground and retains all 87 distinct tiles. Repeated
tile requests therefore hit resident tiles. Both indexed runs downloaded
832 parts exactly once each, with 39 batch requests on top of 87 manifests.
All runs reached 3,148 buildings, 832 stated materials drawn and 90 drained
frames with no failed resources.

| Isolated diagnostic | JSON | Indexed with sharing |
| --- | ---: | ---: |
| Four initial tiles ready | 1.77–1.84 s | 1.75–1.93 s |
| Median request to detail ownership | 1.41–1.44 s | 1.43–1.45 s |
| p95 request to detail ownership | 6.94–7.26 s | 3.48–3.54 s |
| Tiles owning detail 14 s after the initial gate | 60 | 66 |
| Last tile after gate | 33.50–33.68 s | 20.49–20.62 s |
| Main-thread JSON queue CPU | 4.53–4.55 s | 0.58–0.59 s |
| Moving frame interval p99 | 20.9–22.7 ms | 13.4 ms |
| Long tasks after gate | 13–21 | 0 |
| Peak sampled JS heap | 2.50–2.82 GB | 1.23–1.29 GB |

**Dense turns improved most.** Startup and the median tile showed no clear
gain. The slowest building queue item still took 24–25 ms with sharing.
The host probe varied, especially in the first pair. Heap samples exclude
GPU memory and do not establish retained bytes. The local server avoids
wide-area latency, and detail ownership precedes any pixel comparison.
Settled triangle totals and atlas page counts varied across runs despite
equal building totals. Keep the [appearance, selection and support checks](next-steps.md#6-qualify-shared-building-geometry)
open before enabling this on a production provider. Earlier attempts,
including the wrong drain count and reused-browser memory sample, remain
in the receipt.

### Shared parts and roof queries

The [packed walk receipt](../../performance/station3d/street-geometry-2026-12-20.summary.json)
separates the inline changes from enabling the provider. In the initial
profile, 3.15 of 3.54 sampled seconds in pedestrian updates were actor
support, including 2.61 seconds on the vertical roof ray. Much of that
work tested faces already excluded from roof support. Skip excluded leaves
before raycasting. Preserve child traversal, passage cuts and the separate
step-capped floor query. Picking continues to use the original meshes.
Average reported walker time in the inline pair fell from 5.00 to 0.96 ms.
The earlier single 457 ms pause was not isolated again.

Detached first use now checks link status before asking Three to discover
bindings. A successful link skips synchronous driver log reads. Failed
links retain error diagnostics. Neither new run of the short route recorded
a road binding step over 50 ms. Batching the final MultiPolygon array
reduced the longest inline JSON step from 82 to 55 ms. In the compressed
pair the longest JSON step was 18 ms before and 4 ms with the new provider.
Individual driver calls, allocations and collection can still exceed a frame.

In the first four tiles, 191 references reused 88 packets. The comparison
checked all 280,984 triangles, including order and winding, material and
selection metadata, buffers, walk indices and one pick per part. Estimated
gzip bytes fell from 11.23 to 3.91 MB with greedy batching. The adapter
keeps small parts inline and retains immutable packets across source changes.
In a separate cache stress run, 176 MB of distinct decoded geometry exceeded
the 96 MiB cache. The reverse order read 64.8 MB of packets again. The
first visible owner kept its positions through eviction and source teardown.

**Arrival and frame pacing differ.** In the compressed pair the first
detail arrived at 14.0 s versus 15.3 s and the curtain opened at 15.1 s
versus 15.6 s. At the end of the short trip, the new run had published
15 tiles versus 8. The 44 seconds after stopping averaged 2.53 million
triangles versus 1.87 million. Mean frame time rose from 35.2 to 47.4 ms
even as p99 fell from 104 to 66 ms. This comparison mixes changes in
delivery, visibility and rendering cost.

With **all 52 tiles loaded** the two rainy walks started at the same
pose. The indicator first read ready at 316 s and 217 s respectively
(4.25 s sampling). Peak sampled JS heap fell from 4.48 to 2.35 GB.
The 52 inline reads totalled 103.5 MB compressed and 997 MB expanded.
The 52 manifests and 47 packet reads totalled 53.4 MB compressed and
155 MB expanded. These are local replays with no wide-area latency.
One baseline road request failed. The new build matched 121 ground
samples. In the right-hand facade sample 76,749 of 77,120 pixels matched
exactly during rain.

At rest the mean frame interval fell from 68.7 to 61.4 ms. During the
16-second walk it fell from 60.3 to 55.4 ms at about 3.9 million triangles
per frame. Walking p95 improved from 75 to 67 ms but p99 increased from
125 to 157 ms. The longest interval was still 325 ms. The baseline
reported three tile JSON and three ground queue steps over 50 ms,
the candidate zero in both queues. Other sources of stalls remain.

The settled night check preserved all 121 ground samples and the sampled
facade pixels. Mean walking frame time was 20.5 ms before and 21.4 ms
after. Both p95 values were 25.9 ms. Four intervals exceeded 50 ms in
the candidate, including a 250 ms pause. A baseline proposal request
failed, so this is a limited view check. Other layers came from live reads.
Keep long-distance, mobile and cross-mode qualification open.

### Close window detail

The [close facade check](../../performance/station3d/building-close-facade-2026-12-12.summary.json)
found a wall 4.09 m away drawing only its distant atlas. Multiple wall
layouts on one building shared a page and overwrote one another in the
close-detail index. The engine now keeps a separate owner per layout within
that draw batch. Eviction visits only the buckets each tile contributed to.
The additional records retain wall metadata and references to existing arrays.

Close procedural frames align to texel boundaries. The shader narrows the
blend when magnified and uses the original gradients for mip selection.
The existing high, medium and low caps remain eight, three and zero owners.
Larger walls can use a scaled painting within 256,000 pixels per map.
Walls too large to keep a two-pixel mullion at least one pixel wide still
use the base overlay.

At the same standing view, the median 10–90% colour transition measured
36 → 1 screen pixels at the frame, 20 → 2 at the centre bar and 54 → 2 at
the storefront. These measurements cover a single daylight view. The
separate night check exercises aligned lighting masks.

Repeating the indexed turn twice per build kept the last tile within
20.48–20.63 s after the initial gate. Moving p99 frame intervals were
13.4–14.1 ms before and 13.3 ms after. Sampled heap peaks rose from
1.23–1.25 GB to 1.26 GB. The first changed run had a 420 ms long task
before the gate, reaching it in 2.53 s. The repeat reached it in 1.81 s.
The cause of that startup outlier remains open. All four runs recorded
zero post-gate long tasks. The broader acceptance checks still apply.

### Flight and landing

The [flight receipt](../../performance/station3d/flight-arrival-2026-12-12.summary.json)
follows a 180 m eastbound jetpack flight from a settled start in headed
Chrome. The first grounded sample and eventual idle state answer different
questions. Loaded IDs include retained buildings outside the view. Mesh
counts use the camera frustum and bounding spheres, so occluded geometry
can count too. Changes to grouping can also affect the counts.

| Building preview | Previous, three flights | Current, two flights |
| --- | ---: | ---: |
| Loaded building IDs at touchdown | 1,230–1,338 | 1,553–1,558 |
| Loaded IDs after settling | 1,659 | 1,659 |
| Detail batches within 100 m at touchdown | 43 | 44–45 |
| Detail batches 100–300 m away at touchdown | 3–16 | 34–36 |
| Detail batches beyond 300 m at touchdown | 0 | 41–42 |
| Close facade meshes at touchdown | 6 | 6 |
| Time to final ground publication after landing | 8.0–13.2 s | 11.1–11.2 s |
| Time to quiet building queues after landing | 14.6–22.9 s | 16.2–16.3 s |
| In-flight p95 frame interval | 15.8–23.9 ms | 18.6–19.1 ms |

Most of the gain is farther down the street. The timing ranges overlap.
During the first 12 seconds after landing, the two current runs still had
four and six frames of at least 50 ms. Host contention varied and some
requests used a live fallback. These runs cannot establish a frame rate
gain, pixel coverage, or faster completion of the whole world.

One separate full-world run enabled mapped greenery, trees, street furniture
and water. It landed on a rooftop with 1,614 IDs loaded. Ground finished
16.1 s later and the building queues settled after 20.2 s. Foundation
checks kept existing tiles 59 times and detected changes 27 times.
No measured request failed. Turning back after the run exposed a failed
part read in the local preview. The host now publishes fresh parts atomically.
The same batch returned all 32 parts on three direct retries.

The walker predicts up to six seconds or 150 m along resolved horizontal
motion. Support and nearby visible walls keep priority. Crossing a projected
800 m boundary warms one horizon tile inside the existing retention ring.
The short flight does not cross that edge. Ground stays centred on the
player. Advancing its road requests during flight added work in the first
trial. Sharing the existing near allowance also delayed ground preparation.
Flight now allows up to two additional milliseconds under the existing
scene ceiling and leaves three quarters of the shared slice for surfaces.
The [arrival follow-up](#full-world-arrival) extends this split beyond
touchdown when both queues need it. Each queue sort samples a job's
priority once, and buildings reuse that view score until the next view.

Of 116 local indexed tile manifests, 38 had only survey meshes and stated
models together. Those tiles can keep their existing meshes if the survey
foundation queries still agree. Models use absolute elevation and add no
terrain samples. Relative buildings, demolition changes and failed checks
retain the complete replacement path.

The 16,376-triangle solid part from the stall report took 286 resumable
steps. Across six Node runs the longest step was 1.51 ms. The previous
synchronous preparation took 4.32–20.82 ms in the same harness. Positions,
colours, normals and lifted walk indexes matched exactly. Total CPU cost
overlaps. Publication, batching and WebGL remain outside that measurement,
so it cannot establish a replacement time for the reported 209 ms item.

### Full-world arrival

The [settling receipt](../../performance/station3d/flight-settling-2026-12-12.summary.json)
compares three flights on `8bdf16a` with two on the final build. Each flew
180 m east in the full-world walk and landed on the same roof. Timings
start at touchdown unless stated otherwise. The host load varied and the
local recording had live fallback. Treat the ranges as route diagnostics.

| Measure | Previous | Final |
|---|---:|---:|
| Ground publications since takeoff | 4 | 2 |
| CPU spent fitting curbs to terrain across those passes | 1.76–1.85 s | 0.95–0.97 s |
| Last ground publication | 14.4–17.8 s | 9.0–12.1 s |
| Last building mesh response | 17.1–20.3 s | 9.4–11.6 s |
| Building sources, construction and terrain checks quiet | 19.5–23.4 s | 13.7–16.1 s |
| Frame interval p95 over the first 12 s | 22.7–23.2 ms | 21.9–25.7 ms |

Road, rail and terrain passes now include pending curb changes at the point
they seal their inputs. Later changes stay queued. Counting completed
callbacks lets a refilling delivery queue keep moving. During approach
and for 12 seconds after landing, the next pass can retire tiles behind
the player up to six seconds early if their grace would expire during
preparation. Current, predicted and pinned tiles stay protected. This may
cost extra downloads on a quick return.

Adjacent curb vertices reuse the road IDs in the last grid neighbourhood
of an immutable road snapshot. Each point still gets an exact projection,
including ties and dependency reads. In a separate Node check, 10,000
queries over a 128-road union returned identical results. Median time
across eight samples per version fell from 98.7 to 16.9 ms.

After horizontal flight the scheduler can share time between ground and
buildings for up to 24 seconds while both have work. The existing scene
ceiling still applies. For missing horizon coverage, the engine can draw
one block of up to 16 temporary silhouettes from surveyed footprints and
heights already on hand. It skips uncertain ground, masked buildings,
courtyards and multipart shapes. These visuals confer no support or
collision readiness. Both flights sampled previews on six blocks in turn.
Visible flags alone cannot establish how much of the screen they filled.

Both final runs ended with 1,659 resident building IDs, 6,218 tree crowns,
49 terrain tiles and no pending work or previews. No measured request
failed. The worst frame in each landing window was 165.3 and 93.2 ms.
The first run had six frames at or above 50 ms within 1.1 seconds of
touchdown. The second had none in that interval. Investigate this burst
before increasing the preview or work allowance. Longer flights,
reversals and other movement modes still need separate comparisons.

#### Support cost and the view at touchdown

The [touchdown receipt](../../performance/station3d/flight-touchdown-2026-12-13.summary.json)
compares the packed engine at `8791009` with two changes. Walkable curbs
and seams now reject runs of 32 triangles by bounds computed after clipping.
Three.js still checks the surviving faces. Tree and hedge placement checks
the clock synchronously on each step, including rejected candidates and
individual hedge modules. The builder waits at the two-millisecond budget
or a movement pause and checks cancellation on resumption.

On the same 51 vertical probes after each flight, curb triangle visits fell
from 389,596 to 8,530. All support heights matched to the recorded centimetre.
The [geometry tests](../../website/station-3d/__tests__/curb-tile-geometry.test.mjs)
also compare full hits including face indices and UVs, clipped openings,
transforms and draw ranges. This saves CPU on descent without simplifying
the surface or changing collision buffers.

| 180 m flight, two runs per build | Previous | Updated |
|---|---:|---:|
| Median of moving `foot:ground` window means | 1.44–1.53 ms | 0.85–0.89 ms |
| Flight frame interval p95 | 21.5–24.2 ms | 19.2–19.5 ms |
| First 12 s after landing, p95 | 21.7–25.8 ms | 25.2–26.3 ms |
| First 12 s, frames ≥50 ms per run | 8, 3 | 2, 5 |
| Last 3.5 s idle, p95 | 16.3–17.6 ms | 17.1–20.4 ms |
| Last building work after landing | 14.4–17.7 s | 11.8–16.4 s |

These are paired route diagnostics. The in-page CPU probe rated all 144
known windows clean. System load jumped during the second pair and the
last baseline ended without focus. The first pair had 21.5 vs 19.2 ms
moving p95 and 16.3 vs 17.1 ms idle p95. Automatic pixel ratio adjustment
remained active. The second pair includes a worse idle p95 on the new
build. No idle interval reached 50 ms. The evidence supports cheaper
ground checks. It does not establish a general frame or settling gain.

One focused Chrome trace illustrates a trap in the layer labels. Three
seconds before landing, a 121.9 ms frame charged 96 ms to `foot:ground`.
The same frame contained 89.1 ms of major garbage collection. Reported
heap use fell from 652 to 385 MB. The interrupted code need not be the
source of those allocations. No major collection appeared in the following
7.7 s of post-landing trace. System load spiked during profiling, so use
this trace for attribution alone.

The [visual probe](../../tools/lib/perf-street-appearance.mjs) samples the
rendered canvas at 192 × 120, four times a second for three seconds and
twice a second thereafter. It compares each fixed camera with its own quiet
tail and rejects camera or projection drift. A pixel counts as changed if
any colour channel differs by more than 24 from the reference mean.
Pixels varying by more than 12 during the reference are excluded. Readback
can itself exceed 50 ms, so none of these flights enter the timing table.

| Changed pixels out of 23,040 | Touchdown | +1 s | +3 s | Background quiet |
|---|---:|---:|---:|---:|
| Roof, previous | 70 | 70 | 67 | 13.9 s |
| Roof, updated | 36 | 35 | 33 | 15.6 s |
| Street without vehicle rendering, previous | 2 | 2 | 2 | 21.3 s |
| Street without vehicle rendering, updated | 17 | 17 | 5 | 21.1 s |

Each row is one flight. Both builds stayed within 1% at every sample
on these two views. The 230 m landing turns north down a narrow street.
In the original traffic-on pair a passing truck obscured the centre of
the updated view. At touchdown 1,779 of 21,580 stable pixels differed.
The repeat hid the vehicle group at key release in the probe alone, with
simulation still running. In both repeats the lower crop had zero changed
pixels at touchdown. The street ended with 2,062 resident buildings and
6,235 broadleaf tree crowns in all four captures.

The short routes did not reproduce the reported bare landscape. These
samples can miss small details, absent objects of similar colour and
anything still missing at the end. Traffic, viewpoint differences and
automatic quality changes preclude ranking the builds from these counts.

#### Landing beyond the decor window

The [park flight receipt](../../performance/station3d/flight-park-2026-12-13.summary.json)
compares the packed walk at `de1c61e` with the updated renderer. From
a settled start, fly 1.09 km across the 900 m decor boundary, turn west
and land among trees with traffic on. The first pair of visual captures
landed within 30 cm of one another. Trees were already visible on both.
In the earlier build the foreground was brown through 13.79 s. At 14.59 s
the lawn and path were visible. In the new build both were present before
touchdown and stayed visible. Further grass and trees appeared in the
background later. These are sampled views of one approach.

The coarse CPU query already reported grass during the approach. The
timing of the close paint page tracked the visible change much better.
The compositor used to submit each group of polygons to every intersected
block separately. Now each block gets its own ordered index range in a
shared mesh. A flat vertex value supplies the exact material ID. Scissors
remain disjoint and every block replays the same triangle order. The
original source ranges remain available for inspection. Batches share the
existing byte limit with the source geometry and fall back to individual
draws when there is no space or no saving. The frame and pixel limits,
copy rules, terrain, collision and publication boundary are unchanged.

On the last coarse page of both visual captures, 2,304 logical submissions
became 181 draws with the same 1,747,332 bytes of source geometry.
The [GPU check](../../website/station-3d/__tests__/fixtures/ground-paint-proof.js)
found zero incorrect material IDs in 147,077 samples across six cases and
zero mismatches across six incremental page updates. It also checked
reversed delivery, holes, removal, separate decks and stale work.

| Separate timing flights, two per build | Previous | Updated |
|---|---:|---:|
| Near paint at a point 11 m ahead, relative to landing | +11.1 to +15.9 s | −0.9 to +1.3 s |
| Ground-paint submissions during the route, including copies and clears | 12,020–12,563 | 2,445–2,760 |
| Final ground publication | +46.1 to +54.2 s | +28.8 to +29.1 s |
| Final tree group replacement | +45.1 to +53.0 s | +28.3 to +28.6 s |
| Final greenery group replacement | +55.2 to +63.8 s | +33.3 to +34.5 s |
| Building queues quiet | +60.8 to +70.6 s | +41.4 to +44.5 s |
| Flight mean frame interval | 15.05–15.99 ms | 15.00–15.23 ms |
| Flight p95 | 21.3–23.1 ms | 21.4–21.9 ms |
| First 12 s after landing, p95 | 24.5–27.9 ms | 26.6–29.2 ms |
| First 12 s, frames ≥50 ms | 5, 7 | 11, 7 |
| Final 3.5 s idle, p95 | 19.7–22.1 ms | 19.6–20.3 ms |

All 444 timing windows passed the in-page host check. The first baseline
ended without focus and filled three uncached requests. The second pair
needed no live responses. All four ended with empty queues, no observed
retry, ground failure or missed support, and at least 2,449 buildings.
The tree group changed seven times per flight. Final broadleaf counts
differed by 11 out of about 5,500. Moving windows and traffic differ, so
these comparisons cannot establish object parity. The near paint timing
is a cache observation. Only the separate visual flights measure pixels.

Frame pacing remains uneven. The worst intervals after landing in the
first 12 s were 251 and 194 ms before, 184 and 263 ms after. The second
updated run also logged a 1.99 s stutter while opening the world, before
the flight, with 1.93 s charged to a facade item. Preserve it separately
from the timing windows. The interrupted code alone cannot identify the
cause. There was no recurring new paint item above 50 ms.

Chrome allocation sampling revealed a separate cost. Every road support
check copied the bucket map, then each footprint repeated the group check.
The engine now captures membership once, checks live dependencies across
yields and validates all rows once before individual footprint checks.
The [road test](../../website/station-3d/__tests__/road-aggregate-publication.test.mjs)
counts revision reads and invalidates the last of twelve buckets to
ensure the whole update is rejected. For one validation with 12 buckets,
revision reads fell from 156 to 24. With 64 they fell from 4,160 to 128.
Both versions rejected a change to the final bucket.

From roughly 650 m east of the start to 12.5 s after landing, the profile
attributed 3,191 MB of allocations to ground-cover footprints before and
1.6 MB after. The main thread sampled 13.55 GB and 6.08 GB in total.
Workers sampled 5.00 GB and 5.81 GB, mostly terrain cutouts. The updated
profile contained roughly half as many frames and varied its pixel ratio.
Use these samples to identify hot code only. They include objects collected
during each run and cannot establish a total memory or allocation saving.
The timing comparisons above exclude profiling.

The repeat allocation capture also ran at about 30 fps. It recorded
2.5 MB for footprints, 915 frames and zero ground publications during
sampling, versus 1,801 frames and two publications in the baseline.
Only 204 building IDs were resident at touchdown. The near page arrived
20.2 s later and building work ended at +112.5 s. That prompted a separate
comparison without allocation sampling.

#### Streaming during a 30 Hz flight

The [cadence receipt](../../performance/station3d/flight-cadence-2026-12-13.summary.json)
uses the same park route and the packed walk at `2b86a3f` as its control.
After the initial world settled, the diagnostic page passed through about
30 animation callbacks per second. It left the CPU, GPU and data provider
alone. Both versions ran with traffic, adaptive resolution, detailed
buildings, terrain and vegetation.

At 20 m/s the scheduler used to allow 6 ms for nearby work and 0.5 ms for
delivery per frame during flight. Halving the refresh rate halved the
available work per second. After six consecutive 28–42 ms intervals the
adaptive scheduler can now allow 12 ms for nearby work and 1 ms for
delivery. When the two producers compete, the ground compiler can take
9 ms and buildings get 3 ms. This also applies during the existing shared
arrival window while both have work. Normal walking, driving, rail,
loading and offline baking retain their budgets.

The clock comes from animation frame timestamps. The engine requires
a measured scene cost of at most 13 ms and checks that this cost plus
the preceding frame's charged queue time fits within 25 ms. A fast frame,
long gap or expensive scene drops the extra allowance. The scheduler
still subtracts scene work and charges indivisible overruns in full.
GPU upload limits and the conditions for publishing ground are unchanged.

| Packed walk, two capped flights per build | Previous | Updated |
|---|---:|---:|
| Near work per second during forward travel | 103–109 ms | 153–156 ms |
| Resident buildings at touchdown | 183–347 | 443–772 |
| Broadleaf crowns at touchdown | 4,747–4,748 | 5,381 |
| Fine ground page 11 m ahead, relative to touchdown | +8.5 to +14.4 s | −2.4 to +0.5 s |
| Final ground publication | +57.3 to +58.4 s | +38.2 to +41.7 s |
| Building queues quiet | +89.7 to +90.2 s | +70.2 to +70.7 s |
| Flight mean frame interval | 33.56–33.62 ms | 33.52–33.58 ms |
| Flight p95 | 39.2–39.8 ms | 41.4–42.4 ms |
| First 12 s after landing, frames ≥50 ms | 5, 5 | 5, 7 |
| Final 3.5 s idle mean frame interval | 33.24–33.30 ms | 33.33–33.40 ms |

The first updated flight ran 3.8 s longer than the first control. The
repeat pair took 53.53 and 53.57 s in the air with the same pixel ratio.
At x ≈ 954 m, 48.94 s into both flights, the control had 183 resident
buildings and the updated version had 416. All four flights ended with
empty queues, 2,449–2,458 buildings, 5,518 broadleaf crowns and no observed
retry, failed ground publication or missed support. All 546 capped host
samples passed. The close page remained resident after it arrived. Page
residency and scene counts are proxies for what a player sees.

The means conceal some uneven pacing. The first updated run already
showed a 1.58 s curb item in its first trace sample, before the controlled
flight interval. The longest interval from takeoff through settling in
that run was 276 ms. No second capped run reproduced the long curb item.
The cap tests fewer callbacks on one machine. Actual slow hardware may
leave less spare time for construction.

The back-to-back native pair showed no 12 ms allowance in the sampled
windows. All 196 host samples passed. Mean intervals went from 15.63 to
15.85 ms in flight and 17.86 to 17.95 ms at idle. The worst frame went
from 191 to 315 ms. The updated flight had fewer buildings at touchdown
(1,395 versus 1,564) and its fine page arrived 2.2 s after landing versus
2.0 s before. Building work finished at +38.1 versus +44.5 s. These mixed
results provide no evidence for a speedup at native refresh. An earlier
control overlapped packaging and is retained separately in the receipt.

#### Road uploads during ground replacement

The [road upload receipt](../../performance/station3d/flight-road-uploads-2026-12-13.summary.json)
compares the packed walk at `370ed8c` with the same park flight after
grouping small road meshes. Each ground replacement already publishes
its meshes together. Previously each mesh took a separate offscreen
render and yielded a frame, even when its shader was ready and most of
the 256 KiB allowance was unused.

The receiver now sends up to four adjacent meshes to the existing
uploader. It splits the group at the byte limit and still submits an
indivisible oversized mesh alone. Other road updates keep their own
publication boundaries. The interactive path still yields after each
pass. Each mesh keeps its own draw, material, geometry and owner.

In two instrumented flights the first road replacement handled 63
meshes and 5,083,976 bytes each time. It took 63 passes before and 27
after. Replaying the control sizes with fixed groups of two, four and
eight predicts 35, 26 and 25 passes respectively. Four keeps the scan
small and captures most of the available saving. Across the full route,
359 meshes took 359 passes before and 366 took 172 after. Neither run
showed a road shader wait, a grouped upload above the cap or two road
passes at one frame timestamp. These runs include tracing overhead and
elevated machine load, so only the uninstrumented flights below inform
the timing comparison.

| First 30 Hz pair | Previous | Grouped |
|---|---:|---:|
| Road upload generator visits | 646 | 262 |
| CPU time in those visits | 210 ms | 92 ms |
| Total time between visits within the upload phase | 12.01 s | 5.75 s |
| Longest road upload step | 2.8 ms | 1.2 ms |
| Flight mean / p95 interval | 33.66 / 42.1 ms | 33.56 / 42.0 ms |
| Frames ≥50 ms in first 12 s on ground | 4 | 6 |
| Final 3.5 s idle mean interval | 33.35 ms | 33.32 ms |
| Last ground publication | +44.42 s | +44.08 s |
| Building queues quiet | +74.15 s | +74.80 s |

All 261 host windows passed in this pair. Time between visits includes
other work and waiting for the next frame. It cannot be subtracted
directly from the player's wait.

The first capped pair took 53.63 and 53.76 s in the air. In the first
road replacement the gap between upload steps fell from 2.20 to 0.79 s
in total. The updated engine published the third ground update 10.3 s
before landing, versus 5.4 s before in the control. The fine page 11 m
ahead was ready 1.2 s before landing, versus 1.5 s after. But the
updated flight also had fewer resident buildings at touchdown (481
versus 667), and the last ground update was only 0.34 s earlier.

The two engines prepared different work as they crossed the same
neighbourhood. Over eight ground updates each, the updated run rebuilt
107 terrain tiles versus 99 and recompiled 523 road owners with changed
physical dependencies versus 396. Both counts include repeat visits.
Road geometry grew from 27.3 to 33.5 MB. No update rebuilt every road
owner. A faster preparation step can change which inputs are ready when
the next ground update starts. This pair cannot isolate that effect
from differences in source delivery or host load.

At native refresh the first road replacement spent 0.70 s between
upload steps in the control and 0.33 s after grouping. Flight mean
intervals were 15.25 and 14.90 ms, idle means 21.40 and 17.31 ms.
Building work finished at +66.3 and +38.7 s, but the control encountered
a busy host sample, a 63.5 ms landmark item and substantially higher
system load towards the end. Treat the settling difference as inconclusive.
Both flights had a 261–265 ms gap in the first five seconds on the ground.
Samples on both sides showed terrain geometry prewarming. The overlapping
browser tasks lasted 260 and 263 ms. The samples do not identify their
cause.

The repeat ran the updated build first at 30 Hz. It reproduced the
same geometry byte totals and terrain tile counts per build. The gaps
between road upload steps fell from 11.07 to 6.13 s, but building work
finished at +84.1 s versus +71.3 s previously. System load rose sharply,
the flight lengths differed by 4.3 s and the updated run recorded an
82.5 ms landmark item. The previous build reported a 388 ms facade item
in its first window. Keep this pair for work counts. Across all three
timing pairs, fewer building IDs were resident at touchdown after
grouping. Counts can fall during a replacement while the previous mesh
remains visible. There is no demonstrated overall landing speedup.

The repeat added building counters to the existing samples. After the
last source tile finished, the previous and updated builds spent another
9.0 and 13.9 s respectively finishing replacements. Every sample in
those intervals had an active replacement. Both slots were occupied in
30 of 35 and 43 of 54 samples. Four and five additional terrain checks
respectively found changed support. Neither run showed a queued regional
rebuild in that interval.

All eight flights ended with empty queues, 5,518 broadleaf crowns and
2,449–2,458 resident building IDs. There were no observed failed requests,
retries, missed ground support or failed ground publications. In a separate
real-GPU fixture four independent meshes drew in one pass, matched an
independent renderer pixel for pixel and needed no new shader links on
first display. Full-world visual and cross-mode checks remain open.

#### Surveyed foundations after landing

The [foundation comparison](../../performance/station3d/flight-foundations-2026-12-13.summary.json)
follows the same 1.09 km park flight. A surveyed building has an absolute
base height. The strip below the wall follows terrain, road formations and
tunnel roofs. Previously one changed sample could reconstruct a whole
tile, including windows and roofs whose inputs had stayed fixed.

The engine now records those samples per eligible building. It checks
exact values, prepares changed strips off scene and verifies the whole
set of owners before replacing any. Only affected geometry buckets
need assembly. Their previous meshes and picking ranges remain live
through upload. A stale check restarts. An unsupported change, incomplete
capture or more than 64 changed strips uses ordinary tile replacement.
The cap of two simultaneous tile replacements still applies.

At native refresh the time from the last building source tile to
settled queues fell from 13.58 to 5.89 s. The last source finished
1.34 s later, so the overall wait from touchdown fell from 43.84 to
37.50 s. The updated build refreshed 118 strips across 15 tile updates.
It verified 945 unchanged foundations, including tiles that would already
have been retained. Four intervals isolated the selective path with
34 changed strips and 72 matching neighbours. At rest both builds had
2,449 building IDs and 5,518 broadleaf crowns.

All 203 native host windows passed the contention check. Mean frame
intervals were 17.16 vs 17.06 ms in flight and 20.21 vs 21.35 ms at
rest. In the first 12 s after landing they were 18.98 vs 20.79 ms,
with 5 vs 10 intervals of at least 50 ms. The control had an 869 ms
gap in flight with 842 ms attributed to ground preparation. The updated
build already showed an 80 ms survey construction item and two long
ground items in its first window. Both runs saw a gap over 200 ms
during terrain receiver compilation about 16 s after touchdown.

The first 30 Hz pair had different resolution histories and two
contended samples on the updated build. The time after source delivery
fell from 12.93 to 1.34 s, but the last source finished 17.15 s later.
Total settling time rose from 70.38 to 75.94 s. Keep this as a mixed
result. Source completion includes subscriber construction.

With the updated build first at 30 Hz, the same comparison went from
21.17 to 6.93 s after source delivery and from 79.79 to 59.67 s after
landing. Mean flight intervals were 33.59 and 33.57 ms. All 254 host
windows passed, but the updated flight spent 3.72 s longer airborne
and observed seven ground publications instead of eight. System load
varied. The control reported a 269 ms contact shadow construction item
in its first window. All three pairs spent less time settling after
source delivery. Overall arrival time varies.

All six flights reached 20 consecutive idle samples without request
failures, retries, missed ground support or failed ground publications.
The new sample buffers used 2.27–2.31 MB at rest versus 1.78–1.81 MB.
The largest reservation in the timing runs was 2.90 MB under a 10 MiB ceiling.
This excludes object overhead. In both repeats 45 of 54 resident source
tiles qualified. The other nine included 14 footprint extrusions,
237 surveyed features and 533 modelled parts before deduplication.
Seven had just one extrusion. These counts describe the opportunity,
not the number of buildings rebuilt or visible. The geometry fixture
compares position, normal and UV buffers against a fresh build and checks
neighbouring picking identity.

A separate uncapped consumer walk showed trees, textured foreground
grass and the path at the first screenshot after touchdown. Farther
between the trees there were pale and brown patches that became grass
by the final frame. A resident fine page at the camera does not mean the
whole visible ground is ready. Live cross-mode appearance, selection
and support still need separate checks.

#### Mixed building tiles and shared ownership

The [mixed-tile comparison](../../performance/station3d/flight-mixed-tiles-2026-12-13.summary.json)
follows the same park flight. One relative extrusion used to force every
surveyed building and modelled part on its tile through reconstruction.
The engine now computes a single base elevation for each polygon during
construction. Its walls, doors, roof and foundation use the same height.
At the next ground publication the engine checks the same outline by
feature and polygon index, then the ground and tunnel samples used by
the strips. If they agree, the surveyed strips can still update
independently. Changed shared inputs, missing evidence and incomplete
captures keep the full replacement path. Pure extrusion tiles still
use that path. The shared sample ceiling remains 10 MiB.

**A faster first attempt lost buildings.** A neighbour could skip a
building that already had an owner. Evicting that owner left a gap
until an unrelated reconstruction happened to pick up the building.
In a paired repeat the first attempt lacked 29 IDs present in the
control, including 26 modelled parts. Every one also appeared in a
departed tile. The receipt preserves all six flights from this
investigation.

Each resident tile now remembers which IDs it actually skipped.
Eviction queues an ownership check for the affected tiles. Temporary
changes during a visual replacement leave neighbours alone. At rest
the engine verifies the released IDs again and combines outstanding
claims with any queued ground work. A missing owner requires the normal
retained replacement. This can add work at the edge of the window.
Eviction also drops obsolete queued payloads immediately during flight.

| Park landing, seconds after touchdown | Native control | Native change | 30 Hz control | 30 Hz change |
| --- | ---: | ---: | ---: | ---: |
| Last unfinished building job classified visible | 32.04 | 23.88 | 50.90 | 39.46 |
| Last building source tile finished | 20.61 | 23.88 | 51.93 | 42.04 |
| Last building work including assembly | 33.53 | 31.99 | 57.53 | 43.62 |
| Last greenery replacement | 34.50 | 36.67 | 49.84 | 44.92 |
| All monitored queues settled | 35.24 | 37.16 | 57.53 | 45.95 |

Across each final pair the changed build kept all 2,449 control IDs
and recovered nine additional IDs shared with departed tiles. Three
flights ended with 5,518 broadleaf crowns. The capped control ended
with 5,507. There were 15 successful mixed
checks at native refresh and 13 at 30 Hz. These can include repeats.
Time spent occupying the two replacement slots fell from 47.45 to
11.55 tile-seconds and from 71.16 to 15.68 tile-seconds respectively.
Each active tile counts once per second. Peak reserved sample buffers
rose from 2.96 to 3.26 MB at native refresh, excluding object overhead.

Visible job completion measures queue state. Mesh publication and
visible pixels need separate checks. In the native pair, decor kept
working for about five seconds after building work ended on the
changed build. Total settling was 1.92 s slower. At 30 Hz the
changed build had one fewer ground publication. These are individual
flights with variable system load, dynamic resolution and source timing.
All 412 final host samples passed the in-page contention check.

Mean native frame intervals during flight, the first 12 s on the ground
and final idle were 15.69, 20.17 and 17.47 ms before and 16.03, 21.39
and 17.49 ms after. The changed native landing included a 475 ms pause.
The capped pair stayed within 0.4 ms on those means. Its changed run
already showed one 157 ms surveyed skirt item in the first sample,
which includes startup. The four final flights had
no observed HTTP errors, retries, failed ground publications or missed
ground support. Live appearance, selection and support checks in other
modes remain open.

**Ground between the trees.** In a separate uncapped walk, all eight
CPU probes reported grass at touchdown. A screenshot showed pale
patches beyond the nearest path. At 1.71 s, five camera rays into
grass hit the same terrain tile and read material ID 8 in all four
fine texels. The middle page still covered the origin and missed the
landing. The coarse page returned zero at those points. At 34.27 s
the middle page covered all five points with ID 8, the coarse reads
were still zero and the patches were green. The former shader faded the
fine page with pixel footprint even when the next page cannot cover
the point. At 30 Hz both final flights also lacked the fine page at
the observer for about ten seconds after landing.

### Ground coverage after a flight

The [ground coverage comparison](../../performance/station3d/flight-ground-coverage-2026-12-13.summary.json)
isolates the shader change on top of the mixed building fix. The shader
now checks whether the next coarser page covers the point and whether
its data is current before fading with distance. It still softens page
edges. The change adds a bounds check and can keep sampling fine paint
longer. It needs no new textures, downloads or ground publications.

In two separate headed Chrome walks, the first screenshot requests
were 666 ms and 249 ms after touchdown. Compare each view with its own
settled frame. Of the pixels green at rest in a band between the trees,
16.5% were green on arrival before the change and 81.5% after. In the
foreground the figures were 99.8% and 100.0% rounded. The two landings
were about 25 cm apart. The paths branching to the right appeared
earlier. Distant patches outside fine coverage still filled in later.
At 1.25 s the middle page still missed the park and the coarse page
returned zero. By 31.63 s the middle page covered the park.

Eleven headed WebGL2 cases per shader reproduced the loss of colour
with missing or stale middle coverage and verified the new fallback.
Normal distance blending, rejection of stale fine paint, rank checks
and empty results outside coverage remained intact.

In a separate native timing pair, both versions finished with the same
2,458 building IDs, 5,518 broadleaf crowns and nine ground publications
after takeoff. Mean frame intervals during flight, the first 12 s on the
ground and idle were 14.99, 20.59 and 17.58 ms before and 15.99, 21.72
and 17.45 ms after. All 184 host samples passed the in-page contention
check. System load varied and the control ended without focus. The
changed flight included a 1.53 s pause in motion, a 629 ms pause after
landing and a single 61 ms road generation item. The pair does not
isolate the cause of the pauses. Total settling was 33.09 and 33.34 s.
This fix improved coverage where fine paint was available. The
[next comparison](#ground-paint-at-different-display-scales) measures
the delay before that page arrives at 30 Hz.

### Ground paint at different display scales

The [paint comparison](../../performance/station3d/flight-paint-texels-2026-12-13.summary.json)
uses the previous shader fix as the control. Two things could leave a
park pale at landing, even with grass in the source plan at takeoff.

**Wrong texture coordinates.** Copies use texture pixels. The clear and
draw calls used the renderer's canvas scissor, which Three.js scaled by
the display pixel ratio. As a result a moved page could draw a block
over retained pixels or miss its intended block. Even a populated page
could contain zeros where the CPU found grass. Changing resolution
between steps could send a clear and its redraw to different places.

The compositor now sets the scissor on the texture target in texels,
then restores the target's previous rectangle and test flag. The
[headed WebGL2 fixture](../../website/station-3d/__tests__/fixtures/ground-paint-proof.js)
reproduced 160 mismatches among 1,024 pixels after diagonal movement at
1.5×. With the fix, six updates at each of 0.75×, 1×, 1.5× and 2×
matched all 24,576 expected pixels. The fixture also checks the previous
framebuffer and scissor, retention of the old page, removal, stale work
and physical support.

**Long gaps between paint steps.** The previous scheduler could give
a movement page no turns while physical ground was runnable. The next
source transaction then had to wait for the page to finish and release
the only spare texture layer. Paint now shares the existing flight and
arrival allowance with buildings. The physical surface tier keeps its
reservation. The visit limit scales with frame time during motion.
Source and movement work still share a 1 ms submission budget and a
hard limit of eight submissions per frame. The four-layer texture pool
and atomic publication are unchanged.

The paired 1.09 km walks kept traffic, scenery and dynamic resolution
enabled. All 374 timed host samples passed the in-page check. The median
contention ratio was 1.06–1.07. Each entry is one flight. Negative times
precede touchdown.

| Time from touchdown in seconds | Native control | Native change | 30 Hz control | 30 Hz change |
| --- | ---: | ---: | ---: | ---: |
| Fine paint available 11 m ahead | 0.84 | −7.59 | 10.52 | 2.93 |
| Last ground publication | 21.02 | 20.44 | 34.54 | 31.16 |
| Last unfinished building job classified visible | 20.78 | 22.42 | 36.54 | 33.72 |
| Last building work including assembly | 21.26 | 24.39 | 43.02 | 40.13 |
| Last greenery replacement | 26.10 | 26.59 | 44.06 | 40.13 |
| All monitored queues settled | 26.59 | 27.06 | 44.82 | 41.19 |

The changed flights started descending about 10 m lower and spent
about 1.9 s less time descending. Measured from the turn instead of
touchdown, the last visible building job finished at 27.01 vs 26.74 s
native and 42.71 vs 38.00 s capped. Both pairs retained identical
sets of 2,458 building IDs. At 30 Hz the broadleaf crown counts were
5,380 vs 4,748 at landing and 5,518 vs 5,507 at rest. The two native
flights both had 5,382 at landing and 5,518 at rest. The counters cover
whole resident groups and do not establish which trees were visible.

| Frame intervals and work | Native control | Native change | 30 Hz control | 30 Hz change |
| --- | ---: | ---: | ---: | ---: |
| Flight mean, ms | 15.20 | 14.66 | 33.54 | 33.51 |
| First 12 s on ground mean, ms | 20.02 | 18.27 | 33.75 | 34.39 |
| Idle mean, ms | 17.33 | 17.39 | 33.33 | 33.31 |
| Worst interval, ms | 286.4 | 276.9 | 165.7 | 256.7 |
| Paint submissions including copies and clears | 2,741 | 4,416 | 2,326 | 3,664 |
| Forward samples inside fine page bounds | 19/191 | 99/182 | 20/178 | 90/171 |

The added work is real. More movement pages finish and the camera
spends more time over the fine page. The bounds counts ignore stale
rectangles. The worst capped pause coincided with decor work. No
tracked queue item exceeded 50 ms. All four flights ended without
observed HTTP errors, retries, failed publications or missed ground
support. The variation in source timing, camera height, frame pacing
and host load limits conclusions about total throughput.

Two separate 30 Hz screenshot flights landed 0.50 m apart. The first
captures were requested 136 ms and 187 ms after landing. Trees were
present in both. The control had brown ground and no branching paths.
With the change, grass and paths were visible immediately, with soft
path edges that sharpened later. Of the pixels green at rest in a band
between the trees, 0% were green on arrival in the control and 95.7%
with the change. In the foreground the figures were 0% and 84.5%.
The first fine page 11 m ahead arrived after 6.04 and 1.34 s in these
two flights.

At 918 and 990 ms the source plan showed grass at all six fixed probes
that hit terrain. Two others missed in both flights. All four coarse
texels around each hit were zero in the control, even at rest. With
the change every hit included grass, with two adjacent path texels
at one point. Checking the rendered image and the GPU data caught a
failure that checking the page bounds or source plan alone missed.

### Tree and hedge updates after landing

[Vegetation comparison and browser trace](../../performance/station3d/flight-vegetation-2026-12-13.summary.json)

A new terrain publication used to replace both vegetation groups even
if it left every instance in place. In the first uncapped control three
of seven tree replacements and two of six hedge replacements repeated
the previous ordered matrix fingerprints. The flight crosses the decor
source boundary. Changing the source or its centre still requires a
fresh selection.

Within the same source window, each accepted instance now remembers
its terrain tile identity and exact ground height. The identity follows
the same edge and rollback rules as a height query and holds no tile
geometry. Recheck all corridor exclusions and tree clearance. Probe
changed tiles, unknown receivers and previously rejected points. Reuse
both transforms of a matching instance, including when a neighbouring
removal shifts its slot. If every placement still matches, leave the
live meshes and obstacles alone. Only commit evidence while the request
and terrain generation are current. Partial changes still upload full
replacement buffers and replace the tree obstacle list. The extra cost
is a map entry per accepted instance and a new map during a scan.

The first capped pair avoided five replacements in thirteen completed
refreshes. It reused 51,299 of 62,355 placements and skipped 43,934 height
queries. The first uncapped pair avoided eight replacements in sixteen
refreshes. One late tree swap had identical float matrices even though
four placements failed exact reuse. Rounding rendered transforms would
lose information used for collision.

A separate 30 Hz flight had 4,748 trees by the first check at 1.28 s
and 5,507 at rest. Both checks had 218 within 100 m. All trunk bases
matched the terrain. All crown centres and hedge pairs agreed with
their placements. In a band spanning 18–45% of screen height, 99.9% of
the pixels green at rest were green in the arrival capture requested
at 234 ms. This checks canopy coverage in this view only. There was no
visible hole in the trees. The foreground path edges were visibly coarse
until the fine page arrived 2.80 s after landing. The broader counts
depend on the source window. Both uncapped controls and both vegetation
changes at that rate finished with matching fingerprints for all 5,518
trees and 4,472 hedge modules.

#### What delayed the animation callbacks

Two issues looked like one. After a frame wait, another builder could
run before the vegetation loop resumed. A deterministic test charged a
236 ms intervening job to a 0.25 ms tree step. Resetting the step clock
immediately before resuming corrects this attribution. It does nothing
to shorten the actual pause.

A separate Chrome timeline on the vegetation build between 11.05 and
21.34 s after landing found five animation callbacks over 50 ms, lasting
98–276 ms. Of 5,510 main-thread samples inside them, 4,270 were attributed
to extracting building footprints for courtyard passages. Of those,
2,384 landed at the wall plane accumulation call. The longest observed
main-thread collection was 3.5 ms. The profiler itself cost 784 ms to
start and that interval is excluded. The profile cannot assign the
earlier 236 ms pause to a particular function.

The passage code grouped triangles by formatting four decimal strings
per wall triangle. The same quantised plane now uses an exact integer
key, with a separate representation for distances outside the safe
integer range. The three signed normal components have 41 possible
values each. Keeping the original rounding and first-seen order preserves
the wall segments used for passages and vehicle queries.

Replaying all 1,457 distinct indexed parts from 106 tiles in the capped
route gave identical footprint results over 3,816,705 triangles. Median
time across four warm Node traversals fell from 1,271 to 426 ms. This
excludes decoding, pairing with roads, vehicle queries and rendering.

#### Full-world flight results

The same 1.09 km route used recorded tiles, traffic, dynamic resolution
and indexed meshes on an M1 Pro. Native runs used the display cadence.
The 30 Hz gate reduced update opportunities on the same machine. The
first four timed flights shared a browser. The remaining timed flights
each used a fresh browser. The last two include numeric plane grouping.
Times start at touchdown. Visible means unfinished building jobs tagged
visible, so a timer can continue after the screen looks complete.

| Run | First 12 s mean / p95 / p99, ms | Worst interval, ms | Visible building work, s | All building work, s | All monitored work, s |
| --- | ---: | ---: | ---: | ---: | ---: |
| 30 Hz control | 33.76 / 42.9 / 52.4 | 240.6 | 35.51 | 44.94 | 44.94 |
| 30 Hz vegetation | 33.89 / 44.9 / 59.8 | 161.3 | 39.16 | 45.60 | 45.60 |
| Native vegetation | 20.82 / 30.3 / 121.6 | 355.9 | 26.58 | 27.06 | 31.46 |
| Native control | 17.62 / 24.0 / 53.4 | 263.7 | 20.81 | 22.04 | 25.94 |
| Fresh native control | 19.40 / 28.0 / 92.9 | 291.4 | 22.58 | 24.32 | 27.98 |
| Fresh native vegetation | 18.26 / 25.3 / 69.5 | 298.2 | 23.97 | 24.47 | 28.62 |
| Fresh native combined | 17.90 / 25.2 / 47.3 | 122.0 | 19.91 | 21.63 | 25.05 |
| Fresh 30 Hz combined | 33.42 / 42.1 / 46.6 | 137.5 | 36.12 | 44.08 | 44.08 |

The vegetation-only changes saved repeated work but did not shorten
the wait for idle. In the first uncapped comparison landing p95 and
time to idle both regressed by more than 10%. The changed run already
reported 3.06 GB of JavaScript heap at takeoff and peaked at 4.97 GB.
The control started at 0.64 GB and peaked at 2.62 GB. Reversing the
order in fresh browsers produced peaks of 2.76 GB for control and
2.70 GB for vegetation. The combined native run peaked at 2.86 GB.
These are sampled browser estimates without forced collection.

The first capped vegetation flight reported a 293 ms building foundation
item in the first window and a maximum tree step of 94 ms including
startup. The first uncapped control reported a 267 ms building ground
check in its first window. Keep startup and flight measurements separate.

Compared with the fresh native control, the combined run recorded 11
stutters against 27. At 30 Hz the count fell from 27 to 12, but the
last visible building job finished 0.61 s later and all work settled
only 0.86 s sooner. The capped control and combined runs used different
browser sessions. Each combined result is a single flight. Source timing,
descent height, host load and dynamic resolution varied. The remaining
worst stutters included 62 and 71 ms in rendering, respectively.

The combined runs matched their controls' final trunk, crown, hedge
strip and body matrix fingerprints at both rates. All nine instrumented
flights finished with the same 2,458 building IDs, no observed HTTP
errors, ground support misses, failed publications or retries. The
separate screenshot and profile flight used vegetation reuse alone.
Keep live-provider, cold-cache, memory, cross-mode, selection and
appearance checks open.

### Landmark geometry and aggregate shader waits

The [assembly comparison](../../performance/station3d/flight-assembly-2026-12-13.summary.json)
uses the same 1.09 km park flight with fresh browsers and the full walk.
The uncapped browser initially delivered roughly 30 Hz. The
earlier 44 s landing used a faster display with callbacks gated to 30 Hz.
Use the controls from this comparison for elapsed time.

**Geometry.** Each non-indexed triangle now computes its flat normal
once, with the same intermediate Float32 rounding as Three. Texture
coordinates still use the original precision. The walk index classifies
128 faces at a time, spending one byte per face to allocate exact wall
and floor buffers. This removes two worst-case buffers and a final copy.
Faces within one grid row use their exact horizontal span. Longer faces
still get clipped to each row. Packing preserves source order.

The first control supplied 1,422 distinct indexed parts from 104 tiles.
Across 3,765,153 triangles, the hashes matched for position, normal,
colour, texture coordinates, bounds and ordered walk buffers. The median
of four warm Node traversals fell from 1,015 to 654.5 ms. This isolates
geometry preparation from source decoding, tile scheduling and rendering.

**Shader readiness.** A new batch material used to wait at least one
frame even when another material had already prepared the same shader.
For streamed building batches, Three now selects the exact programs for
the current scene first. The batch can continue immediately if every
program has passed binding discovery on this renderer. A cold selection
can traverse the scene twice and still waits for asynchronous compilation.
The existing frame, batch count and byte limits apply throughout.

The first 12 s after landing supply the frame percentiles. The worst
interval spans the whole flight and landing. Visible work counts jobs
tagged visible until the last such job clears. The buildings column includes all
source work, construction and tiles waiting for assembly. Idle includes
terrain, vegetation and all remaining monitored queues.

| Display and build | Landmark CPU, ms | Async shader starts | Visible work, s | Buildings, s | Idle, s | Landing p95 / p99, ms | Worst interval, ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Slow, 30 Hz cap, extra control | 2,526 | 745 | 64.56 | 77.99 | 77.99 | 44.1 / 51.4 | 166.6 |
| Slow, uncapped control | 2,837 | 754 | 66.83 | 79.13 | 79.13 | 42.7 / 52.1 | 185.5 |
| Slow, uncapped changed | 1,273 | 74 | 60.72 | 68.79 | 68.79 | 45.4 / 56.0 | 233.5 |
| Fast, 30 Hz cap, control | 1,522 | 760 | 37.39 | 46.16 | 46.16 | 42.0 / 43.8 | 150.9 |
| Fast, 30 Hz cap, changed | 906 | 81 | 40.39 | 45.30 | 47.93 | 42.0 / 73.1 | 136.2 |
| Fast, uncapped control | 1,728 | 785 | 23.53 | 24.51 | 27.91 | 30.0 / 54.6 | 290.5 |
| Fast, uncapped changed | 1,050 | 95 | 14.78 | 19.49 | 24.38 | 28.9 / 39.9 | 114.1 |

The faster uncapped flight turned higher and landed 3.75 s later with
1,606 resident IDs against 1,456. From takeoff, visible jobs cleared
in 72.35 s against 77.35 s, building work in 77.06 s against 78.33 s
and the entire scene in 81.94 s against 81.73 s. This puts the gain
in earlier building coverage. The complete trip to idle was about even.
The longer 84.5 ms render call on the changed build included 0.1 ms
in buffer calls.

At the 30 Hz cap on the faster display, the changed run first reached
1,500 resident IDs after 17.0 s against 20.6 s. The last visible job
finished 3.0 s later. These counts include offscreen work and IDs can
leave the window. The final greenery replacement followed building
completion by 1.6 s. This run's landing p99 also rose by 29.3 ms.
On the slower display, building completion advanced by 10.3 s, but the
finest ground page at the park sample went from 1.2 s before landing to
2.3 s after. Do not treat either pair as a general frame pacing win.

The slower uncapped control spent 44.2 s with unfinished source tiles
and no assembly work observed. That fell to 42.4 s. The gap between
source completion and idle fell from 3.3 to 0.8 s. The largest render
calls in these two runs carried no measured geometry bytes. In the
faster uncapped control, a 60.8 ms render interval included just 0.1 ms
in buffer calls. Those durations measure CPU submission only. They
cannot rule out earlier transfers, texture work or a GPU stall.

The seven walks ended with the same 2,458 building IDs and no observed
network errors, retries, ground failures or support misses. The park
sample stayed green after landing. Final crown counts matched within each
pair, with one fewer bench seat in the slower uncapped changed run.
The display cadence changed between the third and fourth flights. The
capped pair on the faster display ran changed first, then control. Each
condition has one matched pair. The extra control remains in the table
for context. These data leave pixel coverage, selection, live streaming
and other modes open for verification.

### Building tile slots after landing

The [slot measurements](../../performance/station3d/flight-slots-2026-12-13.summary.json)
follow the same 1.09 km route in the full walking profile. Detailed
buildings can hold four pending payloads during normal streaming. A
request releases its network slot once the payload is ready. The tile
keeps its payload slot until the subscribers finish. A building can
still be waiting for its batch to appear at that point.

**Where time went.** In the instrumented control, 38 tiles completed
after landing. The median time from admission to a usable manifest was
496 ms. For the 26 requests with a unique timing match, the browser
reported a median of 4.9 ms to receive the response. The median wait
from there to usable data was 422 ms, including body handling and
decoding. From the end of preparation to subscriber completion the
median was 2.37 s.
The corresponding feature steps took 52 ms at the median. Four slots
can stay occupied while the renderer, ground and other work share the
frame. A larger download budget alone would leave this wait in place.

Only 18 of those 38 tile boxes projected onto the screen in the sampled
view. The last of the 18 completed 29.30 s after landing. At 31 s,
14 tiles remained, all outside that estimate. Tile `11_-6` held a slot
for 16.72 s, including 16.05 s after preparation with just 12.4 ms of
feature work. Jobs ending after touchdown made 27 explicit waits for
foundation evidence and three for passage shaders. None reported a
duplicate or terrain wait. A projected box ignores occlusion, roof
height and geometry extending out of the tile. The engine's visible
work counter is a separate signal.

**Reducing repeated work.** The feature scanner skips coordinate runs
and tracks quotes, escapes and object boundaries within each bounded
slice. The first step spends its remaining budget on features. The
limits remain 131,072 code units and eight features per step. Each
feature still goes through `JSON.parse`. Both versions matched the
reference parser on all 6,056 features in 113 recorded responses.
In four alternating warm Node traversals per version, median total step
time fell from 1,107 to 458 ms. The repeat went from 1,249 to 518 ms
with one-minute system load readings of 6.39 and 6.82. The first set
lacks a host reading. Both sets saved about 59% of decode time. In the
repeat, step p95 fell from 1.62–2.45 to 0.90–0.98 ms but the worst
single step rose from 31 to 36 ms. Large features can still exceed
a frame. These timings exclude waiting for the scheduler.

The control also copied over a million wall signatures across 2,216
building transactions. A transaction now reads the tile's committed
registry and stages only its additions until publication. Stationary
views reuse priority scores until the view changes. Travel prediction
still forces a refresh. Diagnostics skip sorting samples below the
slowest five. In the repeat at system load 6.39, 200 synthetic wall
transactions fell from 4.76 to 0.34 ms, 300 frames with 500 pending
bounds and one turn from 18.13 to 1.55 ms, and 125,000 phase updates
from 22.64 to 3.68 ms.

The control spent 45 ms on registry setup and merging and 89 ms on
priority in the real flight. The decoder trace spent 12 ms and 111 ms,
respectively, with more calls to both.

**Matched tiles.** The instrumented decoder had 26 tiles completing
after touchdown. All 26 also finished after touchdown in the control.
Restricting the control to those keys moves its median manifest
time from 496 to 633 ms. The new median was 595 ms. Of those 26,
19 were ready sooner after admission, with a median difference of
260 ms earlier across all pairs. Across the same tiles,
preparation to subscriber completion took 1.44 s longer at the median,
and the entire slot took 633 ms longer. The last box in view completed
at 22.33 s, while the last job tagged visible cleared at 34.31 s.
Scheduling and publication still dominate the tail.

Façade source materials stand out in both traces. The control spent
1.17 s across 4,137 lookups including generation. The decoder package
spent 1.22 s across 4,121. Between the first and last cache samples,
the control created 3,174 entries and evicted 3,164. The decoder build
created 3,159 and evicted 3,147. The idle budget was 32 MiB.
The [source replay](#repeated-windows-and-doors-across-regions)
separates first visits from repeated generation after eviction.

**Packed walking consumer.** The intermediate package has the wall,
priority and diagnostic changes. The decoder package adds the parser
and the final package also limits borrowing during fast flight.
The table reports actual flight cadence, resident building IDs at
touchdown and elapsed seconds from landing. Building time includes
assembly, replacements and terrain checks. Trip measures takeoff to
full idle. Frame percentiles cover the first 12 s on the ground.
Worst covers the whole route. The receipt includes host load, sampled
contention and movement stops for each flight.

| Package and flight fps | Landing IDs | Sources, s | Visible jobs, s | Buildings, s | Idle, s | Trip, s | Landing p95 / p99, ms | Worst, ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Control, 30 cap | 725 | 39.42 | 34.04 | 40.98 | 40.98 | 94.57 | 39.9 / 43.6 | 142.1 |
| Intermediate, 30 cap | 998 | 39.58 | 38.05 | 41.67 | 46.10 | 103.59 | 42.2 / 56.9 | 126.1 |
| Decoder, 30 cap | 1,068 | 35.19 | 33.85 | 35.45 | 41.25 | 94.89 | 41.9 / 48.2 | 97.9 |
| Control, 67.5 | 1,462 | 17.90 | 23.09 | 23.59 | 28.72 | 82.43 | 29.0 / 52.7 | 140.8 |
| Intermediate, 68.4 | 1,538 | 16.15 | 22.18 | 22.69 | 27.34 | 80.82 | 26.4 / 53.7 | 157.5 |
| Decoder, 61.2 | 1,921 | 14.52 | 24.09 | 24.58 | 29.79 | 87.23 | 37.2 / 60.5 | 162.1 |
| Decoder repeat, 62.5 | 1,994 | 9.89 | 9.89 | 18.00 | 22.90 | 80.25 | 28.0 / 62.3 | 136.9 |
| Control repeat, 66.8 (interrupted) | 1,519 | 22.45 | 32.71 | 33.21 | 38.13 | 91.70 | 24.9 / 43.7 | 106.1 |
| Decoder check, 61.0 | 1,864 | 15.14 | 22.83 | 23.09 | 27.52 | 81.46 | 29.7 / 52.8 | 181.0 |
| Control check, 66.9 | 1,812 | 15.39 | 17.13 | 17.85 | 22.76 | 80.25 | 27.0 / 37.4 | 132.4 |
| Final, 66.2 | 1,586 | 16.89 | 20.39 | 21.11 | 25.28 | 78.84 | 26.5 / 40.6 | 110.7 |
| Paired control, 67.7 | 1,537 | 14.83 | 21.20 | 21.68 | 26.34 | 80.25 | 26.3 / 38.4 | 2,101.0 |
| Final, 30 cap | 1,253 | 31.09 | 30.56 | 32.65 | 37.26 | 90.89 | 39.9 / 70.2 | 126.5 |
| Paired control, 30 cap | 780 | 36.47 | 33.87 | 37.53 | 40.10 | 93.74 | 41.9 / 49.0 | 104.2 |

At the 30 Hz cap, the first control and decoder flights differed by
only 51 ms in the air. The decoder reached 2,400 resident IDs 4.26 s
earlier and finished building work 5.54 s earlier. Visible jobs cleared
only 0.19 s earlier. The last greenery replacement came 40.22 s after
landing and the trip to idle took 0.32 s longer. Final crown count fell
from 5,518 to 5,507, also seen in the instrumented controls. Resident
IDs include offscreen and staged buildings. The uncapped decoder check
had 2,591 at ten seconds against 2,458 at rest.

The first uncapped decoder flight turned higher and landed 3.73 s
later than the control. Mean frame time rose from 14.81 to 16.34 ms
in flight and from 19.02 to 22.17 ms in the first 12 s after landing.
At rest it rose from 17.40 to 17.93 ms. Dynamic resolution reached 1.4
against 1.5 throughout the control. The first two uncapped decoder
flights each spent over 2.2 s with almost no horizontal progress near
X 790 m during sustained forward input. The first control kept moving.
The repeated control at 66.8 fps had a wall-clock gap and one contended
sample during idle. Treat these comparisons as context only.

**Frame pacing.** In the back-to-back uncapped check, the decoder build
already held 1,427 IDs against 979 by X 700 m, before any movement
pauses. The horizontal flight averaged 16.36 ms against 14.47 ms per
frame, a 13% regression. Both runs had a median host ratio of 1.06.
The decoder made it cheaper to fill the queue, but whenever the ground
compiler was idle a building job could still consume 5 ms in one frame.

The final build limits such borrowing to 2 ms total during airborne
walk movement at transit or fast speeds when the previous observer
interval was below 28 ms. The existing shared slice already limits
buildings to 1.5 ms while critical surface work runs. A qualifying
slow flight keeps its larger allowance. Slowing down or landing
restores the ordinary policy. The ground paint queue already has a
1 ms limit. No limits changed for the initial loading hold, offline
compilation, road driving or rail rides.

**Final uncapped pair.** Forward flight averaged 14.82 ms against
14.50 ms per frame in the control, 2.2% longer. Before X 700 m the
means were 14.73 and 14.37 ms. Neither flight showed a horizontal
pause. Their endpoints were 1.8 m apart. Both had a median host ratio
of 1.06 with no flagged samples. Flight through the beginning of idle
averaged 16.29 against 16.05 ms, with 15 against 16 intervals of at
least 50 ms. The two flights reached 2,400 resident IDs after 10.27
and 9.63 s respectively. Sources finished 2.06 s later in the final
build, visible jobs 0.80 s earlier and all building work 0.57 s earlier.
Landing p99 rose by 2.2 ms. The control had a 255 ms interval 12.82 s
after landing and a 2.10 s stall during idle. Its idle mean is unreliable.
The final build's idle median was 17.5 ms against 18.9 ms. Takeoff to
idle excludes the post-settlement stall.

The fine ground page at the park sample appeared 0.26 s after landing
against 7.24 s before in the control. Both ended with 5,518 crowns
and 459 bench seats. The final build spent 29.5 ms/s delivering tiles
against 34.8 during forward travel and 265 ms/s on near work against
244. Median flight
draws were 407 against 424 at 1.47 million triangles in each. Mean
render time was 5.35 ms against 5.34. At touchdown 18 source tiles
remained against 16. The longest revised engine frame spent 98 ms
outside measured hooks and rendering. None of the monitored queues
reported a single item over 50 ms.

**Final 30 Hz pair.** Touchdown positions were 7 cm apart and flight
times differed by 19 ms. Both median host ratios were 1.06 with no
flagged samples. The final package reached 1,500 resident IDs after
5.64 s against 15.91 s and 2,400 after 30.56 s against 35.94 s.
Visible work finished 3.32 s earlier, buildings 4.88 s earlier and
the entire scene 2.84 s earlier. At touchdown 27 source tiles remained
against 33. The fine ground page appeared 2.07 s before landing against
3.24 s after. The final build ended with 5,518 crowns and 459 seats
against 5,507 and 458. The first 30 Hz pair had the opposite crown
difference. Check IDs and depth before drawing conclusions about trees.

Horizontal frame time was 33.41 ms against 33.40 ms. Median flight
draws rose to 289 from 246, triangles to 1.26 million from 1.18 million
and mean render time to 4.55 from 4.01 ms. Delivery fell to 20.2 ms/s
from 22.9. Mean idle frames were 33.34 and 33.33 ms. The revised
flight through settlement had 18 intervals of 50 ms or more against
13, with three over 70 ms around 9.5 s after landing. Landing p99
rose from 49.0 to 70.2 ms. The gains are in earlier readiness, with
frame pacing still open. Each cadence has just one final paired run.

One uncapped control lost 14.41 s of horizontal progress near X 802 m
and landed 12.6 m south of the usual endpoint with 2,453 building IDs.
It remains in the receipt outside the table. The other 17 completed
walks ended with the same 2,458 building IDs. The ground sample stayed
green after landing. No network errors, support misses, ground failures
or retries were recorded in the completed runs. Three walks used extra
instrumentation and are excluded from the timing table. One additional
flight stopped at the 234 s limit after an incorrect probe argument
caused retries. Its failure is preserved in the receipt. Pixel coverage,
selection, live delivery, static, road and rail acceptance remain open.

### Repeated windows and doors across regions

The [façade replay](../../performance/station3d/flight-facades-2026-12-13.summary.json)
follows the same 1.09 km park flight. A live slot on a regional texture
page already skips source creation. A different region can still need
the same window design to paint its own page. The source cache holds
the colour and night lighting textures for this second case.

**What repeated.** In a separate instrumented control, 4,249 source
lookups between takeoff and rest used 1,337 distinct keys. Of the 3,223
creations, 2,460 redrew a design already evicted during this session,
including designs first seen at startup. The median time between eviction
and redraw was 9.55 s. Repeated creation took 997 ms out of 1,309 ms
of total lookup time. A single design was drawn as many as 18 times.
Small designs up to 320 KiB accounted for 1,239 of those repeats.

**Same request order.** Replaying requests, ownership changes and
retirement opportunities through the cache reproduced every original
hit and miss. The table changes only which idle source goes first.
The last column sums the measured mean creation cost for each missed
key. This estimates work under a fixed schedule. It cannot predict how
the browser will redistribute time between frames.

| Protection under pressure | Entry limit | Creations | Cumulative estimated MB | Estimated creation ms |
| --- | ---: | ---: | ---: | ---: |
| None | — | 3,223 | 1,908 | 1,291 |
| 24 MiB | 24 MiB | 3,047 | 1,871 | 1,220 |
| 24 MiB | 256 KiB | 2,615 | 1,837 | 1,050 |
| **24 MiB** | **320 KiB** | **2,399** | **1,775** | **966** |
| 24 MiB | 384 KiB | 2,464 | 1,782 | 993 |
| 24 MiB | 512 KiB | 2,599 | 1,785 | 1,044 |
| 16 MiB | 320 KiB | 2,615 | 1,813 | 1,052 |

A second trace collected with the change in place reproduced all its
own hits and misses too. Replaying those 5,094 lookups under the old
policy produced 3,353 creations against 2,491 with the change. Both
request orders cut creations by about 26% and cumulative estimated
canvas and texture allocations by about 7%. Peak memory varied. The
second replay's peak source estimate grew from 109 to 111 MB.

The engine gives priority to a small design on its second lookup while
resident. Each group retires its least recently used entry first. Either
group can use spare space. When the combined idle estimate exceeds
32 MiB, repeated designs above their 24 MiB target yield first. Otherwise
the other group yields. Large walls can lose their place sooner. Live
meshes and queued paints keep their sources, and the frame deadline can
defer retirement. The limit covers idle sources after trimming. It excludes
active pages, close detail and transient peaks.

**Full-world walk.** Each row uses a fresh browser and a packed
consumer. The uncapped pair ran first, then the 30 Hz pair, then the
uncapped repeat. Rows are in run order. Creations and hits count source
lookups from takeoff, excluding reuse on a live texture page. IDs count
resident buildings at touchdown. Visible, buildings and idle give seconds
after landing until visible jobs clear, building work settles and all work
stays quiet. Motion and rest are mean frame intervals during forward
flight and the last 3.5 s. Landing p99 covers the first 12 s on the ground.
Long counts intervals of at least 50 ms from takeoff until quiet.

| Walk | Creates | Hits | IDs | Visible, s | Buildings, s | Idle, s | Motion, ms | Rest, ms | Landing p99, ms | Long |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Control | 3,324 | 795 | 1,563 | 26.39 | 27.12 | 31.49 | 14.41 | 17.41 | 47.0 | 18 |
| Changed | 2,579 | 2,114 | 1,773 | 26.23 | 27.03 | 33.82 | 14.75 | 33.34 | 51.8 | 20 |
| Changed, 30 cap | 2,211 | 1,854 | 884 | 41.27 | 44.39 | 48.56 | 33.72 | 33.66 | 64.5 | 38 |
| Control, 30 cap | 2,897 | 790 | 280 | 47.29 | 52.49 | 52.49 | 33.71 | 33.32 | 51.8 | 78 |
| Changed repeat | 2,251 | 2,100 | 537 | 42.58 | 50.08 | 50.08 | 33.58 | 33.38 | 57.2 | 55 |
| Control repeat | 3,000 | 1,230 | 431 | 45.49 | 52.79 | 52.79 | 33.72 | 33.24 | 55.0 | 52 |

In the first pair the changed build reached 2,400 resident IDs 1.18 s
earlier. Building settlement barely moved and full idle came 2.33 s
later. About 17 s after touchdown the changed walk fell to nearly
exactly 30 fps with the cap off. The final five windows still spent
11–14 ms rendering but 19–21 ms outside rendering and hooks. Keep the
idle rates separate. The cause of the cadence change is unknown.

The capped pair cleared visible jobs 6.02 s earlier, building work
8.10 s earlier and all work 3.93 s earlier. Takeoff followed 59 s of
startup and observation in the changed run and 93 s in the control,
with 79 and 98 source references left respectively. Native callbacks
were also different. The frame gate skipped 367 callbacks in the
changed run and only 13 in the control. Pixel ratio fell to 1.3 in
the control and stayed at 1.5 in the changed run. The changed walk
had fewer long intervals but a worse extreme. The 324 ms gap about
32 s after landing overlapped a 341 ms engine frame with 241 ms in
rendering. The longest control interval was 208 ms.

**Closest match.** Both uncapped repeats ran around 30 fps. Both
paused near X 790 m for about 2 s and landed 32 ms apart in elapsed
time. The changed walk used 25% fewer source creations and spent
959 ms in façade overlay mesh work against 1,157 ms. Existing texture
pages handled 1,487 lookups against 1,540. The engine painted 2,973
new rectangles against 2,974. At rest both walks held 50 pages. Peak
estimated source bytes fell from 130 to 120 MB while peak pinned page
bytes rose from 587 to 607 MB. The pages still dominate memory.

Visible work cleared 2.91 s sooner and full idle came 2.72 s sooner.
Takeoff to idle went from 110.53 to 107.85 s. The biggest interval rose
from 278 to 310 ms, with 308 ms of stall in the longest engine frame.
Pixel ratio ranged from 1.1 to 1.5 in the control and 1.2 to 1.5 in
the changed walk. Fewer creations held across all three pairs. A faster
settled scene depended on the run, and landing p99 rose in every pair.
The timing differences exceed the isolated saving in the painter.
Do not attribute the entire change to caching.

**Appearance and limits.** In separate browser checks all 150 pairs of
colour and night-light canvases matched byte for byte across packages.
They cover two architecture profiles, street entrances, plain walls,
shutters, masked openings and glass, at scales 1, 2.375 and 4. A discarded
experiment requesting frequent readback for both canvases changed 30
of 75 night masks in the default profile and made painting slower.
The cache change keeps both canvas settings and the close-detail path
intact. The traces also sampled 224 source pairs across the same 24
designs. Every repeat matched its original pixels across both builds.

All six timed walks reached the same 2,458 building IDs and retained
green ground at the sampled landing point. Final scene counts ranged
from 5,507 to 5,518 tree crowns. There were no reported support misses,
network failures, retries or queue items over 50 ms. Source pixels and
resident counts leave rendered appearance, selection, the cause of the
movement stop and live, static, road and rail checks open.

### Uploading changes to live façade pages

The [transfer traces](../../performance/station3d/flight-uploads-2026-12-13.summary.json)
start at takeoff on the same 1.09 km park flight. The first control sent
866 full 1024 × 1024 RGBA pages to WebGL. Of these, 785 refreshed textures
already seen in the trace. The median bounding rectangle of the changes
covered only 64,600 of the 1,048,576 pixels. Counting even the first
observation of each page as a full upload, replaying those same batches
with rectangles would cut level-zero submissions from 3,464 to 812 MiB.

The engine initializes the full page once. It then tracks the smallest
rectangle covering all new entries and their repeated edge pixels, even
when painting yields between entries. One copy from the original canvas
refreshes this region and regenerates the mip chain before publication.
The source view has no GPU allocation. The destination keeps its resolution,
filtering and UVs. Scattered changes can include unchanged pixels between
them. Each batch still pays for a full mip chain and each live page still
occupies the same space.

**Coordinate check.** Using the canvas row directly produced 861,856
different channel bytes at level zero with no WebGL error. Both the row
skip and destination need the rectangle's bottom edge measured from the
bottom of the flipped texture. The production uploader matched a fresh
upload at all 11 levels, including transparent pixels, edges and corners.

**WebGL calls.** In a separate changed walk at a target 30 Hz, 66
full and 771 partial updates submitted 716 MiB, down 78.6% from the
3,348 MiB required by the same batches at full size. The observed copy
bounds matched the canvas draws for every partial update. Each submission
generated one mip chain. These are bytes requested at the WebGL interface.
The browser can still snapshot a canvas or move more bytes internally.

The two instrumented walks bracketed the timing runs. They had different
paint counts, host load and pixel ratio. Median submission time was 0.2 ms
and p95 was 0.8 ms in each. The largest changed submission took 7.2 ms.
Only 2 of 15 long intervals in the control and 4 of 21 in the changed
walk included a façade upload. Neither longest gap included one. A
59.4 ms building ground check on tile `7_-4` in the changed trace
deserves a separate follow-up.

**Timing without WebGL tracing.** Each pair used fresh packed consumers.
The columns use the [same definitions as the source
comparison](#repeated-windows-and-doors-across-regions). ID counts at
touchdown depend on streaming order. The last column covers the entire
observation.

| Walk | IDs | Visible, s | Buildings, s | Idle, s | Motion, ms | Rest, ms | Landing p99, ms | Long | Worst, ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Control | 1,174 | 37.39 | 39.84 | 42.80 | 14.78 | 17.79 | 38.4 | 25 | 132.1 |
| Changed | 1,523 | 29.00 | 29.26 | 34.20 | 14.46 | 17.94 | 50.1 | 17 | 93.8 |
| Changed, 30 cap | 935 | 33.08 | 36.23 | 41.31 | 33.39 | 33.37 | 48.2 | 19 | 124.3 |
| Control, 30 cap | 1,156 | 33.65 | 37.07 | 40.77 | 33.43 | 33.34 | 52.0 | 18 | 128.9 |

The browser marked all four timing runs clean. System load rose from
5.39 to 87.93 during the first control and fell from 81.37 to 27.45
during the changed walk. The last building response arrived 19.35 s
earlier in the change. The 10.59 s improvement in building settlement
cannot be attributed to the texture change alone. At a target 30 Hz
building work ended 0.84 s earlier but all work ended 0.54 s later.
The landing p99 moved in opposite directions between pairs.

**Reverse order with GPU timing.** An uncapped diagnostic walk submitted
777 MiB across 1,036 updates, 81.2% below the 4,144 MiB for that schedule
at full size. After settling, all 12 sampled live pages last updated by
partial copy matched fresh full uploads byte for byte at every mip level.
All 12 control pages passed the same comparison. The samples covered the
punched façade material. The readbacks ran after the timing window.

Render GPU p99 was 15.3 ms in the changed walk and 16.0 ms in the
control, with peaks of 72.2 and 61.9 ms. These timer queries bracket
rendering and exclude separate upload work. The changed walk landed
3.96 s sooner. The control stopped for 2.24 s near X 790 m while
forward input was still held. From touchdown, building work finished
in 23.38 s with the change and 20.22 s in the control. From takeoff,
all work settled in 80.61 and 82.39 s respectively. The changed run's
157 ms gap overlapped a 153 ms browser task, 57 ms of main render
wall time and 0.3 ms of façade upload. The longest control gap
was 118 ms and included no façade upload. These scopes overlap.

**Geometry at first draw.** The changed GPU trace included a 28.3 ms
`bufferData` call for 5,259,420 bytes, 8.82 s after landing. The frame
interval was 44.3 ms. Calls for 5,656,032 bytes took 6.6 ms in the
change and 9.3 ms in the control. To identify likely owners, separate
diagnostic walks matched typed arrays of at least 3 MB to attributes
in the scene. The changed walk identified all 20 large uploads. Both
sizes above belonged to building aggregates, each with separate
position, normal and colour arrays. Their combined sizes per batch
were 15.78 and 16.97 MB. The largest single call in that walk took
only 2.5 ms. Sizes connect the runs but cannot prove which object
caused the earlier pause. The client timed out on the first attempt at
the corresponding control after 539 requests. The receipt retains that
failure separately. A fresh control identified all 20 uploads, matched
both sizes to those same building attributes and also peaked at 2.5 ms.
It paused near X 790 m for 2.18 s.

All ten completed walks settled with the same 2,458 building IDs,
5,507–5,518 tree crowns and green ground at the landing sample. No
network failures, retries, ground misses or pending work remained in
those runs. The byte reduction held at both cadences. Landing time and
long frames varied. Rendered coverage, passage repair, selection, night
appearance, live delivery and static, road and rail checks remain open.

### Large building uploads and walk support

The [geometry replay](../../performance/station3d/flight-geometry-2026-12-13.summary.json)
follows the same 1.09 km route. It separates three questions. How many
bytes reach WebGL together, when does the new mesh first draw, and when
does the whole street settle?

**First draw.** The first control and the staging experiment each sent
79,079,004 bytes in 18 large building arrays. The control submitted three
arrays together in each of six frames. The largest batch sent 16,968,096
bytes. Staging sent at most 5,656,032 bytes per frame for these arrays.
The six meshes first drew 61–71 ms after the end of their first staged
submission. All three arrays were reused on first draw for each mesh.
Two replaced meshes released all six of their observed buffers. The
largest individual call took 2.5 ms in this control and 1.2 ms with
staging. Neither reproduced the earlier 28.3 ms call.

Interactive batches prepare vertex arrays of at least 3,000,000 bytes
on separate turns. The previous mesh stays visible. Three r184 updates
the real detached geometry before testing material visibility, so a
hidden material can submit one array without a draw or an extra shader.
The complete attribute map is restored before returning to the caller.
The geometry owns disposal even if a new revision cancels the work.
The [GPU fixture](../../website/station-3d/__tests__/fixtures/gpu-prewarm.html)
checks buffer deletion on cancellation, separate submissions and pixel
parity against a fresh renderer. All 13 cases passed.

This adds a frame per staged array. Small attributes and indices still
upload on first draw. Including building arrays down to 1 MB, two
smaller batches together sent 10.14 MB in one frame in the staging
experiment. The two 5.26 MB position arrays came from different
generations of one bucket. Their hashes differed, as did their normals
and colours. Some smaller arrays did repeat exactly. Hashes were collected
during diagnostic flights only.

**The pause during flight.** At X 790 m, Z −441 m the walker requested
forward movement while facing landmark walls about 0.35 m away.
The resolver blocked 103 steps over 2.23 s in the staging experiment.
The player climbed to 64.89 m, within the 1.75 m step allowance of the
last blocking edge at 66.64 m. Horizontal rays against the settled
triangles confirmed geometry along the flight path. A separate control
passed through at 54.21 m after only 0.48 s as a tile replacement began.
The unit reproduction showed that the rebuild released walls and floors
immediately even though the old mesh stayed visible.

A replacement now releases construction ownership while leaving the
existing footprint in the spatial index. A new registration supersedes
it. At publication, cancellation or eviction the retiring tile removes
only records that still match the old generation by identity. This keeps
the index queryable and lets superseded landmark arrays be collected.
The original collision radius, height checks and passage rules remain
in force.

The repeat low flight with both changes stopped at the wall for 99
steps over 2.28 s and cleared at 64.91 m. No replacement was active at
the sampled crossing. The earlier, heavily loaded final run had only
202 buildings at touchdown and no blocking edge during the crossing.
The headless wall and floor tests exercise the precise replacement
overlap. Neither browser run alone demonstrates that case.

The final diagnostic flights tracked 24 and 15 large building arrays
respectively. Each went to an offscreen render on its own frame, then
reappeared on the same geometry without a second upload. All 13
tracked meshes reached a visible draw call 47–129 ms after their first
staged submission. No cancellation was observed for those meshes.

**Flight and landing.** The timing runs raised the target height by
36 m at the crossing and kept collision enabled. The first pair
of uncapped flights had very different host conditions. The staging
experiment took 126.12 s for buildings to settle. System load rose from
88 to 389. The engine flagged 11 busy samples and up to eight concurrent
retries. Two road deliveries exceeded 50 ms, the longest at 119 ms.
During 111.06 s, building tiles were unfinished with no active assembly.
Requests for building tiles, parts or façades occupied 122.23 s in total
after merging overlapping intervals. The control had one 69.5 ms landmark
attribute item and a 364 ms frame interval during a ground check. Keep
both observations separate from the repeats.

| Higher crossing | Moving mean ms | Idle mean ms | Landing p99 ms | ≥50 ms intervals | Buildings s | All quiet s |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Native control | 15.21 | 18.34 | 52.5 | 19 | 25.19 | 30.15 |
| Native staging, overloaded | 15.26 | 19.81 | 43.7 | 80 | 126.12 | 126.12 |
| Native final | 14.65 | 19.31 | 71.1 | 23 | 20.55 | 25.24 |
| Native repeat control | 14.56 | 17.63 | 42.6 | 11 | 23.47 | 28.08 |
| Native repeat final | 14.44 | 22.59 | 43.1 | 11 | 19.67 | 24.76 |
| Native longer idle control | 15.01 | 18.32 | 70.2 | 13 | 22.99 | 27.41 |
| Native longer idle final | 14.89 | 18.04 | 46.0 | 17 | 24.19 | 26.39 |
| 30 Hz control | 33.37 | 33.35 | 75.8 | 23 | 39.03 | 41.17 |
| 30 Hz staging | 33.71 | 33.39 | 46.8 | 20 | 41.24 | 48.57 |
| 30 Hz final | 33.38 | 33.34 | 90.7 | 20 | 36.48 | 39.67 |

Moving means cover forward input. Idle means cover the last 3.5 s.
The landing percentile covers the first 12 s on the ground. Long
intervals count animation callbacks from takeoff to the final quiet
streak. Settlement times start at touchdown. The 30 Hz final capture
started at pixel ratio 1.4 and reached 1.5. Both earlier 30 Hz captures
held 1.5. The receipt includes startup, request counts, frame costs,
layer timings, queue peaks, pressure and retries for each flight.

A smaller peak transfer did not consistently improve landing frames.
For example, the first uncapped final run already had 1,810 buildings
at touchdown. Its median frame in the first 12 s drew 3.26 million
triangles against 2.33 million in the repeat control with 1,608 buildings
at touchdown. Median calls were 823 and 832. The mean interval rose
from 18.29 to 21.07 ms. Different tile arrival times change how much is
visible at once. The figures do not isolate the cost of staging.

The 22.59 ms short idle sample prompted the final two flights with a
longer stationary view. Over 20 s at rest, mean intervals were 17.98 ms
in the control and 18.02 ms in the final build. Both medians were
17.8 ms. Neither had a 50 ms interval at rest. The two flights started
with similar host load, but the final one ended at 115 versus 31.
The engine marked all samples clean. During forward motion the mean
render time was 5.23 ms in both, hooks averaged 3.19 and 3.37 ms, and
tile delivery averaged 0.48 and 0.47 ms per frame. The worst interval
from takeoff through settling rose from 95 to 129 ms. The last manifest
arrived at 11.31 and 22.09 s respectively. Only the diagnostic flights
measure peak bytes. The timing flights show no consistent reduction in
settlement time.

All 15 flights finished with the same 2,458 building IDs, empty queues,
no failed builds and green ground samples after landing. Two heavily
loaded flights ended with 5,507 tree crowns, the others with 5,518.
These checks do not establish matched pixels, passage openings or
selection. Live sources, sparse tree cover, reversals, day and night,
static, road and rail sessions remain open checks.

**What kept buildings waiting.** The last tile manifest to finish on
the first uncapped final flight started 11.38 s after landing. It took
about 3 ms. In the 30 Hz final run it started at 31.85 s and took 14 ms.
Building manifests, geometry parts and façade lookups together had
requests in flight for only 2.60 s from touchdown to all quiet in that
run. The browser timings include queuing. Internal preparation, scheduling
and publication can all contribute to the remaining time.

The repeat low flight also sampled the building source. At the first
sample after landing, 13 tiles were queued and all four available slots
held parsed tiles. During an estimated 14.43 s with queued tiles, every
sample showed all four slots occupied. In 10.12 s of that interval all
four held parsed features. Of those 10.12 s, 8.40 s overlapped a visual
replacement somewhere in the world. The overlap does not establish
which subscriber held each slot.

[SharedTileSession](../../website/station-3d/core/shared-tile-session.js)
returns a network slot after decoding, but keeps the tile's place in
the source until subscriber delivery finishes. No explicit delivery
hold was active in these samples. Measure time waiting for dependencies
and time ready to run per tile before changing admission. A wider queue
could retain more geometry and leave the same work in front of the player.

### Releasing building delivery slots after a turn

The [admission replay](../../performance/station3d/flight-admission-2026-12-13.summary.json)
follows the 1.09 km park flight, clearing the roof and turning about
151° before landing. The two instrumented walks tracked each subscription,
original build, preparation job and retained replacement. The timing walks
ran the vendored code without those probes.

**Where the slots went.** In the baseline trace, all 16 building callbacks
that finished after touchdown ended within 10 ms of their corresponding
build jobs. Their median duration was 2.65 s. The longest callback from
either other subscriber was 90 ms. For 7.56 s, four slots held parsed
tiles while more tiles waited. Four of the 16 builds encountered explicit
waits. Foundation checks accounted for 315 waits after landing. In the
other 12 jobs the median elapsed time was 1.88 s and median time inside
their construction steps was 66 ms. Elapsed time includes other jobs,
rendering and the wait for the next frame.

In two successive groups, all four jobs finished within 164 ms and
71 ms of each other respectively. When the best remaining feature
determined each job's rank, adjacent blocks took turns almost to the end.
The next street had to wait for most of those features before it could
start downloading.

**Scheduling rule.** After reveal, while stationary without a travel
focus, check once per view update for queued work behind a full building
source. Skip explicit delivery holds. An original streamed job can keep
the higher of its tile score and its best remaining feature score when
both are in the same visibility tier. This experiment treated peripheral
work separately from visible work. See the [later scheduling change](#finishing-a-tile-at-the-edge-of-the-view)
for the limited exception. Feature selection, staged transactions,
foundation waits and replacement limits stay intact.

**Fixed input.** Replaying the feature bounds in the same landing view
isolates the ordering effect. Each row starts with four complete tiles.
The slot counts below give how many features had run at first finalization.
They do not estimate seconds saved. New arrivals, wait states, rendering
and ground changes are outside this comparison.

| Input features | Original first release | Tile rank first release | Priority reads with tile rank | Reads with rank reuse |
| ---: | ---: | ---: | ---: | ---: |
| 544 | 505 | 197 | 148,783 | 45,445 |
| 167 | 157 | 73 | 14,195 | 4,341 |
| 403 | 287 | 153 | 81,808 | 26,835 |
| 604 | 580 | 200 | 183,626 | 50,629 |

The first candidate re-ranked all jobs at every feature boundary. The
second reused the rank of untouched jobs until their next step or a
change in the view, source pressure or initial reveal set. All four
feature order hashes matched between candidates. The read counts cover
feature scores requested during job sorting only.

**Tradeoff at the edge.** On the first 30 Hz pair the first slot freed
after about 1.76 s with tile rank, down from 3.83 s. Two other slots
remained occupied until about 18 s, up from 4.60 s. All eight features
in one of those tiles and 75 of 137 in the other classified as peripheral
from the landing pose. Their boxes both classified as visible. The four
tiles alone finished their visible features after the same 320 steps in
both orderings. Additional arrivals and dependency waits can change when
the peripheral work gets a turn.

**Packed walks.** Each cell gives baseline → candidate in seconds after
touchdown. The view column ends when no outstanding source tile intersects
the visible or support tiers at the landing pose. It measures delivery.
Terrain replacements, the first visible pixels and the time when every
layer goes quiet are separate events. The engine sampled source status
roughly every quarter second.

| Pair | Last mesh request | View | All building sources | Buildings settled | All work |
| --- | ---: | ---: | ---: | ---: | ---: |
| Tile rank, native | 12.32 → 10.12 | 12.50 → 10.30 | 13.23 → 15.72 | 18.92 → 23.87 | 23.55 → 28.81 |
| Tile rank, 30 Hz | 28.65 → 28.84 | 20.15 → 18.18 | 31.01 → 39.58 | 32.80 → 40.84 | 37.24 → 47.57 |
| Tile rank, native reverse order | 10.51 → 9.03 | 10.63 → 9.22 | 15.15 → 14.45 | 19.13 → 23.12 | 24.02 → 28.01 |
| Rank reuse, 30 Hz | 33.57 → 31.63 | 19.54 → 18.98 | 34.52 → 34.60 | 35.55 → 36.67 | 40.55 → 40.06 |
| Rank reuse, native under load | 22.26 → 13.63 | 22.28 → 14.98 | 26.78 → 17.22 | 27.78 → 29.80 | 31.94 → 34.49 |
| Rank reuse, native with idle hold | 15.75 → 9.21 | 15.83 → 10.06 | 20.81 → 17.50 | 23.01 → 26.86 | 27.95 → 31.30 |

The first native run of rank reuse lost focus and remains outside the
pairs. In the native pair under load, the baseline reached the ground
with 1,319 buildings and a 2.66 s p95 for geometry part requests. The
candidate arrived with 1,667 and a 0.56 s p95. System load rose sharply.
The first 12 s on the ground averaged 18.16 → 21.93 ms per frame while
median triangle count rose from 2.28 M to 3.09 M. That is a 20.8% increase
in this window. Across the complete landing it was 20.56 → 21.81 ms.
One candidate host probe signalled contention. This pair cannot isolate
the effect of scheduling.

With rank reuse at 30 Hz, the landing p99 rose from 52.9 to 76.3 ms
and the count of intervals at least 50 ms rose from four to nine.
Horizontal movement averaged 33.41 → 33.42 ms. Two tiles at the edge
of the view took 9.45 s to clear versus 2.30 s. The candidate began
at DPR 1.4 and returned to 1.5 within seven seconds of takeoff. Both
landings ran at 1.5. The 30 Hz gate simulates fewer update opportunities
on the same machine.

**Final uncapped pair.** Both runs held DPR 1.5 and had focus at the
end of the walk. The median host ratio was 1.06 in both. All 105
baseline probes and 108 of 109 candidate probes passed. The busy probe
came 7.86 s after landing. System load rose, and 1,479 → 1,830 buildings
were already resident at landing. The differences include that head
start.

| Phase | Baseline | Rank reuse |
| --- | ---: | ---: |
| Horizontal mean / p99 | 15.38 / 30.7 ms | 14.98 / 30.1 ms |
| First 12 s on ground, mean / p99 | 20.07 / 74.4 ms | 21.51 / 44.3 ms |
| First 12 s, median triangles / draw calls | 2.33 M / 723 | 4.02 M / 1,056 |
| Landing to all quiet, mean / p99 | 20.97 / 45.9 ms | 21.40 / 42.8 ms |
| Last 20 s at rest, mean / p99 | 17.99 / 25.1 ms | 17.65 / 22.8 ms |
| Idle geometries / textures | 1,534 / 352 | 1,590 / 356 |
| Peak sampled JS heap | 2,505 MB | 2,760 MB |

Both 20 s idle windows had stable resource counts and zero occupied
source slots. The higher heap peak warrants a longer reversal test.
Across all 15 flights the source stayed within four slots and the engine
kept at most two active replacements. Every run finished with the same
2,458 building IDs, 5,507–5,518 tree crowns, sustained fine ground paint
and no network failures, retries, ground misses or pending work. The
first native control logged one 81 ms ground cut mask. No candidate
reported a queue item over 50 ms.

**Decision.** Keep the bounded ordering and rank reuse for earlier
delivery in the landing view. All six timing pairs improved that measure.
Whole-world settlement improved in only one pair. In the final candidate
the source emptied at 17.50 s, ground published again at 24.12 and
25.61 s, building checks continued to 26.86 s and greenery changed at
30.81 s. Trace those publications next. Pixel coverage, a second reversal,
selection, exact support, night appearance, live delivery and static,
road and rail acceptance remain open.

### Ground work after a flight

The [ground flight receipt](../../performance/station3d/flight-ground-2026-12-14.summary.json)
follows the same 1.09 km walk flight, turn and landing through the last
ground publication, building checks and vegetation swaps. Each pair uses
two packed consumers, one URL and recorded responses with live fills off.
Only the diagnostic pair instruments the source captures, change ledger
and building notifications.

**Why two extra passes ran**

At +16.48 s the control had seven curb tiles left. The first six had
higher view priority. The seventh, `4_-1`, was already decoded and
waiting for delivery. It got a pass of its own,
rebuilding two terrain tiles and issuing 15 building tile checks across
two notifications. The trees changed again at +29.89 s. A separate
station and water pass at +30.66 s then retained all terrain. The physical
passes had already prepared openings but left their requests pending.

**Scheduling change**

At rest, include the seventh tile only when it finishes the queue,
is already buffered behind the delivery barrier and lies inside the
retention window. Keep the same six tiles first. Larger
queues, movement and turns keep the usual batch. A road, rail or terrain
pass also takes pending station and water revisions through its admission
boundary. A later revision still needs a successor. A residency update
cannot consume either one. Station changes still require rail construction.
The extra tile can add road mask work to the last batch. Bootstrap, source
capacity, frame budgets and atomic publication stay unchanged.

In the diagnostic pair the changed build took all seven at +11.60 s.
Post-landing publications fell from five to three. Each recorded 59
terrain tile rebuilds after landing. Preparation CPU for those publications fell
from 4.47 to 3.71 s, including work begun in the air. Last tree and
greenery swaps moved from 29.89 and 36.27 s to 22.46 and 28.31 s.
Median host ratios were 1.06× and 1.03×. We replayed the three admissions
that absorbed openings, removing only the station and water changes.
The affected bounds and rail reuse decisions stayed the same. Each
admission already included rail work.

**Timing without the diagnostic probes**

Pairs show control → change. Times are seconds from touchdown. The view
column tracks the last unfinished building source in the landing view.
The buildings column includes assembly, replacement and terrain checks.
Quiet includes all layers.
A tree or greenery time records a scene group swap. None measures first
visible pixels. Native runs include a final 20 s at rest. The 30 Hz
runs limit frame callbacks on the same machine.

| Pair | Host ratio | Ground passes | View | Buildings | Trees | Greenery | Quiet |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 30 Hz | 1.06 → 1.03 | 4 → 4 | 22.22 → 45.89 | 40.52 → 57.05 | 33.73 → 47.43 | 42.59 → 58.79 | 43.38 → 60.09 |
| Native | 1.06 → 1.03 | 5 → 4 | 15.56 → 21.36 | 25.17 → 43.77 | 23.92 → 41.05 | 29.58 → 48.70 | 30.31 → 49.46 |
| 30 Hz reversed order | 1.06 → 1.06 | 5 → 3 | 27.57 → 20.53 | 40.65 → 37.52 | 34.76 → 34.16 | 43.81 → 44.11 | 44.85 → 45.40 |
| Native reversed order | 1.06 → 1.06 | 5 → 3 | 11.11 → 14.42 | 23.35 → 21.54 | 22.37 → 20.80 | 27.50 → 25.70 | 27.98 → 26.17 |

All runs passed the 90% clean host window check. One-minute system load
rose from 37 to 125 during the first changed 30 Hz flight. It was still
above 140 at each end of the first changed native flight. That run also
started at a lower pixel ratio and logged two building queue items over
50 ms, the longest 152 ms. Retain both comparisons as adverse outcomes.
They cannot isolate the effect of scheduling. On the first 30 Hz pair the
control had 1,334 buildings at touchdown and the change had 699. In the
repeat those counts were 513 and 907. The repeat started at different
pixel ratios too, converging before touchdown.

The native repeat held pixel ratio at 1.5, landed with 1,393 and 1,380
buildings and rebuilt 59 terrain tiles each after touchdown. Preparation
CPU for those updates went from 3.90 to 3.65 s. Mean horizontal frame
time went from 15.84 to 16.08 ms. Mean frame time over the full landing
went from 20.68 to 20.44 ms, with p99 rising from 45.0 to 48.7 ms.
One changed curb drape took 51.1 ms during flight. The last 20 s averaged
20.56 and 20.66 ms, both with a p99 of 30.2 ms. Geometry and texture
counts held steady in both idle periods. Peak sampled JS heap went from
2,697 to 2,646 MB. The largest observed peak was 2,913 MB in the first
changed native flight.

**Decision**

Keep the bounded change. Every control ended with an extra station and
water publication that removed or rebuilt zero terrain tiles. Its
preparation used 177–212 ms of CPU over 1.11–1.36 s. None of the five
changed flights needed that last pass. Other work overlapped it, and
total settlement improved in only one of four timing pairs. Greenery
still changed 5.64–12.13 s after the last terrain change. Decor was the
only busy layer or queue for 2.63–5.85 s excluding the publication
registry. Measure the work inside that refresh next.

All ten runs finished with the same 2,458 building IDs, 5,507–5,518
crowns, no retries, resource errors, ground misses or pending work.
All 684 post-landing park samples showed grass at eight points. Settled
screenshots retained the paths, trees and landmark. Source occupancy
stayed within four slots and active replacements within two. Two turns
are covered for held callbacks in Node. Browser reversals, exact support,
pixel coverage, selection, sparse trees, night, live sources and static,
road and rail acceptance remain open.

### Reusing greenery after terrain changes

The [greenery flight receipt](../../performance/station3d/flight-greenery-2026-12-14.summary.json)
follows the same recorded 1.09 km walk flight through the turn, landing
and final quiet stretch. The first trace showed 12 attempts to build
greenery after takeoff. Only the last one reached the scene. The five
abandoned attempts in the destination window each stopped after 88 paint
steps. A parking lot near the beginning of the polygon list could hold up
the rest of the window while roads were busy. Other decor builders also
wait for roads, so the shared wait count would overstate this delay.

**What survives a cancelled build**

The first pass through a window can prepare ordinary land use and edging
before waiting for parking layouts. Once that pass reaches parking, later
attempts wait before walking the same polygons again. A completed colour
record already contains the validated outer ring and holes. Reuse those
coordinates and the immutable record for the same source entry, projection
anchor, centre and paint receiver. Check the material key and revision on
each record lookup. Apply the current visibility filters and clipping on
each build. The cache charges up to 16 MiB for one window, uses weak source
keys and falls back to ordinary construction when full. This is a storage
estimate. No extra downloads are needed.

Parking layouts, projected stripes, draped geometry, tree placements and
support still use current evidence. The existing generation checks cover
terrain and rendered roads through publication. A stale build can leave
completed colour records in the cache. It cannot change the active group.

**Fixed input**

A Node replay restricted the destination data to paint-eligible entries.
It cancelled five times at the road wait and then let two passes finish.
The control built 46 records on each cancellation and 1,693 on each
complete pass. The change built 1,693 records on the first attempt,
skipped all four repeat scans and reused all 1,693 records on both
complete passes. The four complete arrays had the same SHA-256, including
order, holes and edging. The cache charged 9,238,932 bytes. This check
used fixture styles and stubbed out layouts, placement and publication.
It measures repeated work and output equality.

**What the traces show**

The first prototype still scanned the window after every road
cancellation. Its last paint and layout pass dropped from 217 to 98 ms of
charged work. Counting abandoned attempts too, the total went from 238
to 284 ms across 12 and 18 attempts. That led to the early road check
and reuse of validated rings. The final trace used 54 ms for this work in
the published attempt and about 146 ms across 17 attempts. The original
trace lost focus and the three runs landed with different amounts of work
left. Treat these charges as diagnostics.

The largest measured step group left in the final refresh was projecting
parking stripes. For 2,446 source triangles it visited 235,194 query
steps, including empty steps, and 59,060 candidate faces. It charged
190 ms and deferred to another frame 91 times. The first step and last
frame wait were 1.96 s apart. Shader warmup took another 0.31 s of wall
time and paint preparation 1.26 s. The three traces produced slightly
different stripe vertex counts at different origins. Compare identical
receiver inputs before changing that projection.

**Arrival timings**

Each cell gives original → change. Last terrain and all quiet measure
seconds from touchdown. Greenery measures the additional time between the
last terrain change and the last greenery group swap. Polls are roughly
235 ms apart, so a difference of 0.05 s is below the sampling interval.

| Order | At touchdown, buildings | Terrain tiles rebuilt later | Last terrain (s) | Greenery after terrain (s) | All quiet (s) | Horizontal mean (ms) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Native, original first | 1,743 → 1,378 | 40 → 59 | 20.06 → 22.87 | 5.91 → 5.86 | 26.45 → 29.23 | 14.51 → 15.25 |
| 30 Hz, change first (excluded) | 1,151 → 1,137 | 44 → 75 | 29.72 → 30.84 | 9.93 → 8.91 | 40.67 → 40.79 | 33.38 → 33.48 |
| 30 Hz, original first | 1,448 → 1,129 | 44 → 44 | 26.27 → 27.28 | 9.41 → 7.72 | 37.01 → 36.07 | 33.41 → 33.41 |
| Native, change first | 1,388 → 1,502 | 59 → 59 | 23.24 → 21.62 | 6.64 → 5.40 | 30.35 → 27.52 | 14.76 → 15.17 |

Keep the bounded reuse for the work it removes. The two repeats with
matching post-landing tile counts shortened the final greenery wait by
1.68 and 1.24 s. The first native pair had 365 fewer buildings at
touchdown and took 2.78 s longer overall with the change. The two native
pairs went in opposite directions on total time. The 30 Hz repeat left
building work running until 33.47 s versus 29.12 s even though the last
greenery update came earlier. There is no consistent improvement in
building delivery or total settlement here.

All timing runs met the host coverage threshold. Median host ratios were
1.03–1.06, with substantial variation in system load. Both visits in the
first 30 Hz pair ended without focus. The other three pairs retained
focus at the end. Pixel ratio held at 1.5 in the first native pair and
varied between 1.4 and 1.5 on one side of each repeat. The 30 Hz gate
limits callback frequency on the same laptop.

Mean horizontal frame time rose 5.1% and 2.8% in the native pairs. The
first pair went from zero to 13 horizontal intervals of at least 50 ms.
The worst changed frame took 228 ms and included 109 ms in `foot:ground`.
The [previous ground flight](#ground-work-after-a-flight) also has a
232 ms foot sample in its original native repeat. The new native repeat
included a 147.5 ms rail entry in the control. Its full landing p99 went
from 45.4 to 44.8 ms and the last 20 s averaged 17.97 and 18.02 ms.
The settled draw count was 1,163 → 1,166 and triangles 4.42M → 4.44M.
No changed timing run reported a queue item over 50 ms. The longest
greenery charge in the captured stutters was 3 ms.

All eleven walks finished with the same 2,458 building IDs and
5,507–5,518 crowns. All 670 post-landing park samples showed grass at
eight points. The settled native screenshots retained the paths, trees
and landmark. No failures, retries, missing ground or pending work
remained. Building sources stayed within four slots and replacements
within two. First visible pixels, actual per-building replacement identity,
a second turn, exact support, selection, night, sparse trees, live data
and static, road and rail browser comparisons remain open.

### Sharing parking stripe queries

The [parking flight receipt](../../performance/station3d/flight-parking-2026-12-14.summary.json)
uses the same recorded 1.09 km approach and westward turn. It follows
the [last greenery pass](#reusing-greenery-after-terrain-changes) down
to the faces under the painted lines.

**Why the second triangle can be cheaper**

A parking stripe is a rectangle made of two triangles. At an angle,
they rarely have the same bounding box. Only 8 of 1,223 pairs did in
the captured pass. Yet 1,108 pairs returned identical ordered faces
and empty traversal steps. Another 23 had the same faces with different
traversals. Skipping those lookups could change the work limits.

The first triangle now checks whether its partner would visit the same
terrain tiles and padded lattice cells. Roads must agree on cells, parts,
tree branches and face tests, including rejections. Both checks must
succeed in the current generation. Each stripe keeps at most 256 copied
planes in order. A miss, a denser query or flat synthetic ground takes
the ordinary path. No plane crosses a stripe or survives the projection.
There are no new downloads.

Each triangle still clips its own footprint, resolves the upper surface,
rounds positions and samples height independently. Empty steps still
count against query capacity. Time checks run at the same points in
the work that remains. The common projector now enters its pause
generator only when due, scans polygon bounds without coordinate arrays
and skips interpolation weights when there are no attributes. Lane
markings use these loop changes and retain independent queries.

**Identical input**

The capture includes 45,984 terrain faces, 13,076 road faces and
176,134 empty steps. Replaying all 235,194 steps with an exact stream
comparison gives an upper bound of 101,299 avoidable steps (43.1%).
The original and changed projectors returned identical ordered XYZ
values for 49,545 vertices. They also agreed on all 99,090 synthetic
texture coordinates, the 10,867 intersections and 28,290 comparisons.
The browser positions matched after accounting for JSON's loss of
signed zero. Independent flights can land at different storage origins,
so raw counts across flights are a weaker correctness check.

Only 234 stripes had their centre inside the horizontal landing angle.
They accounted for 37,051 steps. The other 989 stripes took 198,143.
This split ignores occlusion, height and clipping distance. All stripes
were still built.

A second replay used the actual index comparisons on a synthetic sloping
tile with a hole, dense pavement and an overhead road. Of 1,223 angled
stripes, 969 reused the first query. All 169,692 output vertices,
texture coordinates and logical counters matched the original projector.
No vertex snapped to the overhead road.

The fixed-input Node measurement used precomputed arrays of query
results. It excludes time walking the indexes, proving a match and
waiting for another frame. Six balanced runs per version gave these
medians. Phase medians need not sum to the total.

| Projector | Input and footprint clipping (ms) | Overlap removal, heights and output (ms) | Total (ms) |
| --- | ---: | ---: | ---: |
| Original | 39.38 | 32.21 | 72.35 |
| Loop changes, independent queries | 12.92 | 20.26 | 33.52 |
| Loop changes, matching pairs shared | 9.57 | 19.78 | 29.74 |

**Browser traces**

Both browser traces visited the same number of logical steps. The new
indexes confirmed all 1,108 matching pairs, leaving 133,895 actual steps.
Frame deferrals for projection fell from 107 to 75. The first step and
last frame wait were 2.27 and 1.89 seconds apart respectively. Charged
time fell from 218 to 160 ms, but the original trace also recorded
individual faces. The [earlier trace](#reusing-greenery-after-terrain-changes)
without that capture charged 190 ms with 91 deferrals. These are
diagnostics. Use the fixed-input measurements to isolate the loop cost.

**Arrival timings**

Each cell gives original → change for unmodified packed builds.
Last terrain and all quiet measure seconds from touchdown. Greenery is
the time from the final terrain update to the last greenery group swap.
Polls were about 235 ms apart.

| Order | At touchdown, buildings | Terrain tiles rebuilt later | Last terrain (s) | Greenery after terrain (s) | All quiet (s) | Horizontal mean (ms) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Native, original first (excluded) | 1,920 → 1,646 | 61 → 25 | 19.56 → 18.73 | 6.48 → 4.69 | 26.76 → 23.92 | 14.50 → 14.99 |
| 30 Hz, change first | 876 → 1,174 | 68 → 42 | 42.18 → 28.19 | 9.57 → 7.41 | 52.99 → 36.90 | 33.59 → 33.39 |
| 30 Hz, original first | 1,169 → 1,098 | 75 → 42 | 33.49 → 32.44 | 8.70 → 7.46 | 43.25 → 41.22 | 33.38 → 33.51 |
| Native, change first | 1,532 → 1,504 | 60 → 59 | 19.25 → 22.88 | 5.48 → 5.61 | 25.21 → 29.24 | 15.02 → 14.95 |

All runs met the host coverage threshold. The first native control lost
focus. System load varied substantially. Only the repeated 30 Hz control
dipped from pixel ratio 1.5 to 1.4. The cap spaces callbacks on the same
hardware. Both capped comparisons had fewer terrain rebuilds with the
change. The first had 298 more buildings resident at touchdown. Neither
isolates the effect of stripe projection.

The closest native pair took 4.02 seconds longer to quiet with the
change. Of that difference, 3.63 seconds elapsed before the last
terrain update. The subsequent greenery delay grew by 0.13 seconds,
below the sampling interval. Full landing p99 frame time rose from
45.9 to 49.4 ms. The final 20 seconds averaged 17.70 → 18.21 ms,
with median draw calls 1,167 → 1,163 and triangles 4.44M → 4.42M.
Keep the reduction in repeated work. Total time to settle remains
variable.

**One nearby building tile stayed busy**

In the second 30 Hz pair the last unfinished source in the landing
view cleared at 17.74 → 30.12 seconds. In the first pair the direction
reversed, 32.43 → 22.02 seconds. This count includes work after the
response reaches the engine. A completed source does not establish
when its buildings first drew.

Tile `7_-3` was 279 m away, with 139 source features. In the slow
changed run it moved from fetching to building 3.34 seconds before
landing and remained listed until 30.12 seconds after landing.
All four source slots were occupied at all 130 observations during
that stage. Both replacement slots were active at 100 observations.
The resident building count rose from 1,098 to 2,194 after touchdown
while this tile was still busy. The original run of this pair cleared
it at the first poll after landing. The same changed build at native
cadence cleared it before landing in both timing runs.

The late stripe pass needs published terrain and roads. That makes
it an unlikely explanation for an earlier slot staying busy. The counters
alone could not identify which subscriber was delaying the handoff.
The [next trace](#finishing-a-tile-at-the-edge-of-the-view) follows
that delivery through rendering.

**Checks and remaining gaps**

All ten flights settled on the same 2,458 building IDs and 5,507–5,518
crowns. All eight park probes reported green paint at all 602 polls.
Every flight stayed within four source slots and two replacement generations.
No changed timing run reported a queue item above 50 ms. The largest
greenery charge in the changed stutter samples was 3 ms, but the
walker's ground check still reached 94 ms. These measurements do not
establish the first visible frame of trees, paths or markings. A second
turn, exact per-building replacement identity, support and selection in
the browser, live data and static, road and rail comparisons remain open.

### Finishing a tile at the edge of the view

The [building delivery traces and packed walks](../../performance/station3d/flight-tile-tail-2026-12-14.summary.json)
follow tile `7_-3` through the same westward turn, 279 m from the
landing point. All five diagnostic flights completed 137 features in
6,418 steps and claimed the same 91 IDs in the same order. The other
two subscribers finished within 55 ms of dispatch. The last callback
followed construction by at most 10 ms. Five unfinished steps without
a staged feature belonged to final shading. No feature reported a
dependency wait.

**Why the slot stayed occupied**

Of 62 features in the visible tier, 46 belonged to other tiles.
The remaining 16 were inside the 8° margin. Even their bounding circles
fell 2.2° to 7.4° outside the unpadded horizontal view. The tile still
needed 75 peripheral features. As new streets arrived, their visible
work kept outranking these. In the slowest gap, 1,094 other features
finished and nine other tiles released their slots.

Times below are seconds from touchdown. Negative values precede landing.
The gap is the longest time between feature completions, including the
first wait. Draw records the first main-camera submission of an aggregate
with a range from this tile. A shared aggregate can draw before the tile
finishes. Handoff is when the engine publishes the whole detail generation.
Neither measure proves a particular wall was visible.

| Diagnostic flight | Dispatch | Last visible feature | Longest gap | Slot free | Draw | Handoff |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Previous, native | −4.61 | −2.96 | 0.12 | −2.20 | −2.14 | −0.95 |
| Previous, 30 Hz | −3.26 | −2.16 | 4.70 | 13.04 | 14.84 | 16.83 |
| Previous, 30 Hz repeat | 10.44 | 10.87 | 12.04 | 38.87 | 38.89 | 40.74 |
| Claim rank, 30 Hz | 2.61 | 5.47 | 3.53 | 10.62 | 10.63 | 12.81 |
| Tile rank, 30 Hz | 2.32 | 2.55 | 0.20 | 5.05 | 4.81 | 8.31 |

**One chance to advance**

Only an original delivery under [stationary source pressure](#releasing-building-delivery-slots-after-a-turn)
can earn a turn. Require both a visible tile and a completed feature that
the tile acquired in the visible tier. Recheck that feature against the
current view. When the best remaining feature is peripheral and ready,
allow the delivery to compete at tile rank after twelve other feature
completions. Each attempt spends the turn, including a deferral. Changes
in view, pressure or initial status restart the count. No turns accumulate.
Closer higher-ranked work can still win. The frame deadline, staged work,
hidden features, initial reveal, movement and replacements keep their
existing rules. The unit is a feature, so a complex one costs more.

The first trial capped the turn at the last visible feature's rank.
It waited behind 287 completions before one such turn ran. With tile
rank, all 15 turns for this tile ran at twelve intervening completions.
For a fixed comparison, replay the slow baseline's competing feature
scores in completion order under continuous pressure. The longest gap
was 1,543 other completions with the previous rule, 1,421 at claim rank
and 458 at tile rank. The last peripheral feature finished after 1,543,
1,543 and 1,346 respectively. The replay holds competing work fixed.
It cannot predict elapsed time, later arrivals or terrain replacements.

**Packed flights with the probes removed**

Each pair shows previous → new seconds after landing. Nearby counts
unfinished sources within 300 m in the visible and support tiers.
View includes those tiers at any distance. Buildings includes later
terrain checks, replacements and assembly. Quiet covers all layers.
The second 30 Hz pair reversed the order.

| Cadence | Nearby | View | Buildings | Quiet |
| --- | ---: | ---: | ---: | ---: |
| 30 Hz | 9.70 → 20.61 | 40.93 → 38.53 | 52.83 → 45.27 | 52.83 → 45.27 |
| 30 Hz repeat | 5.64 → 3.49 | 36.65 → 25.38 | 54.76 → 40.52 | 55.29 → 42.33 |
| Native | 1.20 → 0.98 | 16.74 → 19.12 | 40.64 → 39.84 | 44.83 → 44.71 |

The fixed replay supports keeping the bounded turn. Nearby delivery
remains variable. In the first pair `7_-3` entered construction at
6.63 → 5.93 s and cleared at 8.93 → 20.61 s. In the repeat it entered
before landing in both builds. A higher-ranked street can still keep
the slot busy. Terrain finished 5.54 and 12.60 s sooner in the new
30 Hz runs. The difference in whole-world settling cannot be attributed
to this scheduling change alone. The landed building counts, delivery
order, host load and terrain generations varied. At native cadence
the longer wait for the full view warrants a second turn toward the
newly admitted street.

Mean frame intervals during horizontal travel changed by at most 2.6%
in either direction. Native mean frame time over the last 20 quiet
seconds was 18.90 → 18.70 ms. No timing flight reported a single queue
item above 50 ms. The instrumented tile-rank flight recorded one 53 ms
tile filter. The foot controller's ground check reached 53 ms in a
changed timing flight. Frame stalls remain.

All eleven completed routes ended on the same 2,458 building IDs,
with all eight park samples green at each of 787 polls. Delivery and
replacement peaks stayed within four and two. Two diagnostic flights
lacked focus at the end. A separate first-trial flight moved away 42 s
after landing, exhausted recorded coverage and reached the observation
limit with work pending. The receipt retains that failed run separately.
No change to the frame budget, streaming radius or geometry was needed.
Check pixel coverage, exact support and selection across modes before
drawing conclusions about other routes or live providers.

### Startup and nearby building publication

The [publication receipt](../../performance/station3d/building-publication-2026-12-12.summary.json)
separates two changes. The first pair below isolates subscriber order in
the packed walk. Both builds already use shorter loading slices and bounded
mesh publication.

**A late streetlamp subscription could hold the loading screen until timeout.**
When cached road data arrived before the last deferred layer started, the
ground generation sealed its inputs. Replaying the four observer tiles to
street lamps put their road graph entries back into the building state.
Those callbacks needed the next ground admission, which normally starts
after reveal. Reveal waited for those same tiles. Street lamps now subscribe
in the immediate layer pass. The corridor stays behind the existing barrier
and ground support still has to publish.

| Packed walk, one run per cell | Deferred lamps | Immediate subscription |
| --- | ---: | ---: |
| Click to first observed post-render ready state, limited to about 30 Hz | 36.73 s, timeout | 17.68 s, ready |
| Observer lamp callbacks held behind the barrier | 4 | 0 |
| Time from building support to curtain opening | 17.73 s | 0.001 s |
| Click to post-render ready state, native high refresh | 7.89 s | 7.64 s |

Both limited-cadence runs used the same frame callback pacing. Host load
varied. The packed host can fetch missing data from the provider. The
timings illustrate this ordering failure, with no general speed guarantee.
At 4.09 m the close layer still owned the test facade. The frame, mullion
and storefront transitions remained 1, 2 and 2 pixels wide.

**Small building meshes now share a frame.** The detailed layer can publish
two meshes within 128 KiB while moving or three within 256 KiB when stopped.
The existing 2 and 3 ms CPU deadlines still apply. The first mesh can exceed
the byte allowance alone. The count covers positions, other attributes and
indices. It estimates geometry submitted for publication, excluding texture
uploads and any later driver work. During opaque loading the near queue
gets up to 32 ms, down from 48 ms. The shared scheduler targets 40 ms
including measured scene work with a 20 ms minimum progress allowance.

Two pairs of fresh headed Chrome processes ran the indexed route above in
opposite order. All four reached 87 detailed tiles, 3,148 buildings, 832
stated materials and 90 drained frames. The clock starts at decoded mesh
delivery to the layer and stops when the main render containing the new
ownership returns. A tile may be outside the camera view.

| Isolated high-refresh route | Previous | Updated |
| --- | ---: | ---: |
| Four observer tiles ready | 1.84–1.92 s | 1.07–1.17 s |
| Long tasks starting before that gate | 15–17 | 0–1 |
| Median decoded delivery to render submission | 1.26–1.36 s | 0.61–0.63 s |
| p95 decoded delivery to render submission | 2.88–2.90 s | 2.11–2.19 s |
| Median aggregate wait to ownership | 0.89–1.02 s | 0.21–0.27 s |
| Moving frame interval p95 | 11.2–12.0 ms | 11.7–11.9 ms |
| Stationary drain frame interval p99 | 11.9–16.2 ms | 15.3–17.3 ms |
| Last tile after gate | 20.49–20.86 s | 19.69–19.85 s |

No matched run recorded a post-gate long task. The stationary tail grew.
Host probe p95 ranged from 1.1 to 1.4 times the best sample. Slower
30 Hz runs failed warmup and showed fewer early tiles in the changed
build. The receipt retains them, a refresh-rate transition and a discarded
shader polling experiment with two roughly 90 ms frame gaps. The cause of
those gaps remains open. Keep the cross-mode and pixel checks below open.

### Implementation

The shared parser can advance four steps per turn, checking time after each
one. On the synthetic nine-tile input it completed the same 702 parser visits
in **186 frames instead of 708** at each simulated speed and refresh rate.
The clock assigns zero cost to a step. This measures scheduling overhead.

Independent street-facing reads start with the admitted mesh. A request
generation shares one read, with cancellation on eviction or layer shutdown.
The proposal decision and facade evidence still gate construction. Streamed
topology preparation now uses the near queue and yields every eight features
or 128 mesh faces, with separate whole-index steps. Static construction runs
the same preparation synchronously. Bounds skip nested-array conversion.

The detail assembly queue checks up to twelve entries against the current
view, skips paint waits and gives every fourth choice to the oldest ready
entry. The [byte and count limits](#startup-and-nearby-building-publication)
apply after selection. Enqueuing a tile's
aggregates and registering its completion now share one visit. A deterministic
reproduction showed an intervening frame could otherwise lose the first
completion and leave the tile waiting for the whole queue to drain.

First distant uploads can progress during motion. Replacements with a live
predecessor can wait. Interactive detached prewarm allows at most one
background batch per renderer per frame and checks prior upload time and
bytes. The batch builder stops at 32 instances or 128 KiB of geometry,
allowing a larger indivisible building alone. These limits exclude driver
overhead and textures. Terrain retries include interrupted jobs even when a
change affects only another region. Shader waits release their queue share.

### Baseline at `5aa5c2e`

The following diagnostic sections through the historical techniques describe
the original code. The policy and pixel experiments used hardware-accelerated
headless Chrome. The four combined baseline runs used headed Chrome.

**Start with decode and the nearest visible street.** The shared decoder can
spend hundreds of frames yielding between tiny batches. Finished detail waits
again to enter the scene. The horizon has a separate defect. Newly compiled
distant buildings can wait indefinitely for motion to stop. Both limits are
reproducible with the data already on the machine.

The distinction matters. Two experimental changes together let seven far tiles
publish during the move, up from zero. Hiding those distant buildings in a
separate replay made no difference to the sampled street views. Measure time
to the first credible street and to its final detail separately. Use the
screen area a player is missing to decide who gets the next millisecond.

| What the player sees | What the current engine does | Strength of evidence |
| --- | --- | --- |
| The horizon fills in after stopping | Two distant tiles can occupy both pending slots while the graphics step waits for stationary motion | Reproduced twice on the same recorded inputs and camera path |
| Nearby blocks arrive over many seconds, even locally | Near and far share one frame-limited parser. Street-facing requests start after mesh decode. Finished detail waits again for regional meshes | Queue simulation, recorded payloads and four browser replays |
| A small building pops in without an earlier silhouette | The resolved horizon feed caps a large cell at 600 rows. Many detailed IDs have no matching coarse row | Source intersection only. Actual missing pixels depend on occlusion and camera |
| Motion hitches during refinement | Synchronous tile preparation, repeated facade painting, prewarm and upload are candidates | Work counts and one long interval. A trace is still needed for attribution |

### How the building evidence was obtained

The [receipt](../../performance/station3d/building-stream-2026-12-12.summary.json)
separates three baseline experiments and follow-up diagnostics. The first
ran the current decoder over a sealed
archive, checking results against native JSON parsing. The second exercised
the current shared session with zero simulated cost per operation. The third
ran the near and far layers together in visible, headed Chrome with the current
worker, WebGL renderer and publication registry. It alternated two moving and
two stationary runs. The moving camera travelled 45 m at 5 m/s, then stopped.
Every measured run drained and held for 90 frames without a pending tile,
retry, build failure or page exception.

This isolates the building path. The probe used local recorded responses,
flat ground, no vehicles or competing terrain generations, a 960 × 540 drawing
buffer, high quality and pixel ratio 1. Both layers started together. It drew
during loading and switched to interactive budgets on the four detailed tile
events. A normal session staggers layer starts, can skip loading renders and
also requires settled ground. Ten optional photo requests per run returned
404 and used procedural facades. The two earlier near-only setup checks lacked
auxiliary inputs and are excluded. The archive has no passing full-route
preflight. Host probes varied by several times within a run. Use the event
order, work counts and controlled frame model for diagnosis. Wall times,
including one 155.7 ms post-gate interval, remain unaccepted observations.
Publication means a scene ownership change. It precedes proof of visible pixels.

### Why the skyline can wait for a stop

[Far buildings](../../website/station-3d/world/buildings-far.js) request a
3 × 3 ring of 800 m tiles. They register footprints, select heights, check
terrain evidence and send geometry to the worker. The main thread validates
the packet, fills detached batches and runs a final graphics preparation step
before swapping the whole tile. This step returns `FRAME_CHUNK_DEFER_ITEM`
whenever `frameChunkObserverIsMoving()` is true, even for the first generation
of a tile with no previous skyline. It protects against uploading large buffers
during play. The guard is explicit in the
[prewarm test](../../website/station-3d/__tests__/detached-gpu-prewarm.test.mjs).

Both moving replays delivered two worker packets, recorded 1,309 and 1,136
motion deferrals respectively, and published **zero** distant tiles during
motion. All 43 remaining near tiles published while moving in each run. Only
two of the eventual twelve distant requests had started by the last moving
frame. Both first publications followed the stop. This explains a specific
failure to make progress, including on a machine rendering many frames.

The [shared session](../../website/station-3d/core/shared-tile-session.js)
returns the global scheduler slot after body consumption **and decode**.
It keeps a separate per-source pending slot through subscriber completion.
The far subscriber returns its upload promise. Two waiting candidates therefore
block both pending slots even with no transfers in flight. They also retain
memory. This is a `delivery` queue. Granting the `far` class more time, adding
workers or supplying baked primitives cannot bypass the motion guard.
Terrain changes can also cancel pending jobs. Separately, a single missing
retained base height postpones the whole coarse tile. Track both causes on
long routes with real terrain.

### Why a smaller file can take longer

The [decoder](../../website/station-3d/core/cooperative-feature-collection-json.js)
scans up to 128 Ki characters or eight features per step. A complete feature
still goes through one atomic parse. In `decodeTextCooperatively` every job
has `maxItemsPerFrame: 1`. A repeat counts as an attempt, and hitting the cap
ends the [whole queue flush](../../website/station-3d/core/frame-chunk-queue.js).
A completing step can share a flush with the next job. A nonfinal step cannot.
All cooperative building sources share that queue. A tiny step can leave
most of its time allowance unused while a network slot is still assigned.

| Recorded input | Entity body | Parser visits | Consequence |
| --- | ---: | ---: | --- |
| Median of 353 detailed responses | 859,242 B | 11 | Heavy tail reaches 11,550,292 B and 91 visits at the respective maxima |
| Median of 67 resolved distant responses | 379,113 B | 78 | Every response has 600 features and takes 78 visits |
| Four initial detailed tiles | 3.19 MB | 42 | Only these four detailed tiles gate the initial building reveal |
| Entire stationary detail window, 45 tiles | 32.24 MB | 430 | Includes the 25-tile ring and the view corridor |
| Stationary horizon, nine tiles | 3.63 MB | 702 | 693 nonfinal steps each end a flush |

The stationary runs counted exactly 1,132 decoder attempts each. The two
moving runs counted 1,388 each. These match the independent payload census.
The horizon accounted for 62% of stationary steps on 10% of the combined
mesh and horizon bytes. Street-facing data follows a different path.
The synthetic nine-tile run took 708 frames to reach all subscribers even
with instant transport and free CPU work. At 30, 60 and 120 frames/s that
schedule alone takes 23.6, 11.8 and 5.9 seconds. This is a frame-count
illustration. Actual session times depend on competing work and the device.

An in-memory sweep varied only the decode job's visit cap. With caps of
1, 2, 4 and 8 the first deliveries took 157, 79, 41 and 21 frames and the last
took 708, 357, 186 and 96. Each variant still executed 702 parser steps across
the nine tiles. All nine cadence and motion combinations agreed for each cap.
In Chrome individual steps reached 4.5 ms in the original runs. A hard-coded
eight steps without a deadline would risk moving that work into a hitch.

<details>
<summary>Reproduce the headless scheduling experiment from the repository root</summary>

The source window stays fixed. The observer determines the budget. Change
`hz` and `speed` to repeat the receipt's matrix. Only this process uses the
synthetic clock and transport.

```sh
node --input-type=module <<'JS'
import assert from 'node:assert/strict'
import { createSharedTileSession } from './website/station-3d/core/shared-tile-session.js'
import { createFeatureCollectionJsonParseTask } from './website/station-3d/core/cooperative-feature-collection-json.js'
import { noteFrameChunkObserver, getFrameChunkSchedulerSnapshot } from './website/station-3d/core/frame-chunk-queue.js'
const hz = 60, speed = 5, delivered = [], pending = new Map()
const features = Array.from({ length: 600 }, (_, id) => ({
  type: 'Feature', properties: { object_id: String(id) }, geometry: null
}))
const body = JSON.stringify({ type: 'FeatureCollection', features })
let frame = 0, id = 0
globalThis.performance = { now: () => 1000 * frame / hz }
globalThis.requestAnimationFrame = fn => { pending.set(++id, fn); return id }
globalThis.cancelAnimationFrame = key => pending.delete(key)
globalThis.fetch = async () => ({ ok: true, text: async () => body })
const session = createSharedTileSession({ anchorLat: 0, anchorLon: 0, fetchController: new AbortController() })
const source = session.getSource({
  key: 'probe', tileM: 800, ring: 1, keepRing: 2, maxConcurrentRequests: 2,
  url: bb => '/tiles?bbox=' + bb.west + ',' + bb.north,
  createTextDecodeTask: createFeatureCollectionJsonParseTask
})
source.subscribe({ onFetch(rows) { assert.deepEqual(rows, features); delivered.push(frame) } })
source.ensureAround(0, 0)
while (frame < 5000) {
  await new Promise(resolve => setImmediate(resolve))
  if (session.getDebugState()[0].loaded === 9) break
  frame++
  noteFrameChunkObserver(frame * speed / hz, 0, { viewHeadingDeg: 0 })
  const callbacks = [...pending.values()]
  pending.clear()
  for (const fn of callbacks) fn(performance.now())
}
const queue = getFrameChunkSchedulerSnapshot().queues.find(q => q.label === 'tile-json-decode')
assert.equal(delivered.length, 9)
console.log(JSON.stringify({ delivered, visits: queue.processedItems }))
session.abort()
JS
```

</details>

### Can the two delays be separated?

Yes. A second Chrome session ran four variants once each in the order shown,
with the same 45 m move and the same inputs. These were temporary bundle
edits only. The first switch changed the decode job cap to four while
retaining its time budget. The second let a new far tile prewarm in motion,
kept the stop rule for replacements, and yielded to the next flush whenever
the [prewarm generator](../../website/station-3d/core/detached-gpu-prewarm.js)
returned `deferFrame`. The current caller turns every unfinished step into
an immediate repeat, with up to 24 item visits per job under the deadline.

| Policy | First packet → first far ownership (frame numbers) | Far requests started by stop | Far tiles published in motion | Last detail frame | Largest estimated far geometry upload per frame |
| --- | ---: | ---: | ---: | ---: | ---: |
| Current | 402 → 702 | 2 | 0 | 779 | 513,342 B |
| Four decoder visits | 76 → 650 | 2 | 0 | 509 | 460,634 B |
| Moving prewarm with yields | 364 → 435 | 4 | 2 | 840 | 104,214 B |
| Both | 93 → 168 | 9 | 7 | 647 | 104,214 B |

Motion stopped at frames 653, 641, 659 and 625. All four variants drained
47 detail tiles and 12 far tiles with identical request keys and body sizes
for those layers. Each processed 1,388 parser steps and 228 far upload batches
totalling 4,244,508 estimated bytes. The two switches together let the
horizon advance. They also made other work compete with the near layer again.
Detail finished later than with faster decoding alone. Reserve service for
near work and measure what is actually on screen before tuning that split.

Treat these as checks of mechanism. They have no repeats per switch, no
randomization and a different frame cadence from the first session. Frame
interval p95 after the gate ranged from 17.1 to 17.6 ms. One control interval
reached 154.4 ms. Final triangle counts varied from 325,837 to 327,001 despite
the same number of buildings. Appearance and performance acceptance remain
open. Buffer estimates exclude driver overhead and texture traffic.

### What actually changed on screen

Three additional pages used synchronous WebGL readback. They answer a
different question from the timing probes. In the first, both switches were
on. At each pose the probe drew the same scene with the far group on, off
and on again. All 14 repeated on/on pairs were identical. Removing the
entire group changed **zero pixels** in five moving samples at 5 m height
and in six settled samples at 1.7 m and 5 m. At 45 m height it changed
10,226–11,003 pixels of 518,400 in the three settled views. Buildings on
this narrow street screen much of the horizon. That result could reverse
on a bridge, an open approach or a fast turn.

On two more pages the probe recorded forward views at six distances and two
heights, then drew each pose again once the layers settled. The table counts
pixels where any RGB channel still differed by at least 8 of 255 compared
with **that run's own** settled view. The centre third in each dimension is
320 × 180 pixels. At street height almost all changes were concentrated here.

| Sample after initial detail | Distance | Street, 1.7 m, centre, current → both | Elevated, 45 m, full image, current → both |
| --- | ---: | ---: | ---: |
| At gate | 0 m | 3,086 → 3,071 | 109,406 → 109,254 |
| 1 s | 5 m | 1,686 → 1,413 | 100,357 → 61,405 |
| 2 s | 10 m | 1,482 → 3 | 57,955 → 37,438 |
| 4 s | 20 m | 619 → 0 | 36,981 → 19,013 |
| 6 s | 30 m | 0 → 0 | 31,887 → 1,765 |
| 8 s | 40 m | 0 → 0 | 21,926 → 400 |

This is encouraging for earlier visible detail. At the two-second sample
the current run had nine detailed tiles and the experiment had fourteen.
Repeated settled views had zero changes at threshold. These counts include
material, shading and silhouette changes. They cannot establish equal final
appearance, identify the responsible switch or distinguish missing geometry
from refinement. Each policy ran once. Readback interrupts the GPU. These
level views used a short straight path and the same synthetic terrain.
The [next comparison](next-steps.md#order-of-work) needs matched depth and
object identity on real turns and approaches.

### Nearby detail has its own critical path

[Detailed buildings](../../website/station-3d/world/buildings.js) request
100 m cells, normally with four concurrent and four pending. The startup
buffer of eight applies only with a delivery hold. The normal view corridor
extends 800 m, or 900 m with expanded streaming. A heading-only change waits
300 ms before replacing the corridor. Existing work can be reprioritized earlier.

1. **Request and decode.** On profiles using shared street-facing data, the
   request for it starts inside the mesh subscriber, after decode. It overlaps
   the proposal wait. The median mesh-request-to-facade-request gap was 44–55
   frames across the four runs. Facade request to queued work took a median
   of zero or one frame locally. A real network adds another round trip.
2. **Prepare and build.** The promise continuation performs twin detection,
   proposal carving, wall and facade indexes and feature bounds before entering
   the construction queue. The largest observed intake was 22.5 ms. The queue's
   longest-item counter misses this work. During normal startup, feature steps
   also wait for the first coherent ground publication. Later road waits are
   spatially scoped and bounded. Terrain-relative buildings still need evidence.
3. **Publish.** After construction, the tile finalizes contact shading and
   drainage and queues changed regional meshes. A single active assembly can
   wait on shader readiness. A pending atlas paint can end the drain early.
   The [policy](../../website/station-3d/core/building-aggregate-drain-policy.js)
   allows one commit per frame within 2 ms moving or 3 ms stationary. The
   median from aggregate enqueue to detail ownership was 21–27 frames, with
   a 43–57 frame 95th percentile. The far representation waits for this
   handoff. Some geometry can be visible earlier. Source `build-complete`
   and group child counts cannot measure coverage. Across the four baseline
   runs, median mesh request to ownership took 83–89 frames. There were
   416–461 regional commits for 257–269 distinct bucket keys per run.
   Some updates are necessary as neighbours arrive. Count the ones replaced
   before a draw to find avoidable work.

**What can be avoided.** In the stationary sample, 1,506 feature occurrences
contained 1,211 distinct serialized features. Exact repeats account for
9.77 MB of 32.23 MB of compact feature JSON. Object reservations already
avoid much duplicate construction, after transfer, parse and context preparation.
Geometry alone accounts for 29.97 MB. Compressing each recorded mesh body
locally with gzip yielded 2.52 MB total. A new format must beat compressed
transport and reduce parse, copying or allocation costs to justify migration.

There is a smaller local opportunity in
[featureLocalBounds](../../website/station-3d/core/view-priority.js).
It tries numeric conversion on coordinate arrays before descending the tree.
One bounds pass per raw feature in the stationary sample triggered 204,070
array-to-string conversions including nested calls. Checking that neither
candidate coordinate was an array first reduced that to zero with identical
bounds on all 1,506 records. Count this as avoidable work. Its wall cost and
effect on unusual provider inputs remain open.

**What a player might miss.** Only 396 of 1,176 distinct detailed survey IDs
in the stationary sample also occurred in the coarse responses. That includes
28 of 83 from the central four tiles. This is a source-ID comparison before
filtering. It says nothing about the exact share of missing screen area.
Speeding up the coarse layer alone will still leave many smaller buildings
without a matching preview.

**What stays resident.** The four runs retained 55–59 facade atlas pages.
The engine estimated 513–551 MiB pinned in their canvases and mipmapped
textures, versus 72–78 MiB for tracked resident building geometry. The
geometry admission limits cover overlapping candidates. They do not bound
these textures. Atlas idle bytes were zero, so a tighter idle cache would
free none of those pages. Only about 59% of texels held content. The runs
recorded 302–331 logical page updates. Actual driver traffic and physical
memory remain unmeasured. Facade overlay construction was the largest
instrumented survey phase in every run. Profile raster work, retained source
images and actual uploads before choosing a texture format.

### Whole-engine priorities

- **Frame budgeting.** The [interactive policy](../../website/station-3d/core/frame-work-policy.js)
  allows up to 6 ms for near work and 1 ms for delivery at slow speed.
  At transit and fast speeds that becomes 4 ms and 0.5 ms, or 8 ms and
  0.5 ms on a train. The separate far allowance does not govern the distant
  packet queue. The scheduler accounts for measured scene CPU work against
  a 25 ms ceiling, with a minimum progress allowance. It cannot guarantee a
  16.7 ms frame or an 8.3 ms frame. Track deadline misses by refresh rate
  and distinguish waiting for vsync from an occupied CPU before retuning.
- **Ground and simulation.** Terrain receiver invalidation narrowed in
  `00a4ec5`. Dedicated terrain compilers landed in `5789f91`. Rail formation
  refresh on real terrain changes is intentional (`d5ae74c`). Compare the
  slowest changed tile and time waiting for coherent publication against
  building readiness. Smaller critical regions must retain cuts, support and
  colliders together. The train-specific budget in `3477c8b` traded frame
  rate for throughput. Its effect does not establish a safe car budget.
- **Rendering.** The [main loop](../../website/station-3d/scene/animate.js)
  brackets the main scene draw with GPU timing in automatic quality mode.
  Detached offscreen uploads in other callbacks fall outside that query.
  Instrument them separately without overlapping GPU queries. Verify
  actual drawing-buffer size, upload bursts and shadow redraws
  after each publication. The older shadow depth restore experiment regressed.
  Look at eligible opaque proxy casters and the remaining per-tile meshes only
  if a current census justifies them. See the [earlier renderer study](../prior-art/slop-newyork.md).
- **Travel and handoff.** The [cab controller](../../website/station-3d/modes/cab.js)
  already computes velocity and routed rail focus for surface streaming.
  Building layers accept pinned preload points. Normal detail requests also
  use the observer and view corridor. Test carrying the existing predicted
  arrival through to building publication. Distinguish initial missing
  buildings from retained terrain and regional replacements, which the
  detail layer deliberately begins only while stationary.
- **Lifecycle and scope.** Revisit the same blocks, reverse direction and
  close during shader preparation. Check retained pages, owner ranges, pending
  jobs and cancellation. Roof queries already skip hidden subtrees and use
  owner ranges. Static radius loads fetch their dependencies concurrently
  and parse differently. Photo worlds, baked packs and live provider latency
  need their own attribution. No full-session result follows from this replay.

### Lessons from games and large worlds

| Technique | Application here | Limit |
| --- | --- | --- |
| [Quake cached lit surfaces at a chosen mip level](https://github.com/id-Software/Quake/blob/master/WinQuake/d_surf.c#L247-L275) and checked texture and light state before reuse. | Share repetitive facade work by stable appearance, openings and resolution. Bake common wall and window patterns once. Keep signs and irregular cutouts separate. | Track style, lighting and source revisions. Bound both live and evictable pages. Preserve unique features and alpha cutouts. |
| [Quake III marked potentially visible areas](https://github.com/id-Software/Quake-III-Arena/blob/master/code/renderer/tr_world.c#L530-L598) and reused that result until the cluster or area state changed. | Exploit street walls that already hide distant work. Use a coarse screen depth grid from **published opaque** buildings to demote hidden refinement. Reuse it for small pose changes. | A city can be viewed from above or edited. Invalidate on a turn, lift, edit or removal. Never withhold support or make visibility a permanent loading veto. |
| [OpenMW predicts upcoming cells](https://github.com/OpenMW/openmw/blob/master/apps/openmw/mwworld/scene.cpp#L1042-L1071) from player displacement and considers destinations. | Feed known rail curvature, the next junction and short velocity prediction into the existing corridor. Start the next block before it rounds the corner. | Retain flanks for a head turn and cap speculation by bytes. A passenger may be looking sideways. |
| [Cesium prioritizes coarse coverage](https://cesium.com/learn/cesiumjs/ref-doc/Cesium3DTileset.html#progressiveResolutionHeightFraction) and [central detail](https://cesium.com/learn/cesiumjs/ref-doc/Cesium3DTileset.html#foveatedScreenSpaceError). | Spend a first pass on the most visible missing volume, then refine by projected error. At 600 px focal length a 1 m error at 300 m is about 2 px. | A missing row has no coarse approximation. Keep a minimum service rate outside the centre and test turns. |
| [Geometry clipmaps](https://developer.nvidia.com/gpugems/gpugems2/part-i-geometric-complexity/chapter-2-terrain-rendering-using-gpu-based-geometry) refill newly exposed strips of nested grids. | Station3D already streams cells. Test retaining unchanged buffer ranges across regional rebuilds and updating only the incoming or edited ranges. | Irregular meshes need explicit ownership, fragmentation limits, retirement and a safe compaction path. Start with fixed-size proxy instances. |

These are design precedents. The cost and benefit of each transfer still need
to be measured on this engine.

### Ground cuts on one grid per receiver

The [ground grid comparison](../../performance/station3d/ground-one-grid-2026-12-18.summary.json)
ran the engine before the change (`c66a124`) and after it (`7ff06db`) in the same live
Sloboda page, alternating six runs each, with `tools/perf-probe.mjs --engine-dist`. The
host was loaded (7–22 on 8 CPUs), so the comparison is relative only.

| Median of 6 runs | Before | After |
|---|---|---|
| Ready | 27.1 s | 27.1 s |
| Standing frame interval p95 / p99 | 25.5 / 62.8 ms | 25.1 / 53.8 ms |
| Walking frame interval p95 / p99 | 33.3 / 54.7 ms | 33.3 / 53.7 ms |
| Walking frames over 50 ms | 11.5 | 10.0 |

No difference beyond run-to-run spread. The page is a Zagreb square with few ground
cuts; proposal 42's cab, where cuts are heavy, cannot be compared because the old
engine fails there.

## Historical verdict for October

The engine at that checkpoint was `v0.1.0-alpha.6` (`3ee0002`). The stationary delivery and
car/city-flight startup fixes landed in alpha.3, road read-evidence invalidation
in alpha.5, and paint reuse plus curb-query pruning in alpha.6. Local
`perf-next` and `paint-perf` commits are already contained in `main`.

**September's deterministic probes verify work reduction; complete-world
movement performance acceptance is still open.** The first task is a
reproducible walk/tram comparison of the
pre-paint/curb runtime (`fc1e89b`) and alpha.6. Complete source coverage,
normal readiness and finite post-stop recovery precede any timing claim.
Ordinary host activity is supported by a predeclared loaded comparison series;
an idle Mac is no longer a prerequisite. The strict quiet-host profile remains
available for isolated measurements.
Then re-profile ground construction and the remaining building draw tail.

The loading failures and frame-anatomy tables below describe their dated
alpha.2/early-alpha.3 captures. Preserve them as failure evidence; they are not
an assertion that the subsequently fixed starts remain broken in alpha.6.
The 26–27 September fixed-detail-terrain patch remains parked: reducing
recompilation counts did not establish a generation-CPU or frame-pacing win.

The new full-route recorder exposed a separate close/reopen defect: cached
shared greenery materials retained their disposed ground-paint receiver.
The local fix releases material bindings and shader hooks when the owning
state closes, while preserving exclusive ownership between live receivers.
Retiring a binding also evicts the renderer's cached material uniforms; changing
hooks and setting `needsUpdate` alone can reuse the previous receiver's table.
The original failure is retained; this cleanup is not a frame-time claim.

This is a measured diagnostic audit, **not a controlled release benchmark**.
The shared Mac had substantial paging and varying native load. All measured
values below describe these exact runs; none establishes a general FPS promise,
a before/after speedup, or mobile readiness. The small relative CPU probe often
reported 100% clean coverage while native paging was active. That is insufficient
evidence of an uncontended machine.

## Comparisons under ordinary host load, 9 October

The standalone packed-consumer check reached normal readiness and completed
two open/close cycles, then failed its network assertions after a trusted Open
click unlocked audio. The package requested 12 optional clips absent from its
audited inventory. The runtime now uses the build's exact packaged file set
for optional audio, preserving supported clips, custom media roots and
procedural walking sounds. Both comparison packages must include this same
fix before capture; the failed consumer receipt remains evidence and needs a
fresh run.

`tools/perf-acceptance-series.mjs` adds an explicit loaded comparison profile.
It freezes the sample count, balanced randomized AB/BA order, fresh preflight
identities and source/configuration hashes before launching a browser. The
default is 12 complete pairs; an identical-build A/A control is available to
inspect local noise first. One headed browser runs at a time. Capture failures
remain in place and make the series incomplete; no pressure-based filtering,
replacement of rejected receipts, early success stopping or post-hoc conversion
of old captures is supported.

The four primary endpoints are stationary and moving frame-time p50/p95.
Each uses an exact binomial sign interval for the median paired log ratio,
with a 95% simultaneous confidence target across all four endpoints
(Bonferroni). Whole run pairs are the sampling units. Acceptance requires every
upper bound to stay within the 10% regression budget; unresolved bounds yield
`inconclusive`. These intervals assume independent, representative pair
differences. They describe the observed loaded environment, not an inferred
idle frame rate. A small A/A pilot reports spread without pretending to prove
equivalence. Slow runs are retained, including pressure the candidate causes.

Native load, swap, Linux steal and throttling remain in every receipt. Missing
or reset counters, changing CPU capacity and gaps still invalidate evidence.
Process CPU accounting records actual cumulative scheduled CPU seconds via
CDP; unavailable/changing process sets produce an explicit unknown, not zero.
It is an enclosing browser-process window, not pure engine CPU or GPU time.
Routes must match in travelled distance and sampled position. Rail positions
are compared at equal travelled distance. Native out-and-back walks instead
bind a fixed corridor, origin and heading before capture; every sampled point
must remain within 5 m of that finite corridor, and distance and witnessed turn
counts may differ by at most 5%. This avoids treating accumulated frame-sized
turn overshoots as a different street. The original failed distance-alignment
diagnostic is retained beside the two full walk preflights. Source coverage,
readiness, drains, duration, visibility, render settings and lifecycle gates
still apply, as do separate appearance/support/selection checks.

This change implements the measurement workflow; it does not establish an
alpha.6 speedup. The remaining two curb queries and terrain sampling gap must
still be resolved before fresh full-world preflights. Historical receipts and
their original rejection decisions below remain unchanged. Commands and
receipt contracts are in [next-steps.md](next-steps.md#comparisons-under-ordinary-host-load).

## Acceptance tooling, 8 October

`tools/perf-acceptance.mjs` consolidates the former local paint comparison
server/observer into explicit record, seal, preflight, measure and ABBA-check
stages. The consumer root, complete packaged distributions, provider, native
route setup and output/archive locations are configuration inputs. Regional
route templates remain in the consumer; the engine tooling has no sibling-path
or regional-service dependency.

A sealed manifest means immutable bytes, not complete route coverage. The
preflight must replay the full stationary/moving/reopen workload without a live
provider fallback, missing response or failed drain. Spatial query parameters
are exact: this tool does not round bbox coordinates or substitute a nearby
terrain response. Declared volatile query keys and expected optional HTTP
statuses are part of the archive identity. New responses require a separate
recording stage and invalidate previous preflight identities.

Timing checks include actual renderer DPR and dimensions, source/host/engine
and observer hashes, page visibility, route distance, at least three minutes of
movement, lifecycle errors, and native load plus swap-in **and swap-out**.
Recordings and rejected runs are retained. A valid timing receipt alone does
not certify appearance, support or selection; those checks remain explicit.
Execution results are retained in the local capture directory; the compact
[acceptance receipt](../../performance/station3d/acceptance-2026-10-08.summary.json)
records their dispositions and the remaining acceptance gates.

The unmodified alpha.6 walk completed 60 seconds stationary and 180 seconds
of native movement, then failed its first reopen with
`A material already belongs to a paint receiver` in the greenery producer.
An actual shared-material/two-session Node test reproduced that error before
the fix. The binding state now owns and releases its material leases; a
material's disposal releases only its lease when the state is shared. Cleanup
restores only hooks still owned by that binding and leaves later owners alone.
This avoids retaining every retired streamed material until the world closes.
The renderer persists across sessions, so explicit binding retirement sends
the material's normal disposal event to release cached program/uniform data.
Handling an existing disposal event never recursively sends another one.
After each drain, the collector compares actual compiled uniforms with the
current receiver hook, outside the timed phases.

The pre-paint baseline contains the same binding defect. Both isolated builds
now carry the identical cleanup, with the patch and tarball hashes recorded.
A comparison must use those matched builds or retain the original baseline
as lifecycle-rejected.
The original tarballs and failed captures remain unchanged. The older
`isReady` exception has not been reproduced in these captures.

The final runtime fix completed a sealed walk replay: 60 seconds stationary,
180 seconds of native explorer movement and three fully drained reopens.
All 1,133 source requests replayed, with no missing response or engine error.
At initial drain, post-stop drain and each reopen, all 18 compiled paint
materials referenced the current receiver's uniforms, with zero mismatches.
Native paging still peaked at 118 MiB/s stationary and 227 MiB/s moving, so
these are correctness observations, not an accepted timing comparison.
Later collector changes invalidate that preflight for future measurement;
the full workload must be replayed with the final tool identity.

The fixed candidate tram then completed the full stationary/moving workload
and three drained reopens, with zero errors and no stale paint uniforms.
Its 1,735 requests added 97 responses to a new archive, sealed at 1,855 entries;
the previous archive remains sealed and unchanged. Post-stop work drained in
about 30 seconds on this contended host. This recording establishes lifecycle
correctness, not replay coverage or a speedup.

Frozen tram replay subsequently rejected 15 exact water requests. The water
layer fetches a 1,500 m bounding box around the current pose after moving
600 m from its previous fetch center (`world/water.js`). Those unsnapped
centers vary with native frame timing even when the initial anchor and route
are fixed. The responses contain actual geometry, so an overlapping archived
box cannot be substituted. More route recording alone does not make this
request family deterministic. This exposed a source-coverage requirement;
the exact-response archive's strict matching remains unchanged.

The follow-up adds explicit frozen vector datasets to the acceptance server.
A read-only provider database snapshot captured all 258 water rows in the
route envelope, plus original database bounds and the count/query evidence.
All 11 archived response feature sets match that source. A further 378 SQL
comparisons passed, including the 15 previously missing requests and 288
boundary cases; a simultaneous re-read confirmed unchanged source rows.
The local database copy was rejected because it lacked recorded features;
its failed comparison remains separate evidence.

The resolver selects whole, unchanged features using the provider's bounding
box predicate. Requested coordinates remain exact; the predicate reproduces
PostGIS's outward float32 envelopes instead of deriving bounds from rounded
GeoJSON. Results have deterministic id order. Incomplete snapshots, changed
files, unsupported queries, out-of-area requests and truncated results fail.
Both builds receive the same frozen source, and water runtime/shoreline code
is unchanged. The dataset, coverage and semantics are included in run identity.

The [water follow-up receipt](../../performance/station3d/acceptance-water-2026-10-08.summary.json)
records this proof and the subsequent rejected tram preflight. That run reached
normal readiness, drained and completed the stationary minute. Both water
requests were served from the frozen dataset; movement then stopped on two
missing curb responses and one missing terrain-grid request. Source, host and
engine hashes remained unchanged. The incomplete route did not reach its
reopen checks, and host paging still invalidated timing.

The provider's terrain SQL anchors each output raster at the exact requested
west/north coordinates and bilinearly transforms its source rasters onto that
grid. A nearby archived response or one enclosing resampled grid cannot
reproduce a shifted origin exactly. Complete replay requires either the
relevant immutable source rasters, overview and water-mask inputs with the
matching sampling pipeline, or a separately validated deterministic request
contract. No terrain substitution or runtime change was made in this pass.
That replay was a correctness check and did not establish a timing comparison.

The standalone packed walking fixture also exposed an existing extraction
gap: facade-spec JSON, the voice manifest and the crowd-face atlas are not
supplied by the package. Initial synthetic-provider attempts returned the
wrong terrain, binary-road and road-label formats and were rejected. With
those formats corrected, the empty fixture still released through `timeout`,
not normal readiness; its ground published six generations and retained four
tile deliveries. This is retained separately from the compatible recorded-data
consumer check. Optional asset failures remain recorded separately from engine
readiness, and a clean standalone asset check remains open.

The final minimal consumer used the actual installed tarball, the complete
vendored directory and only the public world/host/open/close APIs. With a
compatible HTTP provider and mesh-building profile, both opens reached normal
readiness and rendered roads, rails and facades, with zero JavaScript errors.
It requires no original regional application code. The three optional asset
404s keep its overall check failed; this short integration check does not
replace the fully drained lifecycle runs or establish appearance parity.

Current checks on Node 22.23.2 / npm 10.9.8 pass all 548 tests, the build with
zero review-required inputs, the release asset audit and actual tarball
install/vendor verification. These checks do not erase the browser failures
or close quiet-host ABBA, high-DPI, support, appearance and selection gates.

The [remote-host receipt](../../performance/station3d/prod-de-2026-10-08.summary.json)
records a subsequent attempt on `prod-de`: eight ARM cores, low host load and
no swap activity. Its existing Chromium 149 launched headed under Xvfb, but
the default backend reported SwiftShader and the explicit OpenGL backend
reported Mesa llvmpipe. The latter rendered verified pixels but still uses
the CPU. Browser feature flags saying WebGL or compositing is enabled do not
establish hardware acceleration. No full walk/tram timing run was started on
this renderer, and no GPU or frame-rate improvement is claimed.

The existing paint CPU fixture did run there on the pinned Node 22.23.2, using
the `fc1e89b` and `c54390a` source modules with identical Three.js 0.184.0.
All 484 semantic probes matched. The unchanged rebuild again copied 388 versus
zero footprint vertices; the separated-edit fixture repainted 4,992 versus
1,920 pixels and triangulated four versus one polygon. These reproduce the
fixture's work reduction on ARM. Its single-pass stopwatch values remain
informational: this was not an ABBA timing comparison, and the temporary CPU
cap throttled the process briefly. All three transient probe units stopped;
deployed applications were not changed.

Software rendering does not disqualify this host from performance comparisons.
A controlled ABBA run on its usable llvmpipe backend can measure CPU phases,
loading, memory and end-to-end frame times for that environment. Complete
terrain/curb source coverage, comparable route work and uncontended repeated
runs remain unfinished. Record renderer CPU work and host/cgroup contention
alongside engine timings: software rasterization can dominate frame time and
change the bottleneck. Scope any result to this ARM/software-rendered host;
GPU-equipped client performance requires a separate representative run. The
capability probe above established neither a full-world failure nor a timing
improvement, and the existing acceptance policy does not ban software renderers.

The [daytime-fixes receipt](../../performance/station3d/daytime-2026-10-08.summary.json)
records the follow-up changes, with all test execution on `prod-de`. The CLI's
separate software-renderer rejection is removed, explicit Chromium launch
settings are supported and included in the scenario hash, and Linux admission
now checks CPU steal and cgroup v2 ancestor throttling/quotas. A controlled
throttled sample reproduced the old false-clean verdict; the repaired collector
rejected it, while both collectors accepted the quiet control. Effective CPU
capacity must also remain equal across the ABBA phases and runs.

The missing crowd-face PNG is now generated from the existing first-party
rasterizer and included in the licensed asset manifest. The actual packed
tarball installed and vendored the identical atlas bytes. All 562 tests,
the build with zero review-required inputs, and the release asset audit passed
on the server. All five temporary test units stopped. No laptop test or browser
benchmark ran; full-world appearance/lifecycle verification and timing remain
open, as do the terrain/curb replay gaps and the empty-provider readiness issue.

The [source-preparation receipt](../../performance/station3d/results/fullworld-20261009/source-preparation.summary.json)
records the next coverage repair. A new 2,012-response archive includes both
missing curb keys and all 225 tiles in the expanded native tram lattice. The
previous sealed archive is unchanged. A single repeatable-read, read-only
database transaction exported 1,520 complete native raster tiles and 54
water-mask polygons, with hashes, source filenames and GIS versions. Both
comparison packages were rebuilt, installed from their tarballs and vendored
with identical material cleanup and crowd-atlas repairs; all 250 vendored
files were independently verified.

The recorder now supports pinned loopback snapshot services for exact queries
over frozen inputs. Endpoint ownership, manifest/response integrity and no
live fallback have deterministic tests. The prepared local terrain adapter
uses the unchanged provider grid/composition modules and session-temporary
PostGIS tables. The approved temporary adapter completed 14 provider-parity
cases: 13 match byte for byte; one differs at a single height among 2,190,192
cells (114.4 versus 114.5 metres), with identical grid and source-index bytes.
Exact live-provider parity remains failed, and the cause is not established.
The frozen output repeats byte for byte across all 14 queries after a separate
session-table load; three further reads also reproduce the differing response.
These receipts define a new fixed performance fixture shared by both variants,
not a claim of exact live-provider compatibility. Fresh browser preflights
must still establish route, support, appearance and lifecycle coverage. No
full-world timing result is accepted. The generic tooling passed
603 tests, the release asset audit and actual tarball install/vendor checks;
the [validation receipt](../../performance/station3d/results/fullworld-20261009/validation/receipt.json)
retains the source fingerprints, successful run and earlier wrapper failure.

## Ground-paint and curb-query release, 28 September

The `paint-perf` worktree implements CPU read slices, unchanged owner/plan reuse,
disjoint dirty blocks and a bounded shared triangulation cache. The source
revision and atomic publication contracts are unchanged. The release also
prunes distant owners from large curb-union height queries. It is included in
Station3D `v0.1.0-alpha.6`, but is not accepted as a measured frame-time
improvement.
See [next-steps.md](next-steps.md) for the implementation and remaining gate.

The compact [receipt](../../performance/station3d/paint-2026-09-28.summary.json)
records source/output hashes, deterministic geometry/work checks and every
browser capture's disposition. Raw artifacts remain in the Zagreb consumer's
`performance/station3d/results/paint-2026-09-28/`. Headed Chrome used the complete
baseline/candidate engine distributions, high quality, 1600 × 1000, DPR 1 and
Metal WebGL2. API GET responses were archived and reused by URL; this was not a
sealed source replay or an ABBA acceptance comparison.

The deterministic copied-fixture replay matches paint queries, holes, source
triangle areas and copied/repainted coverage at 484 probe points per update.
An identical recompile copies 388 source vertices on baseline and zero on the
candidate. Two separated edits repaint 4,992 versus 1,920 pixels and perform four
versus one triangulation; three later page origins perform three versus zero
fresh triangulations. These counts describe that fixture, not a world-wide
percentage or frame-time prediction. Final CI on the pinned Node 22.23.2 /
npm 10.9.8 toolchain passes all 471 engine tests, the build, release asset audit
and packed install/vendor verification. The initial CI invocation with the
shell's Node 25 was rejected by the toolchain guard and is retained.

The curb change addresses the query itself, without changing which tiles are
rebuilt. For owner sets of eight or more, the existing spatial index finds
members in the surrounding 3×3 cells. A nearest result strictly within 80 m is
provably closer than any omitted member; otherwise the query searches the
remaining owners without repeating completed searches. It preserves owner and
segment ties, unbounded distance semantics, captured-index isolation and read
dependencies for absent/distant owners. Small sets retain their direct path.

On 28,117 archived curb ring positions from 169 distinct features, with the
same recorded centrelines and a deterministic non-flat terrain sampler, full
query results match exactly: zero mismatches, errors or null results. Segment
projections fall 4,382,434→3,557,589 (18.8%); per-owner searches fall
833,145→556,890 (33.2%). Seventy referenced owner IDs are absent from the archived
centreline set on both sides and remain in the queries. This is a query work
comparison, not a replay of all production curb meshing, vertical alignments or
frame timing. The synthetic 128-owner regression goes 3,066→18 projections.
Source hashes, coverage limits and red/green checks are in the
[continuation receipt](../../performance/station3d/paint-curb-2026-09-28.summary.json).

A later frozen-source preflight failed before timing: millimetre-scale drift
in the tram's initial anchor changed the exact bbox URL strings despite an
identical pinned route. Host paging averaged about 66 MiB/s in that preflight.
A separate live-on-miss route capture is explicitly unmeasured. The final walk
visual check published all six ground generations and drained, with 2,782 paint
records and no JavaScript errors, but seven building-mesh source URLs were
missing and a delayed-data toast remained visible. It proves ground-path wiring
only, not complete appearance parity. Both attempts and screenshots are retained;
the observation browsers were closed. A future acceptance run must hold the
initial anchor fixed, include every source response and use a quiet host.

Tram generations with 2,401 and 2,752 paint records respectively repainted 9/6
coarse blocks on baseline versus 6/5 on candidate. Fresh triangulations were
5,478/4,333 versus 625/962, with 3,241/2,827 cache hits on the candidate. This
supports the work-elimination mechanism. Paint CPU totals were approximately
541/556 ms versus 178/179 ms, but they are **diagnostic values only**: the host
was paging, with sampled one-minute load 16–23 on baseline and 23–47 on candidate.
The 120 s baseline and prematurely saved 113 s candidate are both preserved.
The baseline tram screenshot lacks road/support coverage; candidate ground was
visible. That observation does not prove a support fix or appearance parity.

The stationary candidate kept the exact spawn position for 120 s and recorded
no engine errors, but load reached 113. A packet slice reached 292.5 ms under
that contention. The capture cannot establish a quiet steady state, a bounded
worst-case latency, or an absence of a performance regression. The browser was
closed and further timings stopped. Quiet-host moving/stationary comparisons,
support and interaction parity, the remaining road/rail/water/flight modes and
memory-limited hardware remain unverified. No frame-rate improvement is claimed.

The candidate is now committed as `85121b9` (implementation `a8be0eb` plus
main's separately committed performance notes `18dc78b`). A fresh replay against
the committed candidate and main's `fc1e89b` runtime reproduces the deterministic
paint counts and all 28,117 exact curb-query results. The initial engine origin
is now fixed by the measurement harness while subsequent tram motion remains
native. Its native/fixed pose correction and route identity are retained.

The subsequent sealed replay still fails acceptance: movement admits building and road
tiles outside those requested during warmup, and the host continues paging.
The final pair observes a settled stationary minute, two minutes of movement,
and post-stop work, but is diagnostic only. Another active 3D browser was closed
with user approval during the candidate stationary phase, so the host conditions
also differ between builds. A frozen warmup recording alone is
not a complete source envelope. No source response was added during the final
pair; missing requests and the resulting pending work remain visible in the
[committed measurement receipt](../../performance/station3d/committed-2026-09-28.summary.json).
It retains every failed preflight, source/build fingerprints, frame extremes,
publication phases, native swap counters and screenshots. Quiet-host ABBA and
cross-mode appearance/support/interaction acceptance remain open.

The moving p95 frame interval is 25.1 ms on baseline and 25.6 ms on the
candidate; both publish four generations during that window. There are zero
JavaScript observer errors, but 92/131 missing-source request attempts across
the runs (33/61 unique URLs), and both remain pending after stopping. Combined
swap-in/out traffic during movement averages approximately 29.1/25.7 MiB/s.
These figures do not establish an FPS gain, regression or recovery failure in
a complete world. Both screenshots show road/rail/curb coverage and a delayed-data
toast. The observation browsers were closed, including the other session with
explicit user approval; the ordinary candidate preview remains available.

## What was measured

- Headed Chrome 153, Apple M1 Pro/Metal WebGL2, 8 logical CPUs, 16 GB RAM.
- Fresh browser/profile per capture; one audit browser at a time. Viewport
  1600 × 1000, 1600 × 946 world canvas, DPR 1, high quality, antialiasing and
  shadows enabled, model terrain enabled, daylight fixed at 14:00.
- Current local application builds with the live, read-only Zagreb data provider
  at `https://zagreb.lol/prijevoz/api`. Local API captures with dropped responses
  were rejected. Fresh browser cache does **not** mean cold server/CDN cache.
- Normal product startup, then timed movement, then a stop/pause and observation
  of background work. Selected runs additionally waited for all declared
  producers, queues, building replacements and ground publications to drain.
- An external requestAnimationFrame observer recorded intervals and long tasks
  with `stats=0`. These are browser scheduling intervals, not direct GPU timing
  or proof of presentation of every frame. Diagnostic profiling is separate.
- Actual controller, position, travelled distance, terrain, quality, physics
  health, queue state, errors and screenshots were checked. Vehicle scenarios
  use authored spawn inputs to enter the requested controller, not fake movement
  or disabled collision. Car/boat throttle targets approximately 6 m/s.
- Walking uses the product's **25 m/s explorer speed**, reversing along a roughly
  55 m straight corridor. That is deliberately not a human-speed walking claim;
  story walking defaults to 1.8 m/s and needs its own future acceptance run.
- Heap samples are main-page V8 measurements, with backing storage reported
  separately; they are not whole-engine RAM or GPU memory. Native paging is
  system-wide and cannot be attributed solely to Station3D.

### Code identity and consumers

| Component | Tested source |
| --- | --- |
| Shared Station3D engine | `59f1dec43293e8c93545f5a548bdda3a804b4972`, alpha.2 |
| Zagreb host and Sloboda content | `13aa2d69c600b82ce2cc1bcf8c71e6f9867c45a1` |
| Universal Transit Planner | `0f84fbac20dca29b23f8c5f4466121e2a0bac721` |

Prijevoz walking/tram use the standard packaged engine. Sloboda car, boat and
aircraft use a content-overlay build of that engine; the overlay manifest is
authored content, not permission to implement separate terrain/collision rules.
Planner rail sessions use the standard package plus the planner's pose/data
adapter. OSM checker and Consensus Builder walking also consume the common
engine, but their complete host/proposal workflows were **not** separately
performance-certified by this mode matrix. Photo/reality-mesh mode, interiors,
night lighting, mobile hardware and long campaign play are outside this audit.

A lockfile was not sufficient proof: the planner's installed dependency still
contained the old initial-ground readiness gate despite its current pinned
commit. The first planner captures were rejected as current-engine evidence.
Only its **generated test distribution** was then atomically re-vendored from
the current engine. No dependency manifest or engine behavior was changed.

The current standard distribution and corrected planner distribution have
the same hash over sorted output paths and bytes:
`cdd475cbf8e14e390ea30eaa99699b713ec205b39b8325e65a983444ecf99a10`.
The Sloboda overlay hash is
`d6ba67999a21f7c73bb481b6a7b8be89267356ba71cebdaf5e8153e6bc77c756`.
The pre-correction planner hash was
`cc36a1fe70c048ee918b0964be80b85dc7b228935ccdab51b31374f7a01ee35d`.

## Fresh results

The table reports movement-window p95/p99/max intervals and counts of intervals
at least 100 ms. A 60 Hz frame budget is 16.7 ms; a 100 ms interval is a visible
hitch even when the average looks healthy. Different scenery and controller
speeds make these **scenario results, not a ranking of controller efficiency**.

| Scenario / receipt ID | Normal ready (s) | Movement (s / distance) | p95 / p99 / max (ms) | ≥100 ms | Interpretation |
| --- | ---: | --- | --- | ---: | --- |
| Dense explorer walk — `walk-high-3` | 19.75 | 60.13 / 1,491 m out/back | 23.7 / 33.0 / 323.9 | 3 | Current, no unexpected errors; still streaming. |
| Zagreb tram 6 — `tram-high-1` | 19.85 | 45.12 / 410 m | 30.3 / 54.1 / 906.5 | 8 | Current, normal station stops; successor ground still pending. |
| Planner train, project 153 — `train-current-high-1` | 48.49 | 60.17 / 1,168 m | 20.9 / 36.2 / 194.4 | 7 | Current engine; 15 missing consumer assets. |
| Planner project 13, offset 559.7 — `planner-current-high-1` | 63.30 | 45.57 / 488 m | 19.3 / 31.1 / 61.9 | 0 | Current engine; same consumer asset gaps, not fully drained. |
| Zagreb car — `car-high-1` | Failed | No accepted window | — | — | Rail-dressing collider overflow; no published ground. |
| Split car — `car-split-high-1` | Failed | No accepted window | — | — | Road-dressing collider overflow; no published ground. |
| Coastal boat — `boat-high-1` | 45.92 | 45.10 / 273 m | 14.2 / 21.4 / 198.2 | 1 | Current, healthy boat; ground and queues settled by end, one decor producer still pending. |
| Offshore aircraft — `airplane-high-1` | 10.80 | 60.19 / 5,459 m | 9.3 / 12.0 / 50.3 | 0 | Near the measured 120 Hz display cadence; open water only. |
| Split city aircraft — `airplane-city-high-1` | Failed | No accepted window | — | — | Road terrain evidence blocked; timeout reveal is not readiness. |

Ready time is the first sampled normal-ready state relative to page navigation,
not a precise GPU-present timestamp. Movement durations are the actual observer
windows. Collector/host delays extended project 13's nominal 20-second post-stop
phase to **80.93 seconds**; it must not be compared as a 20-second stationary test.

Walking eventually reached a fully drained scene approximately 80.1 seconds
after movement stopped; ground itself settled earlier, with other work still
pending. Its subsequent 20.3-second stationary sample had p95 23.6 ms, p99
49.9 ms and a 552 ms worst interval. It was not an empty scene: the final sampled
render counters were about 780 calls, 2.28 million triangles, 975 geometries and
537 textures. The shared-host caveat applies especially to this long tail.

The current railway run was still preparing ground with four pending changes
and 106 queued items about 115 seconds after movement ended. This proves slow
catch-up in the observed window, **not permanent livelock**. Train movement
covered about 1.17 km in a minute; the walking out-and-back remained within a
small area. They stress different aspects of the same streaming pipeline.

### Loading and correctness failures

**GTA collider capacity — confirmed, common engine.** Zagreb car spawn
45.8105, 15.96916 failed with `rail-formation-dressings collider exceeds its
complete coverage budget`. The world reached its loading timeout without a
published ground generation. A second car spawn on Split's Mišina street,
43.515575, 16.47115, failed for `formation-dressings` instead; diagnostics
reported `surface-collider-coverage-capacity`, a sampled `capacityBlocked=true` and no
published ground. These failed starts cannot supply healthy car FPS numbers.

`modes/gta.js` rejects truncated support; `core/gta-config.js` allows 8,000
dressing triangles in the 110 m road / 112 m rail bubbles.
`buildRoadFormationDressingTrimeshData()` in `core/gta-road-surface.js` selects
whole profiles by bounds and generates their wall/collar triangles until the
global cap. It does not clip individual triangles to the bubble or partition
this family into complete bounded chunks. The rejection is intentional safety;
accepting the first 8,000 triangles would create physical holes. The current
implementation needs bounded complete coverage, not simply a larger unchecked
limit. Rail-publication failure was also less visible in ground failure counters
than the road-generation failure; error propagation needs a regression test.

**Planner asset completeness — confirmed in the local packaged consumer.** The
fresh planner build requested missing facade metadata, a crowd-face image,
audio manifests and several horn/siren/music/ambience assets. It rendered and
moved, but these runs are degraded-consumer observations, not clean integration
passes. Optional provider facade-image 404s are a different category and were
not misclassified as engine exceptions. This audit does not assert that every
observed local asset omission is also present in production.

**City-flight terrain evidence — confirmed blocked start, cause not fully isolated.**
At the same Split coordinate, an aircraft at 300 m failed to reach normal
readiness. Generation 4 retained predecessor 3, with two pending changes and
`sourceBlocked=true`: road 1087564470 lacked terrain evidence at local
`(2382.25, 239.04)` during road-surface preparation. There were no recorded
HTTP/page errors. The next investigation must distinguish missing source coverage,
an oversized profile/preparation extent and a scheduling dependency. This is not
the car collider overflow: the airborne session already had zero fixed/traffic
physics bodies. No healthy city-flight timing is claimed.

The repeated coastal boat run encountered a CORS/failed request for a far-building
tile. Its timings are retained but flagged as degraded input, not averaged into
a clean repeated baseline.

### Work, memory and attribution

**Resident cost and source delivery.** Peak moving main-page heap/backing-storage
samples were approximately 636/251 MiB for walking, 803/292 MiB for tram,
720/310 MiB for boat and 219/47 MiB for offshore aircraft. These are separate
peaks, not quantities to add into an engine-memory estimate. Across each entire
capture, walking transferred 23.1 MB encoded / 77.3 MB decoded (461 requests),
tram 35.7/200.7 MB (528), boat 22.5/47.8 MB (470) and aircraft 23.6/32.9 MB
(1,307). Capture lengths differ. Aircraft's 50 failed network records were all
cancellations, not 50 missing world tiles. The legacy code-byte classifier missed
the migrated vendor URLs; the receipt reclassifies actual `/vendor/station3d*`
responses. Local static bytes are not production-compressed download estimates.

The walking capture coincided with **4.20 GiB system swap-in and 6.88 GiB
swap-out**, and one-minute native load ranged 13.9–84.2 on eight CPUs. This is
why neither its 552 ms steady-view hitch nor another run's smoother average
can be assigned wholly to engine code.

**CPU / streaming diagnostic.** A separate stats-on walking profile contains
6,282 samples over 65.9 seconds. About 39.6 seconds of weighted leaf samples
resolve to Three.js's geometry-attribute update/check loop in
`chunk-M6YBZUHY.js` (zero-based line 3955, column 2931). It iterates attributes
and calls the attribute manager's `update`; this can perform version checks
without transferring new buffers. This identifies a path to instrument, **not
39.6 seconds of proven GPU upload**, and does not identify its owning world layer.
Record changed attributes/bytes and caller/layer identity before changing it.

Deduplicating cumulative stutter records by event timestamp within the actual
motion interval gives 33 events. Examples include a 317 ms frame with 178 ms
inside render and 89 ms of hooks; a 233 ms frame with a 53 ms ground-generation
queue interval; and a 135 ms frame with 109 ms in tile delivery. Foot/traffic
hooks and diagnostic `perf:frameEvidence` also grew during stalls. Attribution
is not isolated causation: the host was paging and diagnostics have overhead.
Do not count the profiler-start stalls as movement: the old diagnostic phase
label began about 3.9 seconds before actual input. Ablations occurred much later;
their cumulative snapshots must not relabel old stutter events.

**Dense fixed-view experiments.** After verified drain, four 5-second windows
per treatment were run in ABBA order. Values below aggregate the raw observer
frames, not percentiles of window averages. They are exploratory stats-on results.

| Diagnostic intervention | Mean A → B (ms) | p95 A → B (ms) | Decision |
| --- | --- | --- | --- |
| DPR 1 → 0.75 | 14.27 → 12.34 | 16.1 → 15.6 | Pixel/detail policy merits a controlled experiment; no default-quality change justified. |
| Shadows enabled → disabled | 14.27 → 14.71 | 16.0 → 17.7 | **Invalid shadow-cost comparison:** shader errors; no speedup established. |
| Streetlamps visible → hidden | 14.90 → 14.10 | 16.7 → 16.3 | Small/noisy signal, including an A hitch; do not prioritize from triangle count alone. |
| Buildings visible → hidden | 14.53 → 9.03 | 16.5 → 11.0 | Strongest exploratory dense-view signal; isolate equivalent-detail draw/material/attribute costs next. |

Shadow disabling compiled an invalid `BuildingPassageMaterial` variant:
`worldPosition` was undeclared. `world/buildings.js` injects its passage varying
after Three.js's conditional world-position chunk. This is a variant-safety
follow-up, not evidence that the normal shadows-on run failed. Later hiding
experiments followed that error-bearing treatment; all need a fresh, error-free
confirmation. Hiding buildings removed approximately 390 draw calls, but missing
buildings are not an acceptable optimization or visual-parity result.

**Close/reopen.** After the long diagnostic session, then three short reopen/close
cycles, GC-controlled closed-state renderer counts stayed at 15 geometries,
24 textures and 33 programs. Warmed closed heap samples were 99.2, 100.2 and
100.5 MiB, with backing storage 36.5–37.1 MiB. The long first session had retained
more; these short subsequent sessions did not reproduce a monotonic large leak.
However, two reopen cycles emitted `Cannot read properties of undefined (reading
'isReady')`. No stack was captured in that precursor collector. Reproduce this
independently with stacks and cancellation instrumentation; lifecycle acceptance
**fails**, despite the resource counts. Three short cycles do not establish
long-route memory bounds. The portable collector now includes late errors in
final validation and starts CPU profiling before the movement phase.

Do not interpret scheduler `processedItems` as completed tiles. The counter in
`core/frame-chunk-queue.js` counts callback attempts, including repeat, defer
and dependency-wait steps. A queue can therefore show over 100,000 attempts
with little CPU time and fewer than 200 pending items. Use interval deltas,
pending age, completion/retry reasons and CPU together. Tile-delivery is outside
the initial-ready gate by design; its pending count alone does not prove a
ground failure.

Scene inventory is not GPU attribution either. Streetlamp instances use sparse,
fixed tile slots; `.count` reaches the highest occupied slot, including zeroed
gaps. The roughly 402,000 potential lamp triangles in the walking inventory are
not 402,000 visible triangles. Asynchronous warm-up renders can also overwrite
`renderer.info`; isolated one-call samples must not be mistaken for an empty
product frame. The diagnostic experiments above test hypotheses; they are not
permission to remove scenery.

### 23 September re-measurement

Same served bundles as above (`cdd475cb…`, `d6ba6799…`), engine `8f5c485`
(docs-only after alpha.2), Zagreb host `e87fb651`. The host was busier than on
22 September: load 6–18, and 13.3 of 14.3 GB swap in use. The repeated
collector walk was rejected by its own gate at 70 % clean host coverage. Numbers
below are diagnostic and were chosen for proportions and counts, not FPS claims.

- **Stationary delivery deadlock (new).** On a stationary dense-walk start,
  `tile-delivery` held 171 items for the whole observation (≥250 s in one run,
  ≥100 s in a second). They made 368,902 attempts at 315 ms total CPU, and the
  network was idle. Live source state showed four road-family sources with
  `admissionBarrier: true` and 19/95/38/19 pending callbacks. The barrier in
  `core/shared-tile-session.js` is removed only by the next admission, which
  those blocked deliveries would themselves trigger. Consequence: every
  "drained" phase in the 22 September captures was reached only after movement.
- **Car collider failure re-reproduced** with the identical message. During
  the failure, `groundGenerations.snapshot()` reported `failed: 0` and
  `capacityBlocked: false`: the error takes the fixed-bubble path, not the
  coordinator.
- **Ground generation.** Two 60 s out/back walks (55 m corridor, 25 m/s)
  published 10 and 5 generations for 9.5 s and 4.8 s of preparation CPU. Road
  generations cost 1.1–3.2 s CPU and 11–41 s wall each. They compiled 252–463
  owners, of which 184–349 were new and 234–436 carried the
  physical-dependency flag.
- **Main-thread anatomy.** Stationary, not drained: 22 % idle, `renderer.render`
  60 % (shadow pass 23 %, `WebGLGeometries.update` 20 % self). Walking: 2 %
  idle, `renderer.render` 52 %, the same attribute-check function 11 %. The
  22 September 60 % share for that function came from a profile with zero idle
  samples taken during heavy paging. The function is real per-object cost, not
  upload volume: buffer uploads were 15.4 MB over 30 s of walking.
- **Frame anatomy, dense walk view.** 528 main + 95 shadow draws, 160 program
  switches, 803 visible meshes, 1.63 M triangles. Buildings: 474 visible meshes
  over 180 materials. About 170 are per-tile × page `FacadeAtlas` meshes of
  30–120 triangles, and 42 are unbatched ~24-triangle entity meshes.
- **GPU timer queries** (`EXT_disjoint_timer_query_webgl2`): 9.0 ms per frame
  at DPR 1 (1600 × 946) and 21.5 ms at DPR 1.5 (2400 × 1419), in separate
  sessions. Freezing shadow-map updates did not reduce GPU time (22.2 ms). With
  an emulated device scale factor, frame intervals were pinned at 33.3 ms
  whatever the ablation, so only the GPU timer is usable from that run.
- **Claims corrected:**
  - There is no altitude-based aircraft physics suppression; special vehicles
    skip the Rapier bubble at every altitude.
  - `otherTrainsFn()` has three callers.
  - The engine's `tools/perf-trace.mjs` fails at import, because its helper
    modules exist only in the Zagreb consumer.

**Branch `perf-next` candidate (same day, uncommitted).** Against the same
consumer and provider, with the candidate vendored into a cloned consumer:
- The stationary walk drains, where baseline stays at 170–171 held deliveries.
- The Zagreb car, Split car and Split city-flight starts all reach normal
  readiness and move.
- Visible building materials fell 136 → 51 in the census view.
- Program switches per frame fell 158 → 126.
- The shadow pass is skipped when nothing it draws changed.
- A static/dynamic shadow cache was measured and rejected: +3–4 ms GPU per
  frame on ANGLE/Metal.

Timing comparisons are still owed: every window in this period had paging or
load above 1.5 per CPU. Details and the remaining work are in
[next-steps.md](next-steps.md).

Raw captures, CPU profiles and the probe scripts are preserved locally in the
Zagreb consumer under `performance/station3d/results/audit-2026-09-23/`
(ignored). The resulting priorities are in [next-steps.md](next-steps.md).

## Improvements already present

These are current source findings. Historical gains justify retaining them;
old before/after numbers are not transplanted into today's mode matrix.

| Status | Implemented mechanism / source |
| --- | --- |
| Done | Regional owner-key geometry batches, building material families and aggregate publication with picking ownership: `core/geometry-batch.js`, `core/aggregate-gate.js`, `world/buildings.js`. The old per-building-material/whole-city-draw-call diagnosis is not the current starting point. |
| Done | Ordinary rail render cells, signatures and bounded replacement; instanced structural details: `core/rail-render-cells.js`, `world/rails.js`. Structural/elevated culling may still merit a targeted profile. |
| Done | Cooperative frame queues with priority classes and far-work progress; staged decode/build/upload/retirement: `core/frame-chunk-queue.js`, `core/shared-tile-session.js`. A queue still cannot preempt one oversized synchronous operation. |
| Done | Shared tile fetching, bounded detail tiles, cooperative building decode, view-prioritized near delivery and retained ahead tiles: `core/tile-stream.js`, `core/shared-tile-session.js`. |
| Done | Worker-backed render/terrain compilation and rail GPU prewarming. “Move everything to a worker” is not a new diagnosis and cannot remove all main-thread upload/publication costs. |
| Done | Common ground generation/publication, renderer/support/backstop coordination, rollback and previous-world retention: `world/ground-generations.js`, `core/ground-generation-coordinator.js`, `core/surface-publication-registry.js`, `modes/cab.js`. New overflow failures show that this architecture still needs robust bounded producers. |
| Done | Fine terrain participates in initial evidence, bounded moving detail windows and shared mesh/sampler surfaces: `world/terrain.js`, `core/terrain-grid.js`. NoData is not zero elevation. |
| Done | Current initial-ground settlement gate: `core/initial-world-support.js`. It fixes premature reveal; observer-local readiness is still a proposed latency improvement, not already delivered. |
| Done downstream | Planner height/pitch share the full-precision chainage/profile sample. The previous audit measured a 148 mm mismatch reduced to numerical noise; this is a prior correctness result, not a new FPS measurement. |
| Done | Other-tram creation/retention radii of 1,400/1,500 m, one new mesh per update, two-phase updates and model LOD: `vehicles/tram.js`, `models/vehicles/tram.js`. Do not re-propose “cull before creating every tram” as unfinished. |
| Done | Higher construction throughput behind the opaque loading curtain, with interactive budgets retained. A prior experiment enlarging interactive budgets was reverted after regression. |
| Done | Byte/count-bounded caches, scalar/reused road queries, owner/bounds reuse, medium-quality facade/atlas limits and quality/DPR policies. These remain constraints; indiscriminate cache growth is not a free optimization. |
| Partial | Road/parking and landuse appearance integration, exact receiver-following ordinary markings. Zebra owner identity, crossing envelopes, rail appearance and final cross-mode visual parity remain correctness/appearance follow-ups, not demonstrated performance wins. |

## Contracts every optimization must preserve

1. Shared engine world rules apply by default to every appropriate session.
   Consumers provide world data and authored objects, not competing terrain,
   collision, streaming or ground-removal implementations.
2. Appearance, support and backstop cutting are separate ownership channels.
   Same-level precedence must not erase bridges, tunnels or other vertical bands.
   Missing evidence stays missing; zero is a valid height, not a fallback.
3. Publish compatible terrain, road/rail/curb support and collider generations
   together. Retain the previous complete world until the successor is ready;
   never claim success after truncation, missing layers or a timeout.
4. Bound input bytes, staged resources, cache retention, individual work items and
   combined publication peaks. Keep cancellation, disposal and finite catch-up
   after stopping. Average frame time alone cannot establish these properties.
5. Preserve model/entity identity, picking, proposal overlays and authored
   openings. Faster rendering with missing scenery or broken selection fails.

## Evidence, reproduction and limits

The Zagreb consumer repository preserves the compact
[measurement and retirement receipt](https://github.com/Poglavar/zagreb-isochrone/blob/main/performance/station3d/audit-2026-09-22.summary.json)
and the [headed collector](https://github.com/Poglavar/zagreb-isochrone/blob/main/tools/perf-modes-audit.mjs).
Those are optional downstream audit tooling, not engine installation dependencies.
The receipt includes all 15 capture dispositions, actual frame statistics,
source/output fingerprints, network and memory totals, diagnostic results and
hashes of 42 raw JSON/PNG/profile artifacts. Raw captures remain local and ignored
under `performance/station3d/results/audit-2026-09-22/` in that repository; they
were not deleted or represented as published evidence.

From the Zagreb consumer checkout, with the matching no-cache host on port 8091
and, for planner scenarios, the generated planner distribution on port 8341:

```sh
node tools/perf-modes-audit.mjs --help
node tools/perf-modes-audit.mjs --run --scenario walk --label walk-repeat \
  --seconds 60 --drain-timeout 0 --drain-after 120
```

Repeat with `tram`, `train`, `planner`, `car`, `boat` and `airplane`. Exact URLs
and overrides for both failed Split starts are in each receipt's `config`.
The collector requires `--run`, launches one headed browser and closes it on
completion. `--engine-root`, `--planner-root`, origin/provider and output options
are explicit. Rebuild/install/vendor the intended package before testing and
verify the output hash. This audit corrected the planner's generated vendor
directory only; its stale `node_modules` install still needs correction.

The initial local-API attempt, stale planner dependency attempts and the early
walking pilots remain in raw evidence with rejection reasons. Early walking
input was controlled from the external process and reached a wall; screenshot
overhead also contaminated its nominal window. They are not the walking result
in the table. The later collector times movement and reversals inside the page
and puts screenshots outside the measured movement phase.

Future candidate comparisons must replay the same recorded source responses,
same controller/camera/route/quality/DPR and same observer. Use predeclared
loaded-host pairs, or time-adjacent ABBA runs on a suitably quiet host. Keep
every run, including failures. Record
native memory pressure alongside the CPU probe; do not silently select the
fastest samples or treat a CPU-only pass as GPU/memory isolation.

Measure cold startup, at least three minutes of moving streaming, a bounded
post-stop drain and a separately verified stationary phase. Require actual
distance and visible coverage, no new errors, no capacity failures, no damaged
test vehicle, and unchanged interaction/support correctness. Include repeated
close/reopen and both memory-limited and desktop hardware before release claims.
Neither this audit nor an engine unit-test pass covers that full future matrix.

Repository verification: 261/261 engine tests passed; the engine build and asset
release audit passed with zero review-required bundle inputs; the packed-tarball
install/vendor consumer fixture passed. Its first attempt was stopped during
a silent npm install wait; a network-enabled retry with bounded fetch timeouts
completed. Twenty focused downstream audit-tool/measurement tests also passed.
These checks validate tooling/package contracts, not the failed city starts or
a cross-mode no-regression performance claim.

Forty-eight competing Markdown audits/plans/trackers are retired across the
engine and Zagreb repositories. Their exact paths, content hashes and source
Git revisions are in the receipt. Tracked history remains recoverable with
`git show <recorded-revision>:<recorded-path>` in the indicated repository.
Installation, licensing, model ownership, campaign content, operational tooling
and unrelated reports are intentionally preserved. No engine fix, commit, push
or deployment is part of this documentation/audit change.
