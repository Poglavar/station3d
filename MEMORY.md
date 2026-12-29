# Project memory

- Station3D is the temporary name for a reusable travel and game engine powered by OpenStreetMap and other open data.
- Downstream products consume exact Station3D versions at build time; Zagreb Prijevoz is the reference integration during the alpha period.
- Reusable world behavior stays in Station3D; Zagreb applications retain regional providers, host integration and authored campaign content.
- Original engine code and creator-authored vehicle models, including the reusable HŽ 7022, TMK 2400 and UTVA models, are MIT licensed; third-party audio retains its recorded terms.
- The public repository starts from a clean extraction snapshot without inherited commits, authored campaign content or automation attribution.
- Browser consumers receive a self-contained built directory through npm and vendor it into their own public tree.
- A ground generation may only require terrain evidence that is loaded or requested; road owners reaching past it are deferred (with their terrain cut), not failed (2026-09-23).
- Stationary sessions must wake the next road admission when deliveries are parked behind the handoff barrier; the wake is gated behind reveal so startup still waits only for observer tiles (2026-09-23).
- A static/dynamic cached shadow map was rejected: depth restores cost +3–4 ms GPU per frame on ANGLE/Metal; the shadow pass is only skipped when nothing it draws changed (2026-09-23).
- Quiet-host timings use tools/perf-probe.mjs or the strict acceptance profile. Loaded-host relative comparisons use predeclared randomized pairs and whole-pair confidence intervals; paging remains recorded, not an automatic rejection. GPU timer values under vsync are distorted by GPU clock scaling (2026-10-09).
- Performance work may rethink shared engine architecture; remove demonstrably repeated work before larger rewrites, and keep predicted savings separate from quiet-host acceptance evidence (2026-09-28).
- Complete-source walk/rail replay and alpha.6 comparison precede the next worker or building-batching optimization. The loaded comparison profile removes the idle-Mac prerequisite; sealing response bytes alone still does not prove route coverage (2026-10-09).
- Prioritize earlier visible buildings during travel. Measure nearby streets and the distant skyline separately, preserving support, appearance, selection and complete generation handoffs (2026-12-12).
- Ground cuts are decided and stored on one power-of-two Float32 grid per receiver (snap rounding, Clipper64 at 2 units per grid unit, a fill check against the exact boundary); rounding after deciding topology failed generations in Split, proposals 77 and 42 (2026-12-18).
- Walking support on a face whose storage flips it upward (strips tens of µm wide on steep overhangs) stays a follow-up: the fix needs a per-triangle source-up flag through road batching, curb tiles and instancing (2026-12-18).
- Baked worlds get every road, track, deck and tunnel height from one convex solve per z14 block; terrain, decks, portals and abutments only read it, because separate local repairs kept opening steps where two objects met (2026-12-24).
- Bridge, tunnel and at-grade are decided only in `core/baked-way-regime.js`; the solver, tile builder and live traffic share it so no two of them can disagree about a way (2026-12-24).
- Spoken lines and their recordings belong to the consuming project; the engine only names the event and ships wordless sounds, because which words fit depends on the product, its language and its place (2026-12-29).
