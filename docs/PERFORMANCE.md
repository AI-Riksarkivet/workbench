# Reading what a canvas costs

Every canvas the workbench draws (the atlas, the knowledge graph, a recording's time strip, the image stage of the
player, and the labeling canvas over it) can show what its frames cost. The readout is opt-in and costs nothing when it
is off: no timer, no allocation and no timestamp query, and the GPU device is requested exactly as it is without it
(`frontend/app/src/lib/gpu/perf.ts`).

## Taking a reading

1. Open any page with `perf=1` in its address, for example `/datasets/<id>?max=atlas&perf=1`. The switch is read once,
   when the app starts, and kept in that tab until `perf=0` or the tab closes, so it survives the sign-in round trip and
   moving around the app. It is never written into a saved view or a view's link.
2. Each canvas shows a small chip in a corner: `perf · <frames a second> · <median CPU time of a frame>`.
3. Do the thing you want measured for a few seconds: pan, zoom, play, draw.
4. Open the chip (click it, or Tab to it and press Enter) and press **Copy readings**; or hold Alt and click the chip,
   which copies the same with the panel left shut, so nothing is drawn over the canvas. The JSON holds every canvas on the
   page, with the browser, each canvas's GPU adapter, the device pixel ratio and each canvas's size, and the page's own
   readings: the spans, the work done off the frame, the long animation frames and the intervals between animation
   frames. Paste it into the issue.

For many annotations on the labeling canvas, the local stack has stress items:
`uv run python scripts/stress_items.py --base http://127.0.0.1:8700` makes the project `perf-stress` with pictures
carrying 50, 500 and 5,000 boxes, polygons and brush masks and a video with 20 tracks of 30 keyframes, and prints each
canvas's address with `perf=1`. It runs only against the loopback with sign-in off, through the annotator's own doors.
Run again, it finds that project and adds only the items or annotations it lacks. The annotator has no door that deletes
a project, so to start afresh, freeze and archive the project on its Settings tab; the next run makes a new one.

## Readings by script

`make perf-readings` takes the same readings without a hand on the mouse: the gestures in
`frontend/app/perf/gestures.ts`, driven by Playwright in Chromium at 1600 × 1000 and a device pixel ratio of 1, on the
stress items of a stack that is already running (`make local`, then the stress script above). It writes one JSON per
case under `perf-readings/<commit>/` (`<commit>-dirty` with uncommitted changes under `frontend/`; the folder is not
tracked), each holding what "Copy readings" copies:

| Case | What it does |
|---|---|
| `open-p500`, `open-p5000` | opens the item `PERF_RUNS` times (5), each from a new page, and keeps each run's reading |
| `edit-drag-end-p5000` | chooses and drags `PERF_EDITS` shapes (10); each drag's end is one edit span |
| `new-shape-p5000` | draws and classes `PERF_EDITS` boxes on the item of 5,000 shapes, 748 of them masks |
| `pan-p5000` | pans the item of 5,000 shapes in `PERF_PANS` steps (40), 100 ms apart, with the Pan tool |
| `picks-p5000` | moves the pointer to `PERF_PICKS` points (1,000) across the item of 5,000 shapes with the select tool, each move one pick, twice; `sweeps` gives each sweep's picks and their time |
| `pick-benchmark-p5000` | the canvas's column reader and index (`frontend/app/perf/pick-bench.entry.ts`, bundled from git by the case) over that item's label table in a page of their own: `PERF_PICKS` picks back to back, five times, the tolerance taken at `PERF_PICK_SCALE` (0.75) CSS pixels to an image unit; the first round is the page's first |
| `video-playing` | plays the video with 20 tracks from its start to its end, and adds the element's own dropped-frame count and length |
| `atlas-pan-zoom`, `graph-pan-zoom` | on the demo corpus `make local` seeds (`PERF_CORPUS`), the panel maximized: `PERF_PANS` drag steps out and back, then `PERF_ZOOMS` wheel steps (20) in and out, each 100 ms apart |

`PERF_BASE` names the stack's edge (`http://127.0.0.1:8700`). `PERF_TRACE=1` also keeps a DevTools trace of the first
opening of each item (`open-<item>.trace.json`, for the Performance panel, where the spans are on the Timings track).
`PERF_HEADED=1` runs in a window on the machine's display. A case that edits claims its item while it runs and releases
it after, and its page's saves are refused before they leave the browser, so the stress items stay as they were made.
The numbers depend on the hardware: they are recorded for a commit and compared by a person, and no gate reads them.

## What each number means

The canvases draw on demand, not continuously. A frame is one draw the canvas was asked for.

- **Frames a second**: the rate frames were produced at over the last second they were being produced. A canvas that is
  still shows **idle**, not zero and not sixty.
- **The six phases**, the same on every canvas, timed by one wrapper (`frontend/app/src/lib/gpu/frame.ts`), each with
  its own distribution:
  - **wait**: from the request for the frame to its work beginning. The request is a pointer or wheel event's own time
    on the image stage, the time a video frame was presented, the label table's bytes arriving, or the moment a draw was
    scheduled for the next animation frame (the atlas, the graph, the time strip, the labeling canvas's mask frames). A
    frame nobody announced (a hover's highlight, rendered at once) has no wait sample.
  - **prepare**: the app's CPU work for the frame, less the uploads made inside it. On the atlas, the graph and the
    time strip it runs from the start of the draw to the command encoder, and on the time strip it includes the
    rectangle layout, which runs when the strip's inputs change, before the frame's callback (`carriedMs` gives that
    part). On the image stage and the labeling canvas it is the app's own rebuild before pixi renders: the annotation
    layer's sync (culling, a Graphics rebuilt per group and colour with every shape drawn into it, the mask pass) or the
    stage's transform, with the mask pass a pan leaves for the frame after it (`carriedMs` again) and the hand-over of
    decoded masks to their textures in pixi's prerender step. The mask pass of a pan's last step waits for whichever
    frame comes next, which may be much later and for another reason: its time is in that frame's prepare, and the
    time the canvas sat idle between the two is in nothing. A render no rebuild led to, such as a pan that only moves
    the stage, has a prepare of zero.
  - **upload**: every write of a buffer or a texture the canvas made to its GPU device since the frame before:
    `queue.writeBuffer`, `queue.writeTexture`, `queue.copyExternalImageToTexture`, and a buffer created mapped
    (pixi fills a new buffer that way), from its creation to its unmap. Given as milliseconds on the main thread, calls
    and bytes, a frame and in all. An external image (a mask's bitmap, a video frame) is counted at 4 bytes a texel.
    The GPU's own time covers render passes only, so this is the only account of what an upload costs.
    The image stage and the labeling canvas each draw on a device of pixi's own, so every write to it is theirs. The
    atlas, the graph and the time strip share the app's one device (`#lib/gpu/core`), so a write to it is counted for
    the canvas whose frame was open when it was made, or whose upload outside a frame it was (data arriving, a picture
    placed); one made by neither is counted for no canvas.
  - **encode**: building the GPU commands up to their submission, less the uploads inside it. On the atlas, the graph
    and the time strip, from the command encoder to the submit. On the image stage and the labeling canvas it is pixi's
    own synchronous render, from its `prerender` step to its `postrender` step: the scene walk, the tessellation of
    changed Graphics, batching, encoding and the submit.
  - **GPU**: the render passes' own begin and end timestamps, where the adapter offers `timestamp-query`. The atlas,
    the graph and the time strip draw one pass a frame, which carries them. The image stage and the labeling canvas
    draw through pixi, which asks for no such feature and names no timestamp writes: while the readout is on, the stage
    hands pixi a device made with the feature (pixi's own request plus `timestamp-query`), and each render pass pixi's
    encoder system begins in a frame carries a begin and an end stamp, added to the descriptor it is about to pass on;
    the frame's GPU time is the sum of those passes (a frame with more than 8 is not sampled). Read in pixi 8.23.0,
    three kinds of pass are begun elsewhere and are in no sample: a texture's mipmaps, a depth copy, and a clear made
    outside a frame. With the readout
    off, pixi makes its own device and nothing is added. It is sampled on the frames whose passes carried the writes:
    while one read is in flight, the frames after it carry none. `resolutionMs` is the smallest step between two of the
    samples held, which is what the timestamps are rounded to at most: measured 2026-12-05 in Chromium started with
    `--enable-unsafe-webgpu` (as the browser suite and the reading scripts start it), 0.000032 ms, so nothing there
    rounds them to 100 µs. A browser started without that flag was not measured.
  - **done**: from the submission to the GPU reporting the work finished (`GPUQueue.onSubmittedWorkDone`). It is a
    latency bound and not a cost: it includes the delivery of that callback (a floor of a few milliseconds) and waiting
    behind the frames submitted before it, and it does not cover the compositor putting the frame on screen.
    `backlogMax` is the most frames in flight at once over the window: 1 means none waited.
- **CPU**: `prepare + upload + encode`, a frame's time on the main thread. It is what the chip shows.
- **Stalls**: a frame whose CPU time was over 16.7 ms held the main thread past a 60 Hz refresh. That is a main-thread
  stall, and says nothing by itself about a refresh being missed (see the intervals below). Each canvas counts its
  stalls and keeps the latest 16 with their phases, and each is given the scripts of the browser's long animation
  frames that overlap it. The browser reports a long animation frame only from 50 ms, so a stall shorter than that
  carries its phases and `scripts: null`. A stall runs from the first work counted in its frame: an upload or a
  carried pass before the frame began starts it, when the frame followed within a refresh (16.7 ms); otherwise it
  starts where the frame's own work began.
- **Rebuilt**: how many of the frames the canvas built its geometry again for: every rectangle of a time strip, every
  shape of the annotation layer. Shown only on a canvas that counts them (the time strip, the labeling canvas). A frame that only moves what the canvas holds is not one: a playing video draws a
  frame of the picture and a frame of the strip for each frame it presents, and rebuilds the strip for none of them
  (its playhead is one rectangle drawn over the rest); the annotation layer is rebuilt on a frame only while a track's
  box moves with the playhead.
- **Distribution**: the median, the 95th and 99th percentile and the maximum over the last 240 frames (about four
  seconds at 60 a second), nearest-rank, so each is a frame that really took that long, with how many of them were over
  16.7 ms and over 33.3 ms. Calls and bytes a frame are given as a count, a total, the median, the 95th percentile and
  the maximum.
- **Drawn and draw calls**: counted by each canvas. The atlas gives points, pictures and its one or two draw calls. The
  graph gives nodes, edges and draw calls. The time strip gives rectangles in one draw call. pixi 8 reports no
  draw-call count, so the image stage and the labeling canvas give what the app counts instead: the shapes past the
  culling by kind, their polygon vertices, the Graphics objects they are batched into, and the scene graph's sprites,
  graphics and containers.
- **Masks**: the labeling canvas decodes a brush mask's picture once it is within reach of the view (the view and a
  quarter of its size beyond each edge), and bounds the memory decoded masks hold, not their number. A decoded mask
  holds its texture (`bgra8unorm`, 4 bytes a pixel, no mipmaps) and the decoded bitmap pixi uploads it from again, so
  8 bytes a pixel: the 5,000-annotation stress item's 748 masks of 48 × 48 hold 13.1 MiB. Masks are kept until they hold
  more than 256 MiB; only then are the least recently within reach released (their textures destroyed), and only those
  outside a wider band (the view and a whole view beyond each edge). The bound is therefore
  `max(256 MiB, the bytes of the kept masks within the band)`, and an item whose masks fit it decodes none twice. The
  readout gives `masks kept MiB` beside `masks budget MiB`, `masks kept`, `masks drawn` (decoded and on the screen),
  `masks waiting` (on the screen, picture not there yet), `masks decoded` and `masks decoded again` (a shape decoded
  before, by its id) since the layer was made, and `view re-syncs`: the full rebuilds of the shapes a view caused by
  leaving the region they were culled to (the same band). Decoded masks get their textures in the render that comes
  next, 8 a frame while the view moves and all that wait while it rests (an item opening); a mask coming into view
  arrives a frame or more after the pan or zoom that brought it. A mask is kept by its shape, not its row: when the
  layer reads a new table (a shape drawn, a saved table read back), each kept mask stays where a row holds the same
  shape id with the same picture, so drawing a shape decodes and uploads none again.
- **Picks**: the labeling canvas finds the shapes under the pointer through a spatial index over the rows' boxes
  (`frontend/app/src/lib/gpu/labels/shape-index.ts`). The readout gives `picks`, how many the layer was asked since it
  was made (a hover asks one a pointer move, a click one), and `picks ms`, their time in all, each pick timed by
  `performance.now()` around it. A page that is not cross-origin isolated reads that clock in steps of 100 µs, with
  jitter, so one pick (a few microseconds) mostly reads 0 and now and then one step; their sum over many picks is the
  estimate, not any one of them. A pick in the app runs between renders, so it meets cold caches; `pick-benchmark-p5000`
  times the same code with nothing between the picks. The budget for 1,000 picks at 5,000 rows is 2 ms in the
  benchmark and 15 ms in the app (owner, 2026-12-05). The benchmark is judged on its warm rounds, the third to the
  fifth: the first round is the page's first pick, with cold caches, and the app reading covers picks as people make
  them (owner, 2026-12-05).
- **The atlas's pictures** (#45, `frontend/app/src/lib/atlas/atlas-thumbs.ts`): with the pictures switch on, the atlas
  holds one texture array of 256 tiles of 128 × 128 RGBA texels, **16 MiB** whatever the dataset's size, made when the
  switch goes on and destroyed when it goes off or the panel closes (the browser suite counts it). The least recently
  used picture not on the screen gives its tile to a new one. A picture is asked for only at rest (150 ms after the
  camera stops), only for a cell in view at least four times closer than the fitted view whose points number 64 or
  fewer, with at most **6 downloads in flight** and 48 links a signing request; a pan or a zoom abandons the downloads
  whose cell left the view. The readout gives `pictures` (drawn), `picture tiles MiB` (16 while on, 0 off) and
  `picture tiles held`.

## What the page reports beside its canvases

- **Spans** (`spans`), which are not frames. An **open** is one item opening on the labeling canvas, from its label
  table's bytes arriving, through its marks in milliseconds from then: `columns read` (the Arrow columns are in the
  layer's arrays), `first frame submitted`, `fills ready`, `masks ready` (no mask within reach of the view is being
  decoded or waits for its texture, and the frame that drew the last of them is submitted) and `settled` (the GPU
  reported that frame finished). pixi draws a shape's outline and its fill in one frame, so today `fills ready` is the
  moment of `first frame submitted`. An **edit** runs from a pointer-up on the labeling canvas (the event's own time)
  to the submission of the frame that rebuilt the shapes for what that release changed, and carries that frame's
  prepare, upload (milliseconds, calls, bytes) and encode. The change must be made while the release is handled (its
  handler and the reactive update it starts); a rebuild for any other cause, however soon after (a key, a reload, a
  playhead moving a track's box, a moved view), is not an edit. Each span is also a
  User Timing measure (`workbench.open: <mark>`, `workbench.edit`), so a DevTools trace shows it on its Timings track.
- **Work done off the frame** (`offFrame`), each kind with a count and the distribution of how long one took from its
  start to its result: `imageDecodes` (`createImageBitmap` of a brush mask, a picture, an atlas picture),
  `tileFetches` (an atlas picture's download) and `workerJobs` (the app starts no worker today, so it reads 0).
- **Long animation frames** (`longAnimationFrames`): the browser's own `long-animation-frame` entries, each with its
  length, how much of it blocked input, how long ran before its rendering update, and the scripts behind it by
  invoker, source and function.
- **Intervals between animation frames** (`animationFrames`), read by a `requestAnimationFrame` loop that runs only
  while the readout is on. In a window on a display they follow its refresh: `refreshMs` is the usual interval, `missed`
  the intervals over one and a half times that, and `missedDuringStall` those among them that overlap a canvas's stall
  (each canvas's latest 240, more than the intervals held) or a long animation frame. A missed refresh outside any stall was not the main thread's doing. A headless browser has
  no display, and its intervals are the browser's own pacing (measured 2026-12-05: 16.7 ms), so take this number from a
  headed run (`PERF_HEADED=1`).

## What the numbers do not say

A software adapter (SwiftShader, llvmpipe and the like: the readout says so, from `isFallbackAdapter` or the adapter's
name) renders on the CPU, so its numbers show only that the readout works. They say nothing about a real GPU. The
browser suite uses one. A headless browser is not the same thing as a software adapter: started with the machine's GPU
(`frontend/app/perf/playwright.config.ts`: ANGLE on Vulkan, the blocklist off), headless Chromium draws on the hardware
adapter, and every reading names the adapter it was taken on. What a headless run cannot give is a display's refresh.
Take readings with nothing else heavy running, and say which machine.

## The baseline on the pixi canvas

Taken 2026-12-05 by `make perf-readings`, at commit `97acd221` with nothing uncommitted (each file says so), on an
NVIDIA GB10 (the adapter's vendor reads `nvidia`, not a software adapter), in Playwright's headless Chromium
159.0.8154.6 on ANGLE over Vulkan, 1600 × 1000, device pixel ratio 1. The machine was shared; its one-minute load
average was 1.8 when the run began. The readings are in `docs/perf-baselines/2026-12-05-pixi/`, one JSON per case;
milliseconds, the median with the range in brackets.

| Case | Reading |
|---|---|
| Open, 500 shapes (75 masks), 5 runs | columns read 2 (2–8) · first frame submitted and fills ready 14 (12–42) · masks ready 211 (201–247) · settled 215 (204–252) · 75 decodes · about 161 upload calls, 6.6 MB · a stall on the first run only (37) |
| Open, 5,000 shapes (748 masks), 5 runs | columns read 8 (8–14) · first frame submitted and fills ready 84 (76–118) · masks ready 422 (369–487) · settled 651 (598–702) · 749 decodes, the median one 323 to 407 ms from its start · about 800 upload calls, 28.2 MB |
| The first frame of that opening | CPU 75 to 116: prepare 44 to 80, encode 29 to 37, upload 0.7 to 1.3 in 17 calls, 7.3 MB; a stall each run, in the script behind `Response.arrayBuffer.then` (230 to 303) |
| One drag-end edit at 5,000 shapes, 10 edits | pointer-up to frame submitted 17 (15–31): prepare 1.5 to 3.0, upload 1.8 to 3.5 in 14 calls, 6.97 MB (8.19 once), encode 10.6 to 23.4; 7 stalls in the reading, the opening's among them |
| One new shape at 5,000 shapes and 748 masks, 10 shapes | pointer-up to frame submitted 58 (52–97): prepare 37 to 78, upload 1.6 to 3.2 in 14 calls, 6.97 MB, encode 12 to 22; each new shape set off 748 mask decodes again (8,229 in all after ten); 18 animation frames missed |
| Pan at 5,000 shapes and 748 masks, 40 steps 100 ms apart | 42 frames asked for by the pointer waited 7.2 (most 10) for their work to begin. Over the reading, the opening included: frame CPU median 1.0, 95th percentile 16.3; prepare median 0.7, 95th percentile 3.7; no animation frame missed; two stalls, the opening's first frame (142) and one of 30 |
| Video with 20 tracks, played to its end (6 s) | 150 frames presented, none dropped, no stall. Picture and labels: CPU median 1.3, 95th percentile 2.3, most 11.7; upload 0.4 a frame, 537 kB at most; rebuilt on 152 of 160 frames. Time strip: CPU median 0.1, 95th percentile 0.5, most 4.5; rebuilt on 13 of 152 frames |

The GPU's own time was under a quarter of a millisecond a frame in every case (0.14 median on the picture of 5,000
shapes): the cost is on the main thread. A DevTools trace of one opening of 5,000 shapes names where it goes. It was
taken from a build that is not minified, so that it names functions; that build is not the one that ships, so read its
figures as shares (it settled at 693 ms, with the main thread busy for 519 ms of them). It holds two long tasks:

- 0 to 323 ms, one run of microtasks from the label table's arrival. Until the first frame (116 ms) the time is in
  `loadLayer` (`ImageViewer.svelte`) calling the plugin's `sync` (`ArrowDataPlugin.ts`), about half of it the masks'
  `syncMasks`, `loadMask` and `decodeMask`, with 34 ms in the synchronous part of `createImageBitmap`. After it, to
  323 ms, the page reacts to 5,000 annotations: `attach`, `_adoptLinks`, `_pushLinksToCanvas` and `rows`
  (`controller.svelte.ts`), with `projectRows`, `effectiveField` and `rawField` (`annotation-rows.ts`) at 46 ms and
  `AnnotationList.svelte` building its rows at 66 ms.
- 323 to 435 ms, the browser's own render step: style over 35,128 elements (56 ms) and layout over 40,147 objects
  (37 ms).

By sampled self time: the browser outside script (style, layout, paint) 33%, Svelte's runtime 14%, pixi 13%,
apache-arrow 10% (`getUtf8` the most), the app's own functions 10% (`decodeMask` the most), garbage collection 7.5%,
`createImageBitmap` 7%. So about two thirds of the busy time of an opening is the page beside the canvas, not the
canvas. The trace is not kept in git.

The time strip's one long wait in the video reading (157.5 ms, against a median of 1.7) is, by the code, a frame the
strip asked for while the page was still loading: a wait runs from the request to the animation-frame callback that
begins the work, and the reading's long animation frames (352, 123 and 56 ms) all lie before the label table arrived.
The strip drew 152 frames for 150 video frames, and one frame waited over 16 ms. The reading keeps no time for each
wait, so this is read from the code and the counts, not seen frame by frame.

## One device for the atlas, the graph and the time strip (#63)

When the atlas, the graph and the time strip moved from a device each onto the app's one device (`#lib/gpu/core`), with
their pipelines built once on it, both sides were read on the same machine in one session on 2026-12-05 with the same
gestures, three runs a side, base and change taking turns: the base is the app built at `d3e8c101` (the code before the
change), served by its own edge in front of the same local stack's services; the change is the app built from the tree
of the commit that carries these readings. Each ran on the NVIDIA GB10 in headless Chromium 159.0.8154.6 over ANGLE and
Vulkan, 1600 × 1000, device pixel ratio 1. Every file names the driver's checkout (`826fc898`, with uncommitted changes:
the change's own code) and the edge it read through (`8894` the base, `8890` the change). The one-minute load average
before each run was 1.09 and 1.28 (round 1, base then change), 1.09 and 1.50 (round 2), 1.42 and 1.26 (round 3), and no
run waited for it to fall under 5 (`loads.txt`). The readings are in `docs/perf-baselines/2026-12-05-shared-device/`
(`base/run-<n>/` and `change/run-<n>/`), one JSON per case. The pixi baseline above has no atlas or graph case, so those
two cases were added for this (`atlas-pan-zoom`, `graph-pan-zoom`); the strip's case is `video-playing`. Milliseconds;
CPU is the median, the 95th percentile and the most, each run's, runs 1 / 2 / 3.

| Case | Frames | CPU, base | CPU, change | GPU median, base → change | Done median, base → change | Upload calls (bytes), base → change |
|---|---|---|---|---|---|---|
| Atlas, demo corpus, pan then zoom | 61 each | 0.2, 0.5, 1.4 / 0.2, 0.3, 2.2 / 0.2, 0.3, 1.3 | 0.2, 0.4, 1.3 / 0.2, 0.4, 1.4 / 0.2, 0.4, 1.4 | 0.0081, 0.0082, 0.0080 → 0.0080, 0.0081, 0.0082 | 3.5, 3.8, 2.2 → 2.3, 3.4, 3.7 | 64 (2,072) → 65 (1,608) |
| Graph, demo corpus, pan then zoom | 61 each | 0.2, 0.3, 1.1 / 0.2, 0.5, 1.4 / 0.2, 0.4, 1.1 | 0.2, 0.4, 1.2 / 0.2, 0.3, 1.2 / 0.3, 0.6, 1.3 | 0.0180, 0.0178, 0.0179 → 0.0172, 0.0179, 0.0181 | 3.8, 3.8, 3.8 → 4.3, 3.8, 3.9 | 66 (3,272) → 67 (3,296) |
| Time strip, the stress video played to its end | 152 each | 0.2, 0.9, 3.9 / 0.1, 0.7, 4.1 / 0.2, 0.9, 4.5 | 0.1, 0.6, 4.4 / 0.1, 0.6, 3.2 / 0.1, 0.8, 3.1 | 0.0122 each → 0.0121, 0.0122, 0.0121 | 4.3, 2.2, 4.1 → 2.3, 3.5, 3.1 | 317 to 318 (927,456 to 999,776) → 167 (998,520 to 998,584) |

No run stalled on either side. The CPU figures sit on `performance.now()`'s 0.1 ms step, so a change of 10 % in them
cannot be seen; their spread between runs of one side is as large as any difference between the sides. The GPU's own
time is within 2 % in every case. The strip makes about half the upload calls it did (167 against 317 to 318), because
its view is written when its size changes rather than on every frame; its bytes move with the waveform's columns drawn,
which differ by run. Done is a latency bound (it includes the callback's delivery
and the frames before it), and within one side it moves between runs by up to a factor of two (the strip's base: 2.2 to
4.3); its median over the three runs is 4.1 → 3.1 for the strip, 3.5 → 3.4 for the atlas and 3.8 → 3.9 for the graph,
so the rise of 19 % one run a side once showed for the strip is not borne out.

## A task's labels read as columns, and a pick through an index (#64)

When the labeling canvas moved to reading its label table as columns and finding a pick through an index
(`#lib/gpu/labels`), both sides were read on the same machine on 2026-12-05 with the same gestures, on the NVIDIA GB10 in
headless Chromium over ANGLE and Vulkan, 1600 × 1000, device pixel ratio 1, on the item of 5,000 shapes and 748 masks.
The change's readings (`394bee34`, nothing uncommitted) are in
`docs/perf-baselines/2026-12-05-labels-as-columns/change/`, one JSON per case, with `loads.txt` giving the one-minute
load average before and after each case: 4.86 to 4.37 (open), 4.37 to 3.85 (new shape), 3.85 to 3.49 (drag-end), 3.49
to 3.18 (pan), 3.18 to 2.30 (picks). The base readings of the drag-end and the picks (the build at `d3e8c101`, which
adds only the same pick timer around `getAllAnnotationsAtPoint`; its files name the driver's checkout, `394bee34`, as
`base/NOTE.txt` says) are in `base/`, at loads 3.36 to 3.39 (drag-end) and 4.79 to 3.45 (picks). The base of the open,
the new shape and the pan is an earlier run of the build at `d3e8c101` in the same session, whose load was not recorded
and whose files are not kept; the committed pixi baseline above (`97acd221`) reads the same (columns read 8.2, 8,229
decodes after ten shapes, a new shape 58.2). Milliseconds, the median.

| Case | Base (`d3e8c101`) | Change (`394bee34`) |
|---|---|---|
| Open, 5,000 shapes, 5 runs: columns read | 8.2 | 3.9 (3.6–6.9) |
| One new shape, 10 shapes: pointer-up to frame submitted | 60.6 | 32.2 (22.2–42.6) |
| Mask decodes after ten new shapes | 8,229 | 749 (748 masks decoded, none again) |
| One drag-end edit, 10 edits: pointer-up to frame submitted (taken back to back) | 21.6 | 16.3 |
| Pan, 40 steps 100 ms apart: frame CPU median, 95th percentile | 0.9, 15.7 | 0.9, 16.2 |
| 1,000 picks, each sweep of two | 58.1, 56.2 | 9.6, 6.9 |

The pan is unchanged: the same median, and a 95th percentile 0.5 apart over 48 frames, one run a side. A new shape no longer
decodes every mask again, because masks are kept by shape id; its prepare fell from 43 to 10. The row asked for 1,000
picks at 5,000 rows in ≤ 2 ms; the owner set the target on 2026-12-05 as **≤ 2 ms per 1,000 in the benchmark's warm
rounds and ≤ 15 ms in the app**. Taken on a quiet machine at the follow-up commit (one-minute load 2.3 to 2.8; files in
`docs/perf-baselines/2026-12-05-labels-as-columns/quiet-picks/`): the benchmark's five rounds read 3.7, 2.2, 1.6, 1.5, 1.0
and 3.6, 2.2, 1.8, 1.4, 1.0 ms, so its warm rounds hold; main before the follow-up read 3.4, 1.7, 1.4, 1.3, 0.9 in the
same session. The app read 12.1 and 10.8 ms per 1,000 picks, the load rising to 4.6 during it.

## The page's store (#78)

Every data answer the page reads is one entry of the page's Arrow store (`docs/design/data-path.md` §7). With `perf=1`
every page, with a canvas or without, shows a chip in its lower left corner, `store · <MiB held> / <budget> MiB ·
<held>/<entries> entries · <evicted> evicted`; a click on it copies the page's readings, whose `store` holds the budget,
the bytes, the entries, how many a view holds, how many of each kind, the answers decoded and the evictions since the page started.
**Bytes** are the response bodies the entries lie on, each counted once however many entries share it, plus what was
derived from them (an atlas's decoded GPU arrays); **evictions** count the entries dropped past the budget, the least
recently used that no view held.

**The budget is 256 MiB**, chosen from these readings: the heaviest page read, tv2~'s explore page with its atlas of
145,175 points, held 10.2 MiB (the points' 5,977,456-byte answer and the arrays decoded from it); the item of 5,000 shapes
held 1.65 MiB (its label layer and its corpus row). The budget keeps about 25 of the heaviest page read back without a
request; it never evicts what a view holds, or an answer just admitted for a view on its way to holding it.

Why the Table view reads the atlas's points: the Table view is a mode of the Results panel, and a described dataset
that declares an atlas opens with the atlas panel in front of its views (`defaultLayout`, `#lib/dock/layout.ts`, since
`c3d7b252`), which reads its points when it mounts. #76's method clears the browser's cache before each run, so each
run reads the whole 5,977,456 bytes; without that, the browser revalidates them by ETag and the viewer answers 304. Main
(`bf64dbf4`) reads them the same way in these files.

Taken 2026-12-05 on the change (`bf64dbf4` with this row uncommitted) and, for the Table view, on `origin/main`
(`bf64dbf4`) served by a second edge against the same services, back to back. Files in
`docs/perf-baselines/2026-12-05-arrow-store/`, with `loads.txt` giving the one-minute load before and after each case.

| Case | Before | This change | Load |
|---|---|---|---|
| Open, 5,000 shapes, 5 runs (`make perf-readings`, NVIDIA GB10, as #62): columns read · first frame · settled | #62 baseline 8 · 84 · 651; #64 3.9 columns read | 3.8 (3.6–6.8) · 83.9 (73.8–126.3) · 620 (593–674); store 1.65 MiB, 2 entries held | 1.40 to 1.44 |
| tv2~ Table view (documents), #76's method (Chromium SwiftShader, `perf=1`, 5 runs a round, cache cleared): first row painted | #76: 576; main this session, 10 runs: 2,614 (367–2,931) | 2,562 (367–2,898) over 10 runs | 5.7 to 12.5 |
| tv2~ search, 50 hits, same method: 50th hit painted | #76: 254; main this session: 214, 223 | 220, 213 | 5.7 to 12.5 |
| Answer bytes: documents page · search | #76: 3,728 · 26,064 | 4,376 · 27,288 (main the same this session) | |

The opening is where #62 and #64 left it: the store adds no time between the label table arriving and its columns
being read. The Table view's paint is bimodal on both sides at this load, about 0.4 s or about 2.6 s, and the slow mode
is one long animation frame of 2.1 s that starts near 0.4 s with no script attributed (`loaf-base.json`,
`loaf-change.json`: rendering, SwiftShader drawing the page's canvases on the CPU of a loaded machine), on main as often
as on the change; the documents answer is in by 0.25 s in every run. #76's 576 ms was taken at load 5.5 with a
description this session's tv2~ does not have (its state was not kept), which is also why the answer bytes differ:
they are equal on both sides of this session. A quiet machine was not available while these were taken.

## Large reads found, then fetched, as chunks (#79)

The atlas's points and a recording's rows are a manifest, then chunks (`docs/design/data-path.md` §8). Taken 2026-12-06
with #78's method (Chromium SwiftShader at 1600 × 1000, `perf=1`, 5 runs each from a cleared cache, paint by a
MutationObserver, bytes from the resource timings) on tv2~ described with its suggestion, on `origin/main` (`060d29d6`)
and on the change (`060d29d6` with this row uncommitted), one after the other against the same services' state, each
started only while the 1-minute load was below 6; then one run more of each without clearing the cache (a second view).
The atlas's first points are the first time the status bar counts any, all of them when it counts every one. A
recording's open is from the click the page received on a search hit to the last of its rows' answers, on tv2~'s
longest recording (`0dc233ed27a7eebe`, 664 parts, 5.2 hours), and its read is the first of those answers' start to the
last one's end. Playwright's click first waits for the hit to stop moving, and that wait (`settle`) lasts as long as the
page's first WebGPU frame, which builds the map's pipelines; #78's open counted it, so it is listed apart. Files in
`docs/perf-baselines/2026-12-05-chunks/` (`measure.ts`, `base.json`, `change.json`, `loads.txt`). Medians of 5 (range).

| Case | Before | This change |
|---|---|---|
| Load, 1-minute, at start → end | 5.9 → 11.2 | 3.2 → 8.2 |
| Atlas, 145,175 points: first points painted | 526 (298–603) | 488 (340–554) |
| Atlas: every point painted | 526 (298–603) | 568 (462–587) |
| Atlas: bytes | 5,977,456, one answer | 6,019,016: a manifest and 5 chunks (1.35 MB at most), one round |
| Atlas, second view: bytes travelled | 300 (a 304) | 300 (a 304 for the manifest; every chunk from the browser's cache, 0) |
| Recording, 664 parts: open · read | 53 (45–94) · 22 (16–45) | 61 (56–73) · 40 (29–43) |
| Recording: the hit's settle before the click | 1,658 (1,635–1,690) | 1,793 (1,617–3,391) |
| Recording: bytes | 3,412,048, one answer | 3,413,472: a 1,488-byte manifest and 1 chunk |
| Recording, second view: bytes travelled | 300 | 300 (the chunk from the browser's cache) |

What it shows, at this size: the first points paint a little sooner, and every point about 40 ms later than the one
answer did, which is the manifest's round trip (the last chunk lands about 30 ms after the one answer did) and a second
pass over what arrived. Three things were measured on the way to that and fixed in the change: the whole fit view's
chunks fly in one round (`IN_FLIGHT_BYTES` 8 MiB, where 4 MiB took two); arrived chunks are shown in the next task, not
the next animation frame, which on SwiftShader waits 1 to 2.6 s behind the map's first frame (frames logged per run);
and the scatter draws only the runs of points that arrived (`spans`), where it drew every instance of the space from
the manifest on, which lengthened that first frame from about 2.2 s to 3.7 to 4.3 s and so the hit's settle (frame
gaps measured 2026-12-06). A recording is one chunk here, so its read is a manifest's round trip more. What the change
buys is not this first paint: an append fetches only the new fragments' chunks, a chunk once fetched is never asked
again (the browser's cache answers, with no request), and a view zoomed in fetches only the chunks it holds. The load
rose during each set of runs (the machine is shared); no quiet window was available.
