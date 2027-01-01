# Reading what a canvas costs

Every canvas the workbench draws (the atlas, the knowledge graph, a recording's time strip, the image stage of the
player, and the labeling canvas over it) can show what its frames cost. The readout is opt-in and costs nothing when it
is off: no timer, no allocation and no timestamp query, and the GPU device is requested exactly as it is without it
(`frontend/packages/gpu/src/perf.ts`).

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
`uv run python scripts/readings/stress_items.py --base http://127.0.0.1:8700` makes the project `perf-stress` with pictures
carrying 50, 500 and 5,000 boxes, polygons and brush masks, a video with 20 tracks of 30 keyframes and the demo's
20000 × 14000 sheet with 10,000 labels, a draft's cap (`--sheet`), and prints each canvas's address with `perf=1`. It
runs only against the loopback with sign-in off, through the annotator's own doors.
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
| `open-<item>` | opens the item `PERF_RUNS` times (5), each from a new page, and keeps each run's reading, when its picture and its labels arrived and were drawn (`moments`), and what the page held after the last (`memoryMB`: its heap, its process and the most that ever held, the GPU process) |
| `edit-drag-end-<item>` | chooses and drags `PERF_EDITS` shapes (10); each drag's end is one edit span |
| `drag-moves-<item>` | chooses a shape and drags it `PERF_PAN_STEPS` pointer moves (300), 40 ms apart, before letting it go: its distributions hold the drag's move frames alone (the case fails when the drag drew fewer than a window, or moved the view instead of a shape, and writes `moveFrames`) |
| `new-shape-<item>` | draws and classes `PERF_EDITS` boxes, on an item at the draft's cap after deleting as many shapes |
| `pan-<item>` | pans the item in `PERF_PAN_STEPS` steps (300), 40 ms apart, with the Pan tool: more frames than a reading's window of 240, so its distributions hold the pan's frames alone and none of the opening's (the case fails when the pan drew fewer, and writes how many it drew, `panFrames`); then held (`held`) |
| `zoom-<item>` | held: the wheel from the whole picture in view to its full size and back, twice, then a pan at full size (`atFullSize`) |
| `picks-<item>` | moves the pointer to `PERF_PICKS` points (1,000) across the item with the select tool, each move one pick, twice; `sweeps` gives each sweep's picks and their time |
| `pick-benchmark-<item>` | the canvas's column reader and index (`frontend/app/perf/pick-bench.entry.ts`, bundled from git by the case) over that item's label table in a page of their own: `PERF_PICKS` picks back to back, five times, the tolerance taken at `PERF_PICK_SCALE` CSS pixels to an image unit (0.75, the sheet's 0.05); the first round is the page's first |
| `video-playing` | plays the video with 20 tracks from its start to its end; `pace` is of the film's own frames, shown and missed |
| `recording-3h` | on the demo recordings (`PERF_RECORDINGS`), three hours of sound routed over the first one (its waveform the viewer's most buckets, 50,001 speaker turns): opened, zoomed in and out and scrolled on the time strip, then played five seconds with the whole recording shown; then its spectrogram's finest level scrolled, held, over a stretch not seen yet (`spectrogram.arriving`) and back over it (`spectrogram.held`), with what each wrote to the GPU and the tile textures held. `waveform.drawnAfterBytesMs` is the time from the waveform answer's last byte to the submit of the first frame that drew it (the strip's `workbench.waveform drawn` mark): parsing, the levels, their upload and one frame. `readyAfterBytesMs` is to the strip calling itself ready; `played.animationFrames` against the strip's `frames` over the five seconds says whether it drew on every frame the display showed |
| `atlas-pan-zoom`, `graph-pan-zoom` | on the demo corpus `make local` seeds (`PERF_CORPUS`; its atlas is 11 points, its graph's overview 120 nodes), the panel maximized: `PERF_PANS` drag steps out and back, then `PERF_ZOOMS` wheel steps (20) in and out, each 100 ms apart; then a pan and a zoom held |

The items are `p500`, `p5000`, `sheet` (the sheet with 10,000 labels), `sheet-bare` (the same with its labels left out of
the answer the canvas reads) and `sheet-claimed` (the sheet as whoever labels it has it: claimed, so that the strip of
their claimed items shows its picture beside the canvas); `PERF_OPEN`, `PERF_EDIT`, `PERF_PAN` and `PERF_ZOOM` name
others. A gesture is **held** by one input a refresh for `PERF_HELD_MS` (5,000), and its `pace` is the frames the canvas
showed a second, the refreshes it missed and the longest time between two frames. Headless Chromium has no display and
paces itself at 60 a second, so 60 is the most a pace can say. The cases that edit give, beside the edit spans, how long
the page took to answer each release of the pointer (`answersMs`: the browser's own Event Timing, to the frame that shows
what the release did, in steps of 8 ms, none under 16 told): what the page around the canvas costs is in it and not in a
span. Each reading holds the one-minute load and the GPU's clock as it began and ended.

Then, on the browser suite's mock services and films rather than the stack (`frontend/app/perf/films.ts`, the app built
with `vite build --mode e2e`), the cases of a video on the app's own decoder under `perf-readings/<commit>/films/`:
`playing`, `starts`, `lead` and `steps` (how near the clock the picture is, how a start and a step are paced; `playing`
and `large film` give the film's frames drawn a second and skipped at 0.5, 1 and 2×), `long film` and `large film` (with
`PERF_FILMS`), `refill` (with `PERF_FILM`), and **`tracks`**: `hd.mp4` played once from its start to its end with 20
tracks of 30 keyframes, then with 1,000 tracks of 100 keyframes (100,000 rows, built in the case and served as the
annotator would: past a draft's cap of 10,000 shapes, so no stack item can hold it), giving the video canvas's CPU a
frame, its uploads a frame and the writes into storage buffers while it played.

`PERF_BASE` names the stack's edge (`http://127.0.0.1:8700`), and `PERF_COMMIT` the commit of the app it serves where
that is not this checkout's. `PERF_TRACE=1` also keeps a DevTools trace of the first opening of each item and of the
second (`open-<item>-cold.trace.json`, `open-<item>-warm.trace.json`, for the Performance panel, where the spans are on
the Timings track). `PERF_HEADED=1` runs in a window on the machine's display. A case that edits claims its item while
it runs and releases it after, and its page's saves are refused before they leave the browser, so the stress items stay
as they were made. The numbers depend on the hardware: they are recorded for a commit and compared by a person, and no
gate reads them.

## What each number means

The canvases draw on demand, not continuously. A frame is one draw the canvas was asked for.

- **Frames a second**: the rate frames were produced at over the last second they were being produced. A canvas that is
  still shows **idle**, not zero and not sixty.
- **The six phases**, the same on every canvas, timed by one wrapper (`frontend/packages/gpu/src/frame.ts`), each with
  its own distribution:
  - **wait**: from the request for the frame to its work beginning. The request is a pointer or wheel event's own time
    on the image stage, the time a video frame was presented, the label table's bytes arriving, or the moment a draw was
    scheduled for the next animation frame (the atlas, the graph, the time strip, the labeling canvas's mask frames, its
    hover and selection, which write their rows' 8 bytes of style and ask for a frame). A frame nobody announced has no
    wait sample.
  - **prepare**: the app's CPU work for the frame, less the uploads made inside it. On the atlas, the graph and the
    time strip it runs from the start of the draw to the command encoder, and on the time strip it includes the
    packing of its rows into instances (when a row or a colour changes) and the search for what a view shows too narrow
    to draw (when the view changes), which run before the frame's callback (`carriedMs` gives that part). On the image stage and the labeling canvas it is the app's own work before the frame is encoded: the stage's
    view, a video frame's copy into the picture's texture, and the annotation layer's sync (culling, the rows an edit
    changed packed into its records, the mask pass), and the masks' pass a moved view runs in the frame that draws it,
    when a mask waits. A render no rebuild led to, such as a pan that only moves the stage, has a
    prepare of zero.
  - **upload**: every write of a buffer or a texture the canvas made to its GPU device since the frame before:
    `queue.writeBuffer`, `queue.writeTexture`, `queue.copyExternalImageToTexture`, and a buffer created mapped, from
    its creation to its unmap. Given as milliseconds on the main thread, calls
    and bytes, a frame and in all. An external image (a video frame) is counted at 4 bytes a texel.
    The GPU's own time covers render passes only, so this is the only account of what an upload costs.
    The atlas, the graph, the time strip and the image stage share the app's one device (`frontend/packages/gpu/src/core`), so
    a write to it is counted for the canvas whose frame was open when it was made, or whose upload outside a frame it was
    (data arriving, a picture placed: a still's bands of rows, each its own task); one made by neither is counted for no
    canvas. Writes made between two of a canvas's frames are all counted on the later one, so a still's bands, made while
    its stage draws nothing, read as one frame's upload (157.9 ms for a 10000 × 14000 page, measured 2026-12-10) though
    no task held the main thread past 13.2 ms (`docs/design/renderer.md` §3). A still's mipmaps are made by TypeGPU's helper, whose passes and writes are in no frame.
  - **encode**: building the GPU commands up to their submission, less the uploads inside it. On the atlas, the graph
    and the time strip, from the command encoder to the submit. On the image stage and the labeling canvas it is the
    stage's one render pass, the picture and every layer over it recording their draws, to its submit. Readings taken
    while pixi drew the labels (before ADR 0046) carried pixi's own render here, and before the stage drew its picture
    itself (#65) pixi's render alone: readings from those times and from now are not the same span.
  - **GPU**: the render passes' own begin and end timestamps, where the adapter offers `timestamp-query`. The atlas,
    the graph, the time strip and the image stage draw one pass a frame, which carries them (the stage's holds the
    picture and the labels over it). A still's mipmaps, made by TypeGPU's helper, are in no sample. It is sampled on the frames whose passes carried the writes:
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
- **Rebuilt**: how many of the frames the canvas built its geometry again for: a time strip's rows packed again as instances (the few
  instances that stand for what a view shows too narrow to draw are that view's upload, not a rebuild), every
  shape of the annotation layer. Shown only on a canvas that counts them (the time strip, the labeling canvas). A frame that only moves what the canvas holds is not one: a playing video draws a
  frame of the picture and a frame of the strip for each frame it presents, and rebuilds the strip for none of them
  (its playhead is one uniform, 16 bytes a frame); the annotation layer is rebuilt on a frame only while a track's
  box moves with the playhead.
- **Distribution**: the median, the 95th and 99th percentile and the maximum over the last 240 frames (about four
  seconds at 60 a second), nearest-rank, so each is a frame that really took that long, with how many of them were over
  16.7 ms and over 33.3 ms. Calls and bytes a frame are given as a count, a total, the median, the 95th percentile and
  the maximum.
- **Drawn and draw calls**: counted by each canvas. The atlas gives points, pictures and its draw calls. The
  graph gives nodes, edges and draw calls. The time strip gives the instances it drew (of the rows, only the stretches its view can show) and its draw calls (the waveform's quad, a call for each such stretch, the view's own). The image stage's picture
  is one draw call a frame, and each layer of shapes over it gives its own: its base and delta records, its links and
  track stretches, its mask atlas's size and its draw calls, with the shapes past the culling by kind and their polygon
  vertices. The stage gives no draw-call count of its own.
- **Masks** (#67, `frontend/packages/image/src/labels/masks.ts`): every brush mask of an item is drawn from one mask
  atlas, pages of 2048 × 2048 texels at one byte a texel (4 MiB a page), the layers of one texture array, in one draw
  call. The masks within reach of the view (the view and a quarter of its size beyond each edge) are placed on the pages
  at once and painted from their run lengths by a worker (`mask-paint.ts`), which answers with the texels of at most
  two rectangles a page; the next frame uploads each with one `writeTexture`. The 5,000-annotation stress item's 748
  masks of 48 × 48 are one page and one upload. A pan does nothing for the masks while none waits. Past the budget (256
  MiB, 64 pages) a new page is made by releasing a whole page that holds no mask within the band (the view and a whole
  view beyond each edge), the least recently within it first; where every page holds one, the atlas grows past the
  budget. A mask is kept by its shape, not its row: a table read again keeps each mask a row holds the same, so drawing a
  shape paints none again. The readout gives `masks drawn` (their records), `masks waiting` (not on a page),
  `masks being painted`, `mask pages`, `mask budget MiB`, `mask atlas MiB` (the texture array's bytes), `masks painted`
  and `masks painted again` (a shape painted before, by its id).
- **Picks**: the labeling canvas finds the shapes under the pointer through a spatial index over the rows' boxes
  (`frontend/packages/image/src/labels/shape-index.ts`). The readout gives `picks`, how many the layer was asked since it
  was made (a hover asks one a pointer move, a click one), and `picks ms`, their time in all, each pick timed by
  `performance.now()` around it. A page that is not cross-origin isolated reads that clock in steps of 100 µs, with
  jitter, so one pick (a few microseconds) mostly reads 0 and now and then one step; their sum over many picks is the
  estimate, not any one of them. A pick in the app runs between renders, so it meets cold caches; `pick-benchmark-p5000`
  times the same code with nothing between the picks. The budget for 1,000 picks at 5,000 rows is 2 ms in the
  benchmark and 15 ms in the app (owner, 2026-12-05). The benchmark is judged on its warm rounds, the third to the
  fifth: the first round is the page's first pick, with cold caches, and the app reading covers picks as people make
  them (owner, 2026-12-05).
- **The atlas's pictures** (#45, `frontend/packages/atlas/src/atlas-thumbs.ts`): with the pictures switch on, the atlas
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
  painted or waits for its upload, and the frame that drew the last of them is submitted) and `settled` (the GPU
  reported that frame finished). The base's polygon fills are cut in a task of their own after the first frame
  (`Scene.cutFills`), so the first frame draws the outlines alone and `fills ready` is the later frame that draws the
  fills (on the 2026-12-13 readings, `docs/perf-baselines/2026-12-13-typegpu-labels/open-p5000.json`: first frame
  10.6 to 52.2 ms, fills 36 to 133 ms). An **edit** runs from a pointer-up on the labeling canvas (the event's own time)
  to the submission of the frame that rebuilt the shapes for what that release changed, and carries that frame's
  prepare, upload (milliseconds, calls, bytes) and encode. The change must be made while the release is handled (its
  handler and the reactive update it starts); a rebuild for any other cause, however soon after (a key, a reload, a
  playhead moving a track's box, a moved view), is not an edit. Each span is also a
  User Timing measure (`workbench.open: <mark>`, `workbench.edit`), so a DevTools trace shows it on its Timings track.
- **Work done off the frame** (`offFrame`), each kind with a count and the distribution of how long one took from its
  start to its result: `imageDecodes` (`createImageBitmap` of a picture, an atlas picture),
  `tileFetches` (an atlas picture's download) and `workerJobs` (a batch of brush masks painted by the mask worker).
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
  `loadLayer` (`ImageViewer.svelte`) calling pixi's plugin's `sync` (`ArrowDataPlugin.ts`, which `AnnotationLayer.ts` replaced in #66), about half of it the masks'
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

When the atlas, the graph and the time strip moved from a device each onto the app's one device (`frontend/packages/gpu/src/core`), with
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
(`frontend/packages/image/src/labels`), both sides were read on the same machine on 2026-12-05 with the same gestures, on the NVIDIA GB10 in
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

## Brush masks on the workbench's own renderer (#67)

Taken 2026-12-12 on the working tree over `ee6001e7` (with #66 and #84; the rows marked "now" with #85 and this row's
follow-up), the production build on the local stack, in headless Chromium over ANGLE and Vulkan on the machine's NVIDIA GB10, 1600 × 1000, device pixel ratio 1, on the item of
5,000 shapes and 748 masks of 48 × 48 (`make perf-readings`, five openings).

| Reading | Value |
| --- | --- |
| The masks' GPU memory, uploads and draws at the opening | one page, 4 MiB; 1 `writeTexture`; 1 draw (the browser suite gates the uploads at 2, the bytes at 4 MiB and the draw at one) |
| The masks painted | the worker's first message 26 ms after the label table's bytes arrived (a trace), one job for all 748 |
| Masks ready, five openings | before the annotation list drew only its view: 289, 292, 300, 306, 404 ms, the masks waiting for the main thread, the opening's task running 238–246 ms (the canvas's read and first frame to 54 ms, `controller.rows` projecting 5,000 rows 50 ms, reached through `_pushLinksToCanvas`, then Svelte creating the annotation list's 5,000 entries, `AnnotationList.svelte`, about 130 ms with garbage collection), then 112 ms and 38 ms of style and layout for that list. Now (the list drawing the entries in its view, the rows projected once and incrementally, the opening split into tasks): **35, 35, 36, 61, 63 ms**; first frame submitted 10, 11, 11, 18, 18 ms; fills ready with the masks |
| Open, 500 shapes (74 masks), five openings | first frame submitted 3, 3, 6, 6, 16 ms; fills and masks ready 12, 15, 19, 21, 54 ms (the page's first opening the slowest); its longest task 20.9 ms, the panels taking the rows |
| The opening's main-thread tasks, 5,000 shapes, the first opening of a page (a trace, `PERF_TRACE=1`) | from the table's bytes: 9.0 ms (the IPC read and the columns), 9.0 ms (the first frame: packing and recording), 18.9 ms (the panels taking the rows: the rows projected, 8.2 ms of it, the list's view and the counts), 6.4 ms, 15.2 ms (the base's fills, 9.1 ms of earcut, and the pick index, 3.6 ms): none over 25 ms. Before the table, the page's own start holds two tasks over 25 ms that this row does not change: 53 ms (the app's shell, its sidebar and gsap) and 30 ms (the canvas page mounting) |
| The pan, 300 steps 40 ms apart, its 240 frames all the pan's | frame CPU median 0.4, 95th percentile 0.5, 99th 0.6, most 0.7: prepare most 0.2, uploads none past 0.1, encode median 0.3, 99th 0.5; one stall, the opening's |
| One new shape, ten | before: pointer-up to the frame submitted 75 to 139 ms, `onPointerUp` 78 to 109 ms and the class picker's `pointerdown` 73 to 75 ms, which re-projected `controller.rows` and updated the list. Now **13.7 to 15.6 ms**: the appended row projected alone (the browser suite holds it to its own rows), the list drawing its view |
| A drag-end edit, ten | 13.7 to 15.3 ms to the frame submitted, its frame under 1 ms |

How the pan is read alone: a reading's distributions are over the last 240 frames of each kind (`WINDOW`), so the pan
case takes more steps than that (`PERF_PAN_STEPS`, 300), fails when the pan drew fewer frames than the window, and writes
how many it drew (`panFrames`). The opening's frames are then outside the window.

## The labels on TypeGPU, beside the pixi baseline (#69)

Taken 2026-12-13 on the working tree over `f0c5f259` with pixi gone (#66, #84, #67, #85, #68, #71 and #69, ADR 0046), the production build on the
local stack, in headless Chromium 160 over ANGLE and Vulkan on the machine's NVIDIA GB10, 1600 × 1000, device pixel
ratio 1, on the stress items (`make perf-readings`; the 1,000-track case from `frontend/app/perf/films.ts`). The
machine was shared: its one-minute load was 5 to 8 while the cases ran. The readings are in
`docs/perf-baselines/2026-12-13-typegpu-labels/`, beside #62's in `docs/perf-baselines/2026-12-05-pixi/`;
milliseconds, the median with the range in brackets.

| Case | On pixi (#62) | Now |
| --- | --- | --- |
| Open, 500 shapes (74 masks), 5 runs: settled | 215 (204–252) | 25.2 (14.7–49.2), the first frame submitted at 5.3 (2.9–32.3); the page's first opening the slowest |
| Open, 5,000 shapes (748 masks), 5 runs: first frame / settled | 84 (76–118) / 651 (598–702) | 16.4 (10.6–52.2) / 58.6 (42.0–141.1); 8 uploads an opening, 7.7 MB with the masks' one page |
| One drag-end edit at 5,000 shapes, 10 edits: pointer-up to frame submitted | 17 (15–31), 6.97 MB uploaded | 14.5 (13.7–15.2) |
| One new shape at 5,000 shapes, 10 shapes | 58 (52–97), each setting off 748 mask decodes | 14.8 (14.3–15.6), no mask painted again |
| Drag moves at 5,000 shapes, 300 moves 40 ms apart, 240 frames all the drag's (#68; no pixi reading) | – | frame CPU median 0.2, 95th percentile 0.3, 99th 0.3, most 0.4; one write a frame of 324 bytes (the editor's draft); GPU 0.23 a frame |
| Pan at 5,000 shapes, 300 steps 40 ms apart, 240 frames all the pan's | 40 steps 100 ms apart, the window holding the opening's frames too: frame CPU median 1.0, 95th percentile 16.3 | frame CPU median 0.3, 95th percentile 0.4, **99th 0.5**, most 0.6; prepare most 0.3; one 32-byte write a frame (the view's uniform); wait median 5.5, 99th 7.2; no stall |
| Picks at 5,000 shapes, 1,000 pointer moves, twice | – | 14.4 and 11.9 ms a sweep of 1,000; the index alone 1.3 to 3.6 ms for 1,000 picks |
| Video with 20 tracks, played to its end (6 s, the stack's stress video) | picture and labels CPU median 1.3, 95th percentile 2.3, most 11.7 | CPU median 0.3, 95th percentile 0.6, 99th 1.2, most 3.7; the frame's copy its only large upload |
| `hd.mp4` with 20 tracks of 30 keyframes, played once (149 frames) | – | CPU median 0.2, 95th percentile 0.8, 99th 0.9, most 1.0; no storage buffer written while it played |
| `hd.mp4` with 1,000 tracks of 100 keyframes (100,000 rows) | – | CPU median 0.2, 95th percentile 0.7, 99th 0.7, most 0.8; no storage buffer written while it played, none skipped |
| Atlas and graph, demo corpus, pan then zoom | (#63's table above) | atlas CPU median 0.2, 99th 1.2; graph 0.2, 99th 1.4 |

The pan's CPU budget, 0.5 ms at the 99th percentile (#66), is met in this reading: the frame's work is the view's
uniform and one pass, so what is left is the encoder and the submit (encode 99th 0.4). The readout's samples
come in tenths of a millisecond (the page's `performance.now()`), so 0.5 and 0.6 are one tick apart; an earlier walk
on a more loaded machine read 0.7. The playback budget, 1 ms at the 99th percentile, holds at
1,000 tracks of 100 keyframes: a frame writes the playhead's uniform, and no storage buffer (`storageWrites` 0). `recording-3h` gave no reading
this time (its NOTE says why); the next section has it.

## Every case again, and the 20000 × 14000 sheet (#156, #73)

Taken 2026-12-22 on the app of `6a8a8594`: its production build on the local stack, headless
Chromium 160 over ANGLE and Vulkan on the machine's NVIDIA GB10, 1600 × 1000, device pixel ratio 1, each case alone and
three times, under a one-minute load of 6. The build right after pixi left (`2d2c86f4`) was read again in the same hours
by the same gestures: the fairest comparison. The readings are in `docs/perf-baselines/2026-12-22-current/`.
Milliseconds, the median with the range in brackets; both baselines rest on one run; CPU is a frame's median ·
99th percentile · most. **Shown a second** is what the canvas drew over a gesture held without a stop, and the refreshes
it missed. Headless Chromium paces itself at 60 a second, so 60 is the most it can say; a film's are its own frames, of
30 a second: 15, 30 and 60 are all of them (the video with 20 tracks has 25).

| Case | On pixi, 5 Dec | Right after pixi, 13 Dec | That build, read today | Now | Shown a second; missed | Now against right after pixi |
|---|---|---|---|---|---|---|
| Open, 500 labels: first frame / settled | 14.1 (12–42) / 215 (204–252) | 5.3 (2.9–32) / 25.2 (14.7–49) | 5 (2.6–26.4) / 26.7 (14.7–46) | 5.4 (2.4–24.5) / 26.9 (15.3–48) | – | the same |
| Open, 5,000 labels: first frame / settled | 84 (76–118) / 651 (598–702) | 16.4 (10.6–52) / 59 (42–141) | 12 (10.3–24.2) / 45 (40–94) | 14.3 (10.1–17.5) / 64 (43–79) | – | the same |
| A drag's end at 5,000, to the frame submitted | 17.4 (14.9–31) | 14.5 (13.7–15.2) | 14.1 (12.7–15.8) | 14.4 (13.5–15.4) | – | the same |
| A new shape at 5,000, to the frame submitted | 58 (52–97) | 14.8 (14.3–15.6) | 14.5 (13.5–27.2) | 14.9 (14–28.2) | – | the same |
| Drag moves at 5,000: CPU | – | 0.2 · 0.3 · 0.4 | 0.2 · 0.3 (0.3–0.4) · 0.4 (0.3–0.4) | 0.2 · 0.3 · 0.4 | – | the same |
| Pan at 5,000: CPU | 1.0 · 142 · 142, its opening's frames too | 0.3 · 0.5 · 0.6 | 0.3 · 0.5 (0.4–0.5) · 0.5 (0.4–0.7) | 0.3 · 0.5 (0.5–0.6) · 0.5 (0.5–0.6) | 60.0 (58.6–60.0); 0 (0–7) of 300 | the same |
| 1,000 picks at 5,000, twice | – | 14.4 and 11.9 | 11.4 (9.8–11.5) and 8.6 (7.3–8.7) | 9.5 (9.3–11.7) and 7.4 (5.9–11.5) | – | the same |
| The video with 20 tracks played: CPU of the picture | 1.3 · 9.2 · 11.7 | 0.3 · 1.2 · 3.7 | 0.3 (0.2–0.3) · 2.0 (0.8–2.3) · 2.7 (2.3–4.0) | 0.3 · 1.5 (1.1–2.0) · 3.5 (2.5–4.8) | 24.8; 0 of 149 | the same |
| A film of 320 × 180 at 0.5, 1 and 2×: drawn / skipped in 3 s | – | 43 / 0 · 86 / 0 · 171 / 2 | 43 / 0 · 86 (86–87) / 0 · 171 (169–171) / 3 (1–3) | 43 / 0 · 86 / 0 · 171 (168–171) / 2 (1–6) | 14.9 (14.9–15.0) · 29.6 (29.5–29.6) · 58.5 (57.4–58.8) | the same |
| A film of 1920 × 1080 at 0.5, 1 and 2×: drawn / skipped in 3 s | – | – | 43 / 0 · 87 / 0 · 162 (156–168) / 7 (1–13) | 43 / 0 · 87 / 0 · 169 (167–169) / 0 (0–2) | 14.9 (14.9–15.0) · 29.6 (29.6–29.7) · 59.7 (59.3–60.0) | the same |
| A film of 3840 × 2160 at 0.5, 1 and 2×: drawn / skipped in 3 s | – | – | 43 / 0 · 86 (86–87) / 0 · 149 (148–152) / 15 (13–16) | 43 / 0 · 86 (86–87) / 0 · 149 (146–150) / 15 (12–18) | 14.9 (14.8–14.9) · 29.6 (29.5–29.7) · 52.9 (52.1–53.6) | the same |
| `hd.mp4` with 20 tracks of 30 keyframes: CPU | – | 0.2 · 0.9 · 1.0 | 0.2 (0.2–0.3) · 0.9 (0.8–1.0) · 1.0 (0.9–1.0) | 0.2 (0.2–0.3) · 0.9 (0.8–0.9) · 2.1 (0.9–2.7) | – | the same |
| `hd.mp4` with 1,000 tracks of 100: CPU | – | 0.2 · 0.7 · 0.8 | 0.2 · 0.8 (0.8–0.9) · 0.9 (0.8–1.0) | 0.2 · 0.9 (0.8–0.9) · 0.9 (0.8–1.0) | – | the same |
| A step of a frame, inside the ring / cold, 95th | – | 0.3 / 12 | 0.4 / 8.3 (7.4–12.2) | 0.4 / 9.2 (9–11.2) | – | the same |
| Atlas, 11 points: CPU | – | 0.2 · 1.2 · 1.2 | `7c05fd63`: 0.2 · 1.2 (1.1–1.5) · 1.2 (1.1–1.5) | 0.5 · 3.9 (3.9–4.0) · 3.9 (3.9–4.0) | 59.7; 3 of 600 | **slower** since `9c4528e1` |
| Atlas, 1,000,000 points: CPU | – | – | `7c05fd63`: 0.2 · 7.9 (7.2–11.4) · 7.9 (7.2–11.4) | 0.7 · 11.7 (11.6–12.2) · 11.7 (11.6–12.2) | 59.6 (59.1–59.7); 4 (3–9) of 600 | **slower** since `9c4528e1` |
| Graph, 120 nodes: CPU | – | 0.2 · 1.4 · 1.4 | 0.2 · 1.2 (1.1–1.3) · 1.2 (1.1–1.3) | 1.1 (1.1–1.2) · 11.5 (11.4–13.2) · 11.5 (11.4–13.2) | 59.7 (59.6–59.7); 3 (3–4) of 600 | **slower** since `9c4528e1` |
| Spectrogram of three hours scrolled, every tile held: CPU | – | – | – | 0.2 (0.2–0.3) · 0.5 (0.4–0.5) · 0.5 (0.4–0.9) | 59.8 (57.4–59.8); 1 (1–13) of 300 | – |
| Spectrogram of three hours scrolled, tiles arriving: CPU | – | – | – | 0.3 (0.2–0.3) · 0.5 · 0.6 | 59.8 (58.2–59.8); 1 (1–9) of 300 | – |
| The sheet without labels: picture drawn / settled, seconds | – | – | – | 5.4 (5.3–5.5) / 5.6 (5.5–5.8) | – | not read then |
| The sheet without labels panned: CPU | – | – | – | 0.3 · 0.5 (0.4–0.5) · 0.5 (0.5–0.7) | 60.0; 0 of 300 | not read then |
| The sheet without labels zoomed to its full size and back: CPU | – | – | – | 0.2 (0.2–0.3) · 0.4 · 0.5 (0.5–0.6) | 59.9 (59.2–60.0); 2 (0–8) of 600 | not read then |
| The sheet without labels panned at full size: CPU | – | – | – | 0.2 · 0.3 (0.3–0.4) · 0.4 (0.3–0.4) | 60.0; 0 of 300 | not read then |
| The sheet with 10,000 labels: picture drawn / settled, seconds | – | – | 5.3 (5.2–5.6) / 5.7 (5.6–6.0) | 5.4 (5.3–5.6) / 5.8 (5.6–6.0) | – | the same |
| The sheet with 10,000 labels panned: CPU | – | – | 0.3 (0.2–0.3) · 0.4 (0.4–0.5) · 0.5 (0.4–0.6) | 0.3 · 0.5 · 0.6 (0.5–0.8) | 60.0; 0 of 300 | the same |
| The sheet with 10,000 labels zoomed to its full size and back: CPU | – | – | 0.2 · 0.3 (0.3–0.4) · 0.4 | 0.2 (0.2–0.3) · 0.4 · 0.5 | 59.6 (59.0–59.9); 4 (1–10) of 600 | the same |
| The sheet with 10,000 labels panned at full size: CPU | – | – | 0.2 · 0.4 (0.3–0.4) · 0.5 (0.3–0.5) | 0.2 (0.2–0.3) · 0.4 (0.3–0.4) · 0.4 (0.3–0.5) | 60.0 (55.0–60.0); 0 (0–25) of 300 | the same |
| The sheet: a drag's end, to the frame submitted | – | – | 13.7 (2.8–15.2) | 14.2 (1.6–15.1) | – | the same |
| The sheet: a new shape, to the frame submitted | – | – | – | 15.3 (13–799) | – | not read then |
| The sheet: 1,000 picks, twice | – | – | – | 13.6 (13.6–15.5) and 11 (9.9–13.4) | – | not read then |

**Labels, pictures, edits and films cost what they did right after pixi left**, a fraction of what they cost on it. At 2×
a 4K film skips one frame in eleven: the browser decodes it in software here, at about the 60 a second it needs.

**The graph and the atlas cost more, since `9c4528e1`**, which writes their names on the GPU: a frame that moves the view
lays out every name again (`LabelPlacer`) and uploads the list anew, 9,696 bytes on the graph where it wrote 48. The most
a frame costs is the one that first shows a name, which it rasterises. Both still show about 60 a second.

**As a package (#164) the graph costs a frame what it did.** Built before and after the move and read in turn, three times
each, on 26 December: 1.0 (0.9–1.2) then 1.1 (1.0–1.2) ms at the median, 1.9 (1.8–2.3) then 2.0 (2.0–2.2) at the 95th
percentile, and 0.7 (0.6–0.7) then 0.7 (0.7–0.8) over a view held in motion, which showed 59.8 a second both ways but for
one reading after it (58.5, 15 refreshes missed of 600). The most is the one frame that first writes its names: 22.8
(21.6–27) then 22.6 (22.2–49) ms.

**On the sheet the picture gives way first, not its labels.** Its bytes arrive after 0.6 s and it is drawn after 5.4: 3.8
of them its decode in a worker, the rest its way to the GPU in bands of 32 MiB, each a task of its own. The labels are
asked for only then, and all 10,000 stand with their fills and masks 0.2 s after their bytes; their one long task is the
frame that sends every mask at once (97 MB, 70 to 94 ms, once 279). With them a frame costs the GPU 0.5 ms in place of
0.04. The tab holds 1.0 GB, 3.3 while the picture is decoded, and the GPU 1.3 by its driver's count. A server's tile
pyramid would buy the opening, that memory and the picture's own full size (it is drawn at 16384 × 11468), and no frame.

**The sheet read before and after the viewer became a package (#165).** The build before the move and the one after, read in
turn on 26 December, three times each (the median of the three, their range in brackets). The picture is drawn after 5.4
(5.3–5.5) then 5.4 (5.3–5.4) s and all settled after 5.9 (5.7–5.9) then 5.8 (5.7–5.8). A frame of a pan or a zoom is 0.2 to
0.3 ms at the median and 0.3 to 0.4 at the 95th percentile on both, at 60 a second. A drag's end is 14.5 (14.5–14.6) then
14.6 (14.1–14.7) ms. A new shape read 1.4 ms later at the median, 16.8 (15.2–17.1) then 18.2 (16.9–18.4). The first sweep of
1,000 picks read 17 (16–18.1) then 17.4 (16.3–19.9) ms, the second 2.4 ms more at the median, 13.1 (12.7–14.4) then 15.5
(10.4–16.5). Three readings do not tell those two differences from noise. Both builds read above the table's rows for a new
shape (15.3) and for picks (13.6 and 11). In some openings the host's graphics driver refused the browser a device; the
cases that timed out, of either build, were taken again.

**The sheet opened with its picture made smaller at medium quality.** A picture past the device's texture limit is made
smaller as it is decoded. On 28 December, at 3e2ec09b, three openings each, the same sheet and the same build but for that
one word: at `high` it was drawn after 4.80 to 4.90 s and settled after 5.60 to 5.97, at `medium` after 2.74 to 2.82 and
3.64 to 3.91 (at two device pixels a CSS pixel 4.66 to 4.68 then 2.72 to 2.77). The canvas differs by 0.013 of 255 on
average zoomed in, by 8 at its most, in under 1% of its pixels.

**Two acts on the atlas of a million points**, read the same day, three times each, by the longest event the browser
reports. Coloured by a column of 1,000 values it answers after 264 to 280 ms, 400 before the rows of its legend out of
sight were left unlaid; a lasso of 96 corners after 208 to 216, 304 to 328 before a point outside the lasso's own box was
passed over. A frame of a held pan or zoom there is 0.4 ms of CPU and 0.8 of the GPU, at 60 a second.

**The time line read before and after it became a package (#166).** The build before the move and the one after, read in turn
on 26 December, three times each under a load of 4 to 6 (the median of the three, their range in brackets). A frame of the
three-hour recording's strip while it plays is 0.2 ms of CPU at the median and 0.3 at the 95th percentile on both, at 60 a
second. Zoomed and scrolled, a frame is 0.3 (0.3–0.4) then 0.4 (0.3–0.4) ms at the median and 1.1 (1.1–1.2) then 1.1 (1.1–1.3)
at the 95th, and scrolled under its spectrogram 0.3 and 0.4 on both. The strip under the playing video with 20 tracks takes
0.2 at the median, 0.3 (0.3–0.4) then 0.4 (0.3–0.4) at the 95th; the picture over it 0.3 and 0.7 on both. No frame was missed
or held the page for over 16 ms, and a frame writes the same bytes: 16 playing, 548 scrolled. The recording's first frame is
drawn 127 (106–138) then 118 (105–143) ms after its waveform's bytes.

**Whoever labels the sheet waits for the page beside the canvas**: the strip of claimed items shows its whole picture in a
tile of 81 × 81, which the browser decodes again each time the page repaints there (as read then; since #98 the tile
loads the page's thumbnail, 800 × 560 and 8 KB, and this has not been read again). A box let go of is answered,
its class picker on screen, after 784 (752–1,624) ms, where a page of 5,000 labels answers after 24 (16–48). A pan at
full size shows 39 (35–48) frames a second, halting for 0.75 s at a time, and the tab holds 1.3 GB, 4.8 at its most.

**The spectrogram of three hours (#73)** keeps its bounds (`docs/design/renderer.md` § 6.2). With its tiles held a frame
uploads no tile and no other texture: it writes two uniforms, 553 bytes. The tile textures hold 25.2 MB. While tiles
arrive, five of 393,216 bytes in five seconds, each is written in at most 0.3 ms. The case serves them itself, so this is
the browser's lane and not the viewer's build of a tile.

To take them again: `make perf-readings`, on a stack with the stress items. `PERF_COMMIT` and `PERF_BASE` name another
build and where it is served over the same stack; `PERF_CORPUS=scale~m1` is the atlas of a million points, on a stack
that declares the catalog of `scripts/readings/seed_scale_corpus.py`; `PERF_FILMS` is the folder `scripts/test_films.py --sized`
writes the 1080p and the 4K film into.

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

## The data path at scale (#92)

Every reading above was taken on the demo corpus or on tv2~ (10 to 145,175 rows). The data path is read at 1 and 10
million rows by `make scale-readings`, on synthetic datasets every run writes the same:

1. `scripts/readings/seed_scale_corpus.py` (`seed`, run by the reading; `python -m scripts.readings.seed_scale_corpus <root>` alone)
   writes, with pylance through a lance-namespace directory catalog at `<root>/scale`, the datasets `<root>` lacks: a
   marker each under `<root>/.seeded.d` names the generator's version (a digest of its sizes, constants, descriptor and
   first rows), and a dataset whose marker names another is written again. `scale~m1`, 1,000,000 rows in
   one fragment; `scale~m1f`, 1,000,000 rows in 500 fragments (a write and 499 appends of 2,000); `scale~m10`,
   10,000,000 rows in 10. Each is the demo's page corpus in shape (twelve words of text with a full-text index, an
   atlas projection in 60 clusters, a topic, a 32-dimension embedding, a document per 1,000 rows) with no page pictures,
   stamped with a descriptor declaring its atlas, every value drawn from one seeded generator. On the reference machine
   m1 is written in 2 s, m1f in 5 s and m10 in 14 s; the catalog holds about 2.6 GB. `make scale-readings` writes it
   at `SCALE_CATALOG` (`$TMPDIR/workbench-scale-catalog`), never inside the repository.
2. `python -m scripts.readings.scale_readings` writes them, then, for each dataset, starts the local stack (`scripts/local-stack.sh`, sign-in
   off, on the loopback) on ports 8800 to 8807 and 9800 (the app's own server, the edge's plus 1000), so it runs beside
   a `make local`, reading only the scale source (`scripts/readings/scale-sources.json`) and with the media image's allocator
   settings (`MALLOC_ARENA_MAX=8` and the rest, `.docker/media.dockerfile`), which the local stack alone does not set
   (`scripts/readings/scale_stack.py`: the stack inherits none of the shell's `WORKBENCH_*`, store, allocator or seeding
   settings). The stack keeps its database under `<root>/stack-state` and its logs under `<root>/logs`. It takes three
   readings, each on a stack of its own, and stops it; SIGTERM and SIGHUP stop it as Ctrl-C does. A case begins only
   while the one-minute load is under 6 (`--max-load`), and says the load before and after.

Before you run it: Linux (the reading reads the services' memory from `/proc` and their processes with `ss`),
Playwright's Chromium (`bunx playwright install chromium` in `frontend/app`) and a GPU for the browser phase, and free
disk under `SCALE_CATALOG`: about 2.6 GB for the disk's datasets and as much again under `<catalog>/s3` for the object
store's. On the reference machine a whole run on the disk takes about 15 minutes, the object store about 25 minutes
at 0 ms and an hour and a half at 20 ms (most of it m1f's memory case, its sorts 12 s a page there), plus whatever the
load rule waits. The port
check runs first, before anything is installed or built, on the standard library alone (`uv run --isolated --no-project
python -m scripts.readings.scale_stack`).

| Case | What it reads |
|---|---|
| `server-atlas-scale_<d>-cold`, `-warm` | the atlas's chunk list on a stack that has answered nothing (`-cold`), 5 repeats and a revalidation (304); its sample, first and 3 repeats, where the space is past what a page reads whole; every chunk, 8 at a time as the page asks them, twice; the viewer's memory (resident and peak, `/proc`) after each; then all of it again on the same stack (`-warm`) |
| `server-table-scale_<d>-cold`, `-warm` | each read once and twice again, after the cold atlas and again after the warm one: a page, a page at offset 100,000, one past the deepest (refused 422), sorted by a number and by the text, full-text pages of one and of two words (the words are the table's own), the documents, and the search service's full-text search |
| `server-readers-scale_<d>` | pages at random offsets, full-text pages of two random words and pages sorted by a number, by 1, 8, 32 and 64 readers at once (30 requests alone, 12 a reader else): requests a second, p50, p95, the statuses, the viewer's memory |
| `server-memory-scale_<d>` | on a new stack: 4 × 25 pages sorted by a number, 3 × 25 sorted by the text, 3 × 100 sorted by a number by 4 readers, the viewer's memory after each round |
| `browser-atlas-scale_<d>-cold`, `-warm` | on a new stack, the atlas maximized in Chromium on the machine's GPU (`frontend/app/perf/scale.ts`, `perf/scale.config.ts`), each its own run, first against the stack that has answered nothing, then again: when the status bar first counts points and counts them all, each answer of the atlas's door, what the page said if it gave up, the heap, the page's store against its 256 MiB (`pageStore`), every long frame from the atlas's request on, and the atlas's frames over 10 wheel steps in, a 20-step pan away and back and 10 out, with the chunks asked at each step and whether the browser's cache answered them; a sampled space is settled once its count stands still for 2 s. A run that fails is named at the end and the reading exits 1 |

Each case is one JSON under `perf-readings/<commit>[-dirty]/scale/` (or `SCALE_OUT`), naming the commit, the machine,
pylance, the allocator settings, the load and the store it read (`store`). On the object store the case names
end `-s3-<delay>ms`. `SCALE_DATASETS=m1,m1f` and `SCALE_PHASES=server` narrow a run. Like every reading here, it is
recorded and compared by a person, and no gate reads it.

The baseline a later row compares against is `docs/perf-baselines/2026-12-07-scale/after-90s-fix/`, the tree this
row's commit carries, taken with one command (the folder is named for what it is, since the commit's sha does not exist
when it is read; each JSON names the working commit it was read at, `e4ac0da2`):

    make scale-readings SCALE_STORE=disk,s3 SCALE_RUNS=2 \
        SCALE_OUT=docs/perf-baselines/2026-12-07-scale/after-90s-fix

`SCALE_RUNS=2` writes `run-1/` and `run-2/`. **The baseline is ONE run, `run-1/`**: the machine is shared with a project
that has priority, and a whole run on both stores took over two hours of reading under the load rule (the object store
at 20 ms an hour and a half of it). The second run is NOT MEASURED 11 in `NOTE.txt`. The spread a second run is
expected within is the one stated from the pair of runs at `a9cff98a` (`NOTE.txt` § THE SPREAD), whose cold chunk lists
differed by 5 to 6 %; the code between them and this one changes nothing the atlas door reads. A later row taking its
own baseline writes it into a folder of its own named for what it reads.

### After #93: the atlas at 10 million points

`docs/perf-baselines/2026-12-07-scale/after-93-atlas/` holds the readings of #93 (`docs/design/data-path.md` §8.3 and
§8.9: the manifest planned from fragment metadata and zone maps with no row read, a sample first past 1,048,576 points,
detail for the view, chunks let go once copied, nothing that holds a frame). Every JSON names `9fe599c1-dirty` (the row's
tree, uncommitted); `NOTE.txt` says which code each folder read. `red-before-93/`: the server's atlas case of m10 on
main's viewer files, the defect. `run-1/`: the row's first pass, whose chunks and frames the second pass fixed (below).
`run-2/`: the row's second pass, on the disk. `run-3/`: the browser cases of m10 and m1 retaken after the review
round (the detail arena cut into slots, what is hidden and selected carried by label and identity key, the sample read
at its manifest's version), with the page opened again after the exploring. `s3/`: m10 and m1f on RustFS behind 0 and 20 ms, on a copy of the
corpus's store. `zone-maps/`: m10 with ZONEMAP indices on its projection's x and y, beside the same code without.
Milliseconds unless named; the baseline is `after-90s-fix/run-1/`.

| Reading | baseline m1 | #93 m1 | baseline m1f | #93 m1f | baseline m10 | #93 m10 |
|---|---|---|---|---|---|---|
| Chunk list, first read after a start | 938 | 55 | 2,072 | 69 | 9,229 (9,627 in `red-before-93/`) | 59 |
| Chunk list, revalidated (304) | 8.3 | 0.9 | 23.7 | 1.5 | 35.6 | 2.3 |
| Sample, first read; repeat | — | — | — | — | — | 95; 3.5 to 4.2 (1.3 MB, 20,000 points) |
| Every chunk, 8 at a time, after a start (s; p50) | 0.07; 14.5 | 0.17; 37.6 (`run-1/`: 1.16; 300) | 0.80; 12.6 | 1.77; 27.6 | 11.2; 291 | 1.48; 37.6 |
| Browser after a start: the atlas asked, first point, all points | —, 2,065, 3,659 | 840, 1,178, 1,697 | —, 2,852, 5,373 | 766, 1,150, 2,906 | gave up at 8 s | 828, 1,036, sample (never all) |
| Browser, server warm: the same | —, 897, 2,507 | 665, 800 (1,081 in a second run), 1,640 | —, 943, 3,476 | 981, 1,331, 2,766 | —, 3,525, 59,060 | 662, 745, sample |
| The page's store after the load; after exploring (MB of 256 MiB) | 89; 89 | 89; 89 | 90; 90 | 90; 90 | 891 (warm) | 14; 22 |
| The page's heap after the load; held once collected (MB) | 160 to 310 | 191 to 194; 46 | 240 | 241 to 279; 50 | 2,200 | 39; 22 |
| Frames over 100 ms from the atlas's request, cold / warm (the longest) | — | 4 (159) / 4 (172) | — | 9 (160) / 7 (214) | up to 1.1 s | 0 (58) / 0 (86), and none exploring (96 / 92) |
| The viewer's peak over the sorted rounds (MB) | 392 | 384 | 360 | 352 | 406 | 397 |

What it shows:

- **The chunk list reads no row**: 59 ms at 10M after a start, 2.3 ms revalidated, against 9.2 to 9.6 s, which built
  every chunk to know its box.
- **A chunk is one range of one fragment again.** In `run-1/` every chunk of m1 took 1.16 s after a start (300 ms each,
  8 at a time). Measured in-process on one chunk of 32,768 rows: the read 1.6 to 1.9 ms, the encoding 22 to 31 ms, of
  which nearly all was labelling each doc by its first row's title through a Python string a row (`to_pylist` of the doc
  and title columns); 8 requests at a time held the GIL in turn. Labelled from the dictionary's codes
  (`viewer.services.points._doc_labels`), a chunk builds in 4 to 5 ms, and every chunk of m1 in 0.17 s.
- **10M opens, and clause 3 depends on where it is counted from** (the owner's call; the coordinator recommends from the
  atlas's ask). Counted from the page's request for the atlas's manifest, first points come in 208 ms cold and 83 ms
  warm (`run-3/`: 219 and 88), under 1 s. Counted from the navigation, they come in 1,036 ms cold and 745 ms warm
  (`run-3/`: 1,011 and 725): the cold case is past 1 s, because the app's boot, sign-in, the dataset and the status come
  first (the boot bullet below). The page shows 150,808 points (the sample's 20,000, the detail's four chunks in place of their
  sample points), marked a sample of 10,000,000.
- **No frame held while 10M loads or is explored** (clause 6): the longest 58 and 86 ms during the load, 96 and 92 ms over
  ten wheel steps in, a pan away and back and ten out. `run-1/` had one frame of 212 / 147 ms in the load. Its cause, in a
  trace of the unminified build: the app's GPU device was made by the first canvas, and `requestDevice` held the GPU
  process 170 ms (a minimal page on the same machine: 170 ms, while a pipeline of the atlas's own shaders compiled in
  14 to 30 ms), so the frame that drew the first points waited on it; besides it, one task of 112 ms decoded the sample
  and showed the first points, and the chunks landing together from the browser's cache were keyed and written in one
  task of 88 ms (`docs/design/data-path.md` §8.9 says what each became).
- **The boot before the atlas asks** (cold, a traced run of the unminified build, asked at 425 ms): the app's code
  fetched and evaluated to 143 ms; config, sign-in, the dataset and its descriptor one after another to 216 ms; the
  route's components to 305 ms; then the viewer's health and the saved views, and the atlas's status, which the atlas
  waits on (331 to 418 ms, 87 ms: it counted every row of the space to say whether it is built; it now finds one row,
  4 to 6 ms in-process). The minified runs ask at 660 to 980 ms; the trace's runs at 290 to 425 ms.
- **The page's store stays bounded**: 14 MB after the load and 22 MB after exploring, against 891 MB read whole, with no
  eviction (the store's 256 MiB is never reached at 10M).
- **The pan back at 10M revisits released chunks, from the page's store** (`run-3/` `chunksByStep`, `panBack`): the
  arena holds four chunks; the zoom in fetched four more (so the load's four were released), the pan away three more
  (three of those released), and the pan back, over chunks the arena had released, asked the viewer for none: their
  entries were still in the page's store, which had evicted nothing. **What the 10M reading does not show is the
  browser's cache answering a chunk the store let go.** Opened again in the same tab after the exploring (`reopened`,
  the store empty), the page asked 4 chunks at 10M and 31 at 1M, and the browser's cache answered none of them; the
  chunk list was read again with 200, not revalidated with 304. Why was not established: one cause consistent with it
  is that Playwright's test context keeps its HTTP cache in memory, sized far below the 13 to 36 MB these cases read,
  where a person's browser profile keeps a disk cache, but that was not measured. The browser's cache answering a
  chunk with nothing sent to the viewer is proved by the mock suite only (`e2e/webgpu.spec.ts`, "the atlas draws its
  points … keeps its chunks": after a reload, no chunk request reaches the viewer and the manifest is a 304).
- **The heap.** `run-1/`'s 307 MB at m1 was garbage not yet collected: collected (`heapHeld…MB`), the page holds 46 MB at
  m1 and 22 MB at 10M; the baseline's 160 to 310 MB at m1 was read the same uncollected way.
- **Read whole, a million points still has long frames**: each showing (at most every 250 ms) writes every point's colour
  and state to the GPU and recounts the legend (about 150 ms), 4 frames of 159 to 172 ms at m1, 7 to 9 at m1f, against
  frames of 90 to 213 ms in the baseline; every point arrives 0.9 to 2.5 s sooner. Not changed in this row.
- **The object store** (`s3/`, RustFS behind 0 and 20 ms, the code before the status and key-index changes):

  | Reading | baseline m10, 0 / 20 ms | #93 m10, 0 / 20 ms | baseline m1f, 0 / 20 ms | #93 m1f, 0 / 20 ms |
  |---|---|---|---|---|
  | Chunk list after a start; warm; revalidated | 15,638 / 23,523; 10,546 / 21,354; 52 / 201 | 5,202 / 6,126; 47 / 70; 3.8 / 30 | 10,585 / 42,332; 422 / 2,673; 415 / 499 | 5,789 / 6,771; 281 / 319; 292 / 299 |
  | Every chunk, 8 at a time, after a start (s) | 11.3 / 12.9 | 1.87 / 2.73 | 14.5 / 15.7 | 14.8 / 19.8 |
  | Browser after a start: asked, first, all | refused / refused | 5,983, 6,243, sample / 6,942, 7,376, sample | —, 12,076, 30,699 / **never drew** | 7,146, 7,974, 27,201 / 8,116, 8,928, 34,681 |
  | Browser, server warm: asked, first, all | —, 4,592, 61,892 / —, 12,338, 71,110 | 792, 903, sample / 823, 1,003, sample | —, 2,061, 20,701 / refused | 1,048, 1,757, 20,241 / 1,221, 2,034, 23,919 |
  | Frames over 100 ms, cold (the longest) | — | 0 (86) / 0 (82) | — | 79 (182) / 106 (169) |

  The m1f atlas after a start at 20 ms, which never drew in the baseline, now draws its first points at 8.9 s and its
  last at 34.7 s. After a start the first list is 5.2 to 6.8 s on the store, and the page asks the atlas only at 6 to 8 s:
  both wait on the store's first open of the dataset and its tables, which this row does not change. m1f's 500 chunks
  still take 15 to 20 s on the store, a chunk a fragment of 2,000 rows each costing its own reads.
- **Zone maps** (`zone-maps/`, m10 on this row's own copy, indices built in 0.05 s each): every chunk of the manifest has a
  box (310 of 310, none without), and the list is no slower (77 ms after a start, 1.5 ms revalidated, against 90 and
  1.5). First points (229 / 101 ms from the ask, against 180 / 102), the chunks the view wanted at each step (4, 4, 3, 0,
  0) and the bytes read (13.0 MB) are the same: a sampled space ranks the chunks it wants by the sample's points in view,
  and in this corpus a zone of 8,192 rows spans a median 80 % of the extent in x and 84 % in y (a chunk is four zones), so
  the boxes exclude no chunk the sample did not.
- **The demo corpus: clause 8 is not met by these readings.** The reading's stack serves the scale catalog only, and the
  demo's datasets were not read (NOTE.txt, NOT MEASURED 14); the clause waits on the coordinator's live read-back.
- **After the review round** (`run-3/`, m10 and m1, the page opened again after the exploring): m10 first points 219 /
  88 ms from the ask, 150,808 points shown, no frame over 100 ms (the longest 94 / 83), held heap 22 MB; m1 every point
  1,633 / 1,557 ms after the navigation (run-2: 1,697 / 1,640), 4 frames of 157 to 170 ms as before, held heap 46 MB.
  The slotted arena, the label- and key-carried cross-filter and the versioned sample cost nothing measurable.

### After #94: the points shown as they arrive

The atlas's view became a package (#94), and its readings at 1M points were slower than #93's from the atlas's ask to all the
points. The package was not the cause: the code before it (`0e73795a`) read the same. Points that arrive are shown on a beat of
250 ms, and each showing read every point held again several times over (the clusters counted in a map per use, the colours
written as three bytes and copied to four, and, since #93, the names on the map), so the last chunk missed a beat and waited
for the next. The counts are typed arrays made once, the colours are written as they are drawn, and the last chunk is shown
as soon as it is there (`arrivals.ts`).

Two readings of each, taken under a one-minute load of 6 on the machine and the datasets of the tables above, on 2026-12-26; #93's code was
read again the same day. Milliseconds from the page's ask for the manifest: first point / all points.

| Reading | #93, read again | before | after |
|---|---|---|---|
| 1M, server cold | 349 / 880 | 373 / 1,129; 376 / 1,136 | 246 / 604; 235 / 591 |
| 1M, server warm | 305 / 857 | 374 / 1,142; 373 / 1,137 | 234 / 583; 227 / 516 |
| 10M, server cold, first point | 219 (its `run-3/`) | 191; 199 | 224; 178 |
| 10M, server warm, first point | 88 (its `run-3/`) | 107; 103 | 102; 98 |

From the navigation, all points of 1M: 1,426 and 1,414 cold, 1,274 and 1,184 warm, against 1,985 and 1,943, 1,822 and 1,807
before, and 1,663 cold and 1,545 warm of #93's code the same day.

### Points of no group under the rest

The atlas draws no density any more, and draws its points in an order of their own (`atlas-order.ts`): those of no group, and
those a filter or a selection leaves out, first. Two ways were read against the map before: every point drawn twice, the
vertex shader dropping it from the pass it is not of, and the order written once into a buffer, one draw reading each point
through it. The buffer is what the map does: 4 bytes a point, written when the points, a filter or a selection change and
never as the camera moves.

Median GPU milliseconds a frame while the map is dragged, on the reference machine's GPU at 1600 × 1000, 2026-12-26, under a
one-minute load of 8 to 13; the first and last columns are the lower and higher of two readings where they differed.

| Map, pixel ratio, view | before | drawn twice | in an order |
|---|---|---|---|
| 1M, 1, the fit | 0.86 to 0.87 | 1.40 | 0.83 to 0.88 |
| 1M, 1, zoomed in | 0.55 to 0.57 | 1.10 | 0.55 to 0.56 |
| 1M, 2, the fit | 1.13 | 1.63 | 1.11 to 1.15 |
| 1M, 2, zoomed in | 0.80 | 1.29 | 0.76 to 0.80 |
| 10M (its sample and detail, 150,808 points), 1, the fit | 0.15 | not read | 0.14 |
| 10M, 1, zoomed in | 0.09 to 0.10 | not read | 0.09 |
| 10M, 2, the fit | 0.24 | not read | 0.22 |
| 10M, 2, zoomed in | 0.23 | not read | 0.18 |

Preparing a frame costs 0.2 to 0.4 ms in each, and every map kept 51 to 60 frames a second. Where the regions lie is worked out
once a level when the points are in, from at most about 160,000 of them: 38 ms for 20 groups and 45 ms for 229 on 1M points
(Bun), and the box the camera opens on takes 3 to 6 ms. The software adapter gave no steady reading: a frame of these maps
took it seconds on the machine as loaded, before and after alike.

### Before #90, with its regression, after its fix

Three readings of the same datasets on the same machine (NVIDIA GB10, 20 cores, pylance 15.0.0, headless Chromium
159.0.8154.6 on the hardware adapter, one-minute load under 6 at each case's start but where named):

1. `8efd67e6`, BEFORE #90 bounded sorts and set the allocator, by the one-off scripts this reading replaces
   (`8efd67e6-one-off/`, history: their own shapes, read without the allocator settings);
2. `a9cff98a`, #90 as first landed, WITH a regression in full-text reads (below), by `make scale-readings`
   (`a9cff98a-with-90s-regression/`, history);
3. `e4ac0da2`, the tree this row's commit carries: #90 with its fix (the session caches shared among the callers alive,
   `MALLOC_ARENA_MAX=8`, the pod's limit 2,048 MiB), `after-90s-fix/run-1/`, THE BASELINE.

`NOTE.txt` says which datasets each read, which figures #90 changed and **what none of them measured**. Milliseconds
unless named; a cell is one-off → with the regression → after the fix; "—" is not taken.

| Reading | m1 | m1f | m10 |
|---|---|---|---|
| Chunk list, first read after a start | 913 → 941, 986 → 938 | 1,888 → 1,949, 2,064 → 2,072 | 8,614 and 8,701 → 9,202 → 9,229 |
| Chunk list, repeat | 7 → 7 to 10 → 7 to 8 | 21 → 46 to 54 → 25 to 27 | 22 → 37 to 40 → 35 to 38 |
| Every chunk, 8 at a time: wall, bytes | 0.07 s, 36 MB → 0.07 s, 36.1 MB → 0.07 s, 36.1 MB | 0.79 s, 37 MB → 0.86 s, 0.90 s, 37.0 MB → 0.80 s, 37.0 MB | 11.1 s, 361 MB → 11.2 s, 361.1 MB → 11.2 s, 361.1 MB |
| Browser, server warm: first point, every point | 0.2 to 0.7 s (the list), 1.8 to 2.4 s → 0.40 s, 2.2 s → 0.90 s, 2.5 s | 2.4 s (the list), 4.6 s at load 9.3 → 0.52 s, 3.1 s → 0.94 s, 3.5 s | not read, 59 to 108 s → 3.5 s, 58.8 s → 3.5 s, 59.1 s |
| Browser, after a server start: first point, every point | — → 1.9 s, 3.5 s → 2.1 s, 3.7 s | — → 2.9 s, 5.5 s → 2.9 s, 5.4 s | gave up at 8 s, "The embedding map could not be loaded" → the same → the same |
| The page's store (budget 256 MiB): bytes, entries, evicted | 89,121,424, 32, 0 → the same → the same | 90,024,344, 501, 0 → the same → the same | 891,236,344, 311, 0 → the same → the same |
| Heap after every point, server warm | 160 to 310 MB → 160 to 301 MB → 279 MB | 240 MB → 240 MB → 238 MB | 1.5 to 2.3 GB → 2.1 GB → 2.2 GB |
| Atlas frames over the gestures: GPU median; CPU median (prepare, upload, encode) | 0.5; — → 0.54; 0.2 → 0.54; 0.2 | 0.5; — → 0.53; 0.2 → 0.53; 0.2 | 5.4; — → 5.3; 3.0 → 5.3; 3.0 |
| A page / at offset 100,000, first | 21 / 2.8 → 5.8 to 6.2 / 3.9 to 4.2 → 6.0 / 4.4 | — → 5.4 to 6.7 / 4.0 to 5.5 → 4.7 / 3.6 | 12.6 / 5.0 → 6.4 / 3.3 → 5.6 / 4.3 |
| Full-text page, one word, first | 18.6 → 16.3 to 22.5 → 18.6 | — → 36 to 42 → 26 | 56.5 → 59.5 → 58.9 |
| Full-text page, one word, after the warm atlas | — → 1.8 → 2.1 | — | — → 54 → **9.4** |
| Sorted by a number / by the text, first (#90 changed) | 8.7 / 36 → 18.4 / 82 to 96 → 21 / 76 | — → 341 to 398 / 495 to 553 → 220 / 358 | 47 / 193 → 111 / 635 → 98 / 652 |
| 64 readers of pages: a second, p95 | — → 385, 204 → 423, 190 | — → 363, 235 → 398, 238 | 429, 190 → 380, 211 → 405, 226 |
| 1 / 64 readers of full-text pages: a second, p95 | — → 71, 16 / 212, 384 → **112, 10 / 318, 257** | — → 28, 38 / 52, 1,448 → **62, 18 / 212, 368** | 86, 13 / 283, 273 → 19, 55 / 123, 631 → **87, 13 / 257, 309** |
| 64 readers sorting (#90 changed): answered, refused 503 | — → 56, 712 → 47, 721 | — → 22, 746 → 19, 749 | all 768 answered, 159 a second → 18 answered, 750 refused → 28, 740 |
| Viewer after a start / peak over the sorted rounds (#90 changed) | — → 248 / 390 MB → 248 / 392 MB | — → 248 / 340 MB → 248 / 360 MB | 311 / 1,662 MB → 248 / 397 MB → 248 / 406 MB |

What the three show:

- **Within the stated spread throughout**: the atlas's chunk list cold, every chunk, the counts and bytes exactly, the
  browser (the 10M atlas's 59 s to its last point with a warm server, and its refusal after a server start: the page's
  8 s fetch timeout, `FETCH_TIMEOUT_MS`), the page's store holding 850 MiB against its 256 MiB with nothing evicted, the
  GPU's 5.3 ms a frame at 10M, unsorted pages and their 64 readers.
- **The regression, and its fix**: at `a9cff98a` full-text pages of two random words at 10M (the same queries as the
  one-off's: the same rows, words and seed) answered 19 a second alone where the one-off answered 86, and 123 at 64
  readers where it answered 283. Read apart, one viewer at a time and each setting alone
  (`a9cff98a-with-90s-regression/fts-cause.txt`, a record of that commit), the causes were: for one reader, the index
  cache ceiling #90 then gave each session, the pod's share for sessions divided by the 129 sessions it may keep however
  few were alive (at that commit's 1,536 MiB limit, 1.6 MiB a session, against the 83 MB the 10M table's full-text index
  holds once read, so it was read again for every query); for many readers, `MALLOC_ARENA_MAX=2` (alone it halved the
  rate at 8 and 64 readers). #90's fix shares the session caches among the callers alive and sets `MALLOC_ARENA_MAX=8`:
  one reader answers 87 a second again at 10M (the one-off's 86) and 64 readers 257 (283), m1's and m1f's are above
  the regression's by 1.5 to 4 times, and a full-text page after the warm atlas is 9 ms at 10M where it was 54.
- **What remains**: the chunk list's repeat at 10M is 35 to 38 ms where the one-off's was 22 (m1f's came back to 25 to
  27 from 46 to 54). It is answered from memory either way; the cost is the malloc thresholds
  (`MALLOC_TRIM_THRESHOLD_` and `MALLOC_MMAP_THRESHOLD_` at 128 KiB, 37 to 40 ms alone in `fts-cause.txt`), kept because
  they hand a sort's memory back to the system and so hold the viewer to its memory bound: the owner's decision of
  2026-12-07.
- **Changed by #90, as meant**: a sort is slower to its first page (it reads with bounded readahead) and one runs at a
  time, the rest refused 503; the viewer starts at 248 MB and the sorted rounds peak at +158 MB at 10M where they once
  took it to 1,662 MB.

The search service's full-text search was first read by `make scale-readings`: the one-off's script asked it for a
mode it does not have, which it answered 200 with no rows (`NOTE.txt`). Its first full-text search after a start is
83 ms at m1, 78 at m1f and 125 at 10M on the disk.

### On an object store

`SCALE_STORE=s3` (`--store s3`) writes the same datasets, through the same generator, into the pinned RustFS (`make
rustfs`, the binary the suite's `tests/rustfs.py` runs, on the loopback on 8808, its volume and root's pair in two files
under `<catalog>/s3`), and reads them from there (`scripts/readings/scale_store.py`). Root's pair is read from its files by the
writer alone, in the reading's own process; the stack is given no credential: it reads the bucket anonymously, through
a bucket policy that lets anyone get and list and nobody write, and a declaration naming the bucket's endpoint, region,
path-style addressing and `aws_skip_signature` (each on `workbench.source_keys`' list), written for the run beside the
catalog. Between the stack and RustFS sits a proxy of the reading's own on 8809 that sleeps a stated delay before
forwarding each request and counts the requests and the bytes it answers; each case's JSON names the store, the delay
and those counts, and names the first 64 requests by method and path (`store`). With no delay the proxy adds nothing
measurable: one viewer read the same table straight from RustFS and through the proxy, a repeated page in 4 to 7 ms
both ways and full-text pages by 1 and 8 readers at the same rates (`docs/perf-baselines/2026-12-07-scale/a9cff98a-with-90s-regression/proxy-and-io-stats.txt`). Pylance's own `io_stats_incremental` was not used: measured on pylance 15.0.0 (the same file), it counts the
reads of one `LanceDataset` object in the process that holds it, from its open or its last call, each object apart, and
the viewer's objects answer no door, so the store's side is counted instead.

The delay is taken at 0 ms and at 20 ms (`SCALE_LATENCY_MS`, each a run of its own). 20 ms is an assumption within a
cited range: Amazon's S3 guide says requests under 512 KB see "median latencies ... often in the tens of milliseconds
range" ([Performance design patterns for Amazon
S3](https://docs.aws.amazon.com/AmazonS3/latest/userguide/optimizing-performance-design-patterns.html), § Timeouts and
retries), and 20 ms is the low end of it; an in-cluster store such as the development cluster's was not read (`NOTE.txt`, NOT
MEASURED 9).
Every case of the server reading is taken on the store: `-cold` on a stack that has answered nothing, `-warm` the same
reads again on it, and the readers after. "Cold" is the viewer's and search's caches; RustFS's files stay in the
machine's page cache, which a reading without root cannot drop.

The baseline's reading on the store (`after-90s-fix/run-1/`, every dataset and phase, one run; disk is the same run's
local NVMe). Milliseconds unless named; `first/again` is a read's first answer and the least of its two repeats; `req,
MB` what the store answered over the case.

| Reading | m1 disk | m1 S3 0 ms cold / warm | m1 S3 20 ms cold / warm | m10 disk | m10 S3 0 ms cold / warm | m10 S3 20 ms cold / warm |
|---|---|---|---|---|---|---|
| Chunk list, first read | 938 | 6,195 / 18 | 7,873 / 60 | 9,229 | 15,638 / 10,546 | 23,523 / 21,354 |
| Chunk list, repeat | 7 to 8 | 12 to 17 / 16 to 18 | 56 to 58 / 58 to 61 | 35 to 38 | 46 to 64 / 37 to 55 | 105 to 521 / 89 to 160 |
| Every chunk, 8 at a time | 0.07 s | 0.08 s / 0.08 s | 0.16 s / 0.13 s | 11.2 s | 11.3 s / 13.5 s | 12.9 s / 13.0 s |
| The atlas case: req, MB | — | 377, 39 / 76, 28 | 377, 39 / 76, 28 | — | 8,242, 605 / 8,147, 602 | 8,242, 605 / 8,112, 602 |
| A page, first/again | 6.0/2.5 | 13.5/5.2 / 7.2/5.7 | 52/25 / 26/26 | 5.6/2.3 | 16.3/7.8 / 14.4/5.4 | 55/27 / 2,194/29 |
| Sorted by the text, first | 76 | 199 / 5.6 | 332 / 27 | 652 | 956 / 968 | 1,250 / 1,964 |
| Full-text page, one word, first | 18.6 | 55 / 5.9 | 338 / 27 | 59 | 144 / 84 | 467 / 152 |
| Documents, first | 10.3 | 1,036 / 5.3 | 1,366 / 26 | 9.5 | 1,041 / 6.7 | 1,373 / 50 |
| Search, full text, one word, first | 83 | 8,336 / 8.4 | 10,850 / 49 | 125 | 8,434 / 12.4 | 11,132 / 2,189 |
| The table case: req, MB | — | 881, 87 / 33, 0 | 881, 87 / 33, 0 | — | 2,120, 708 / 1,071, 641 | 2,120, 708 / 1,081, 641 |
| 1 / 64 readers of pages, a second | 216 / 423 | 96 / 309 | 19 / 287 | 234 / 405 | 77 / 302 | 18 / 273 |
| 1 / 64 readers of full-text pages, a second; p95 at 64 | 112 / 318; 257 | 25 / 37; 2,395 | 7.4 / 32; 3,387 | 87 / 257; 309 | 11.5 / 12.9; 6,473 | 4.8 / 10.4; 8,910 |
| 1 reader sorting by a number, a second | 27 | 15 | 7.1 | 4.9 | 2.9 | 1.7 |
| The readers case: req, GB | — | 128,628, 4.1 | 128,825, 4.1 | — | 346,608, 5.7 | 346,745, 5.7 |

m1f, its 500 fragments (and 500 versions) on the store, the same run:

| Reading | m1f disk | m1f S3 0 ms cold / warm | m1f S3 20 ms cold / warm |
|---|---|---|---|
| Chunk list, first read; repeat | 2,072; 25 to 27 | 10,585 / 422; 376 to 432 | 42,332 / 2,673; 468 to 534 |
| Every chunk, 8 at a time | 0.80 s | 14.5 s / 16.5 s | 15.7 s / 15.8 s |
| A page, first/again | 4.7/2.3 | 289/293 / 246/207 | 333/293 / 315/305 |
| Sorted by a number, first | 220 | 911 / 2,239 | 11,512 / 274 |
| Search, full text, one word, first | 78 | 9,444 / 2,249 | 12,119 / 339 |
| The warm table case: req, MB | — | 43, 3.1 | 33, 3.0 |
| 1 / 64 readers of pages, a second | 258 / 398 | 4.0 / 74 | 3.0 / 68 |
| 1 / 64 readers of full-text pages, a second | 62 / 212 | 3.2 / 30 | 2.4 / 28 |
| 1 reader sorting by a number, a second; p95 | 4.3; 259 | 1.1; 1,006 | 0.1; 13,611 |

Memory and the atlas in the browser on the store (the same run):

| Reading | m1 disk / S3 0 ms / S3 20 ms | m1f disk / S3 0 ms / S3 20 ms | m10 disk / S3 0 ms / S3 20 ms |
|---|---|---|---|
| Browser after a server start: chunk list, first point, all points (s) | 1.9, 2.1, 3.7 / 7.0, 7.2, 8.7 / 8.7, 8.9, 10.7 | 2.7, 2.9, 5.4 / 11.5, 12.1, 30.7 / **no point in 180 s** | gave up at 8 s, all three |
| Browser, server warm: the same (s) | 0.7, 0.9, 2.5 / 0.7, 0.9, 2.7 / 0.8, 1.0, 2.6 | 0.8, 0.9, 3.5 / 1.6, 2.1, 20.7 / gave up at 8 s | 0.8, 3.5, 59.1 / 1.8, 4.6, 61.9 / 9.5, 12.3, 71.1 |
| Viewer memory: start, peak over the sorted rounds (MB) | 248, 392 / 248, 410 / 248, 412 | 248, 360 / 248, 376 / 248, 372 | 248, 406 / 248, 427 / 245, 425 |

What it shows:

- **Full text on the store after the fix.** The fix brought the disk back (one reader 87 full-text pages a second at
  10M), and the store's figures rose with it but stay far under the disk's: one reader 25 a second at m1 and 11.5 at
  10M with no delay (21.9 and 7.3 at `a9cff98a`), 7.4 and 4.8 at 20 ms (6.1 and 2.4); 64 readers 37 and 13 a second
  (31 and 11.5), p95 2.4 and 6.5 s. The readers case read 4.1 GB from the store at m1 and 5.7 GB at 10M where it read
  4.7 and 9.0 GB: less, not none. What a full-text query still reads from the store is not named: the proxy names only
  a case's first 64 requests, which in the readers case are its page reads (56 of the table's data files and 8 listings
  of its `_versions/`, none of `_indices/`). That a full-text page is a cheap repeat once read (5.9 ms at m1, the warm
  table case's 33 requests all listings) says the first query's answer is kept, not what a new query reads.
- **The first search after a start took 8 to 12 s on the store** (8.3, 9.4 and 8.4 s at m1, m1f and 10M with no
  delay, 10.8, 12.1 and 11.1 s at 20 ms), down from 12 to 16 s at `a9cff98a`, against 0.08 to 0.13 s on the disk, **and
  most of it was a wait for credentials, not the search.** This store is read unsigned, and every open of a table then
  still asks for a key wherever one may be found, last the machine's metadata service, which nobody answers here. Measured
  2026-12-23 on the same tables at 20 ms (pylance 15.0.0, lancedb 0.42.1, a process of its own): unsigned, an open takes
  3.3 s through Lance and 2.3 s through lancedb; with a key 0.17 s; unsigned with that service switched off
  (`AWS_EC2_METADATA_DISABLED=true`) 0.24 s. With a key, the first search takes 0.35 s at m1 (35 requests, 4.9 MiB) and
  0.43 s at 10M (145, 30.6 MiB), and a later one for other words 0.07 to 0.16 s. The chunk list's and the documents' first
  reads open tables too, so they hold the same wait; they were not read again with a key. A lakehouse vends a key with
  every table, so no read of one waits so.
- **A warm read** that the viewer answers from its kept answers still costs one listing of the table's `_versions/`
  per table it opens, and no other request (`a9cff98a-with-90s-regression/proxy-and-io-stats.txt`, and the warm table
  case's named requests here): 33 requests and 29 KB over the m1 table case, so each repeat is the delay plus 4 to 7 ms
  (25 to 28 ms at 20 ms). For m1f the listing holds its 500 versions, 126,711 bytes each, and a warm page takes 207 to
  305 ms at either delay against 2.3 on the disk: the listing, not the delay, is its cost.
- **Cold, the first read of a table pays the opening of every file it needs**, request by request: the documents' first
  page 1.0 to 1.4 s against 10 ms. On m1f's 500 fragments at 20 ms this is past what the app waits for: the chunk list
  took 42 s on the server, and the browser drew no point in 180 s after a server start (the run then hit Playwright's
  10-minute test timeout, `FAILED-browser-atlas-scale_m1f-s3-20ms-cold.page.json`, the reading's one failed case), and
  with the server warm it gave up at its 8 s fetch timeout, as the 10M atlas does after a start on every store. A sort
  there takes 12 s a page.
- At 10M the atlas's answers outgrow the answer budget (`WORKBENCH_ANSWER_BYTES`, 192 MiB, against 361 MB of chunks, kept uncompressed when this was read), so
  the warm chunk list is read from the store again (8,112 to 8,147 requests, 602 MB), as on the disk it is read from the
  files again (9.0 s).
- The proxy delays each request, not each connection's bytes, so 20 ms stands for a store's time to its first byte with
  bandwidth unbounded; a store whose bandwidth bounds it would add to the 600 MB reads.
- What a cache of the store's bytes in front of it (foyer; not read here) could save at most, from these files: a cold
  read's cost on the store less the same read warm, or less the disk's where the warm read goes to the store again.
  The first full-text search of a table, once a server: about 0.3 s at 20 ms (0.35 s against a later one's 0.07 at m1,
  0.43 against 0.12 at 10M, both with a key, above); the 10M chunk list, which the warm stack reads from the store again:
  12.4 s a read at 20 ms (21,354 ms warm, against the disk's warm 8,973).
- The sorted reads' memory on the store is the disk's within 21 MB, and the viewer peaks under 1.2 GB in every case of
  the reading, against the pod's 2,048 MiB.

At `a9cff98a`, with the regression, the store was read for m1 and m10 only (the server phase at both, memory and
browser at m1): `a9cff98a-with-90s-regression/run-3/` and `run-4/`. Its figures other than full text are within the
spread of these.

## Read-only SQL over a dataset's tables (#151)

What a Query panel's door (#152) must run under, measured before it is built: read-only SQL over a dataset's tables on
the scale datasets (`scale~m1`, 1,000,000 rows in one fragment; `scale~m1f`, 1,000,000 in 500; `scale~m10`, 10,000,000
in 10; § The data path at scale), through each candidate engine, each case in a process of its own so its resident
memory is that query's. A recording, never a gate.

    make sql-readings            # SQL_DATASETS=m1,m1f,m10 SQL_PHASES=queries,stops,writes,ffi SQL_ENGINES=lance,csr-lance,csr

The reading below is `docs/perf-baselines/2026-12-22-sql/` (`NOTE.txt` says what it holds and how it was taken).

`scripts/readings/sql_readings.py` writes the scale datasets the catalog lacks (`SCALE_CATALOG`), then makes, once per source
version, a shallow clone of each dataset's `chunks` (`<catalog>/sql/<name>/chunks.lance`, its data files the dataset's
own) with a BTREE index on `doc_id`, so a filter on an indexed scalar is read beside one on an unindexed column; the
scale datasets themselves are never written. Each case runs `scripts/readings/sql_case.py` in a new process under a 16 GiB
address-space limit (`RLIMIT_AS`, no case reached it), with the media image's allocator settings, and starts only
while the one-minute load is under 6. One JSON per case under `perf-readings/<commit>/sql/`; `--queries`, `--cpus`
and `--runs` narrow or vary it. It starts no stack and listens on no port.

How each number is read, in the case's own process: the time from the query's call to its last batch, the answer read
as a stream and dropped batch by batch; the peak resident set over the run (`VmHWM`, reset before each run by writing
`5` to `/proc/self/clear_refs`), given over what the process held when it started the run; the bytes its read calls
returned (`rchar`, `/proc/self/io`: what was read from the table's files, page cache answers included); the rows and
Arrow bytes answered (`RecordBatch.nbytes`); and the engine's plan (`EXPLAIN`). An MB here is 2^20 bytes. The answer bytes of `group_many`, `order_all` and
`select_all` on m1 and m10 were read again after the first pass, which counted a sliced batch's whole buffers
(`get_total_buffer_size`); the other queries' answers are under 0.2 MB either way. **Cold** is a process's first run
(the engine's caches empty; the OS page cache is not dropped, which needs root, so cold is not a cold disk), **warm**
its second and third. 3 processes a case, 3 runs each: a cell gives the median and the range of the 3 cold or 6 warm
runs. The machine: NVIDIA GB10, 20 aarch64 cores, 119.6 GiB, kernel 7.0; pylance 15.0.0, lance-csr 0.20.0, pyarrow
25.0.0, datafusion 55.0.0, Python 3.13.15. The host was shared: the load rule held each case's start, not its whole run.

### The engines

| Engine | What it is | How it reads |
|---|---|---|
| `lance` | pylance's `LanceDataset.sql` (`lance/_dataset/sql.py`): DataFusion planning over Lance's own scan, on the one dataset it is called on | streamed (`to_stream_reader`), the projection and the filter pushed into `LanceRead` (`full_filter=`, a `ScalarIndexQuery` where an index serves it). A second table is joined only as an in-memory Arrow relation (`register_arrow`, "fully materialized in memory when this method is called"): read here as `documents` without its blobs |
| `csr-lance` | lance-csr 0.20.0's `SqlEngine` given the tables as Lance datasets **opened by their URIs** | in place: the same `LanceRead` with the projection, the filter and the BTREE index pushed down, nothing read when the engine is built (7 ms, 24 MB); both sides of a join scanned |
| `csr` | the same `SqlEngine` given each table whole as Arrow (`to_table()`), the comparison #151 asks for | everything read at the engine's build: a memory scan (`DataSourceExec: partitions=20, partition_sizes=[…]`) |
| `datafusion` | the `datafusion` package 55.0.0 over pylance's `FFILanceTableProvider` (`lance_docs` `lance/integrations/datafusion.md` § Python) | **does not run** (below) |

**A table opened through a lance-namespace client, as every workbench source is, reaches lance-csr as `csr`, not as
`csr-lance`**: measured on `scale~m1`'s `chunks`, `SqlEngine` read 189 MB at its build and planned a memory scan for the
namespace-opened dataset, and read nothing and planned a `LanceRead` for the same table opened by `lance.dataset(uri)`.
At `scale~m10` that is 3.1 GB resident before the first query (the `csr` process's start, below), past the viewer pod's
2,048 MiB: **a whole-table read into memory is past the pod's bounds, and a Query door must open the tables so that
nothing is read until a query runs.**

**DataFusion over `FFILanceTableProvider` does not run on pylance 15.0.0.** pylance's FFI is built against DataFusion
55.2 (`datafusion-ffi-55.2.0` in `lance.abi3.so`). Probed by hand (`uv run --with datafusion==<v>`), the `datafusion` package 56.0.0 refuses the provider ("Incompatible
DataFusion table provider major version 55; expected 56"); 55.0.0 registers it and panics in Lance's I/O scheduler at
the first plan ("there is no reactor running, must be called from the context of a Tokio 1.x runtime", then "FFI
future panicked", `pyo3_runtime.PanicException`), the physical plan of a `LIMIT 3` included; 54.1.0 segfaults at the
register; 55.0.0 is the case the reading keeps. The FFI path is out until pylance and the package agree; `make sql-readings` keeps the case
(`ffi-datafusion-…`), in the dependency group `sql-readings` (`datafusion>=55,<56`, 36 MB, and `cloudpickle`), which no
image carries and none would need: the engine recommended below is in the viewer's image already.

### What each query costs

The queries, over `chunks` (a row a page) and `documents` (a row a thousand pages); `{word}` is a word of the first
row's text, which the full-text index holds:

| Query | SQL |
|---|---|
| count | `SELECT count(*) AS n FROM chunks` |
| count_indexed | `… WHERE doc_id = 'doc-4242'` (BTREE) |
| count_fts | `… WHERE contains_tokens(text, '{word}')` (the full-text-indexed column) |
| count_unindexed | `… WHERE atlas_x > 10` |
| filter_limit | `SELECT doc_id, chunk_id, title, atlas_x FROM chunks WHERE atlas_cluster = 7 LIMIT 100` |
| group_few | `SELECT topic_l0, count(*) AS n, avg(atlas_x) AS x FROM chunks GROUP BY topic_l0` (20 groups) |
| group_many | `SELECT text, count(*) AS n FROM chunks GROUP BY text` (a group a row) |
| order_limit | `SELECT doc_id, chunk_id, atlas_x FROM chunks ORDER BY atlas_x DESC LIMIT 100` |
| order_all | the same with no LIMIT |
| join | `SELECT d.title, count(*) AS n FROM chunks c JOIN documents d ON c.doc_id = d.doc_id WHERE c.atlas_cluster = 7 GROUP BY d.title ORDER BY n DESC LIMIT 20` |
| select_all | `SELECT * FROM chunks` |
| vector | `SELECT doc_id, chunk_id, embedding FROM chunks WHERE atlas_cluster = 7 LIMIT 1000` |
| blob | `SELECT doc_id, image FROM documents LIMIT 100` |

**`scale~m10`** (`query-<engine>-<query>-scale_m10.json`). Cold and warm: median (range). Peak: the median of the cold
runs and of the warm runs, and the largest of any. Read: the bytes the cold run's read calls returned. Plan: "pushed
down" where the plan's `LanceRead` names the query's projection and its filter; "index" where a `ScalarIndexQuery`
serves the filter; "memory scan" where the engine scans tables it holds. The process held 161 to 167 MB at its start
on `lance`, 192 to 200 MB on `csr-lance` and 3,089 to 3,107 MB on `csr` (its tables read whole, in 1.0 to 3.6 s).

| Query | Engine | Cold ms | Warm ms | Peak MB over start, cold / warm (max) | Rows | Answer MB | Read MB | Plan |
|---|---|---|---|---|---|---|---|---|
| count | lance | 2 (1–2) | 1 (0–1) | 10 / 0 (10) | 1 | 0.0 | 0 |  |
| count | csr-lance | 2 (2–2) | 0 (0–0) | 22 / 0 (22) | 1 | 0.0 | 0 |  |
| count | csr | 4 (2–4) | 1 (1–2) | 16 / 0 (16) | 1 | 0.0 | 0 |  |
| count_indexed | lance | 4 (4–6) | 2 (1–2) | 17 / 0 (17) | 1 | 0.0 | 0 | index, pushed down |
| count_indexed | csr-lance | 5 (5–6) | 1 (1–1) | 34 / 0 (34) | 1 | 0.0 | 0 | index, pushed down |
| count_indexed | csr | 8 (7–8) | 6 (4–8) | 16 / 0 (16) | 1 | 0.0 | 0 | memory scan |
| count_fts | lance | 3,038 (2,825–3,087) | 2,945 (2,787–3,098) | 394 / 375 (405) | 1 | 0.0 | 563 | pushed down |
| count_fts | csr-lance | refused at planning: "Invalid function 'contains_tokens'" |||||||
| count_fts | csr | refused at planning: "Invalid function 'contains_tokens'" |||||||
| count_unindexed | lance | 94 (79–100) | 86 (79–108) | 55 / 40 (56) | 1 | 0.0 | 38 | pushed down |
| count_unindexed | csr-lance | 96 (95–119) | 87 (71–101) | 73 / 39 (73) | 1 | 0.0 | 38 | pushed down |
| count_unindexed | csr | 6 (5–6) | 4 (3–5) | 17 / 0 (17) | 1 | 0.0 | 0 | memory scan |
| filter_limit | lance | 22 (17–29) | 15 (13–17) | 63 / 49 (68) | 100 | 0.0 | 51 | pushed down |
| filter_limit | csr-lance | 32 (19–42) | 18 (12–22) | 84 / 48 (85) | 100 | 0.0 | 51 | pushed down |
| filter_limit | csr | 4 (4–4) | 3 (2–3) | 13 / 0 (13) | 100 | 0.0 | 0 | memory scan |
| group_few | lance | 75 (65–93) | 63 (56–68) | 60 / 41 (60) | 20 | 0.0 | 38 | pushed down |
| group_few | csr-lance | 116 (60–129) | 76 (50–122) | 75 / 43 (76) | 20 | 0.0 | 39 | pushed down |
| group_few | csr | 33 (30–37) | 31 (22–41) | 17 / 1 (18) | 20 | 0.0 | 0 | memory scan |
| group_many | lance | 947 (791–1,001) | 864 (832–996) | 1,804 / 1,721 (1,813) | 10,000,000 | 909.7 | 563 | pushed down |
| group_many | csr-lance | 955 (834–1,020) | 863 (774–1,121) | 1,770 / 1,688 (1,814) | 10,000,000 | 909.7 | 563 | pushed down |
| group_many | csr | 631 (508–647) | 610 (537–1,678) | 1,627 / 1,617 (1,664) | 10,000,000 | 909.7 | 0 | memory scan |
| order_limit | lance | 80 (75–88) | 68 (62–73) | 67 / 52 (68) | 100 | 0.0 | 51 | pushed down |
| order_limit | csr-lance | 52 (49–57) | 44 (40–49) | 83 / 52 (83) | 100 | 0.0 | 51 | pushed down |
| order_limit | csr | 5 (4–5) | 4 (3–4) | 13 / 0 (13) | 100 | 0.0 | 0 | memory scan |
| order_all | lance | 1,132 (919–1,159) | 886 (869–1,038) | 443 / 279 (449) | 10,000,000 | 227.8 | 51 | pushed down |
| order_all | csr-lance | 945 (917–1,130) | 971 (869–1,157) | 456 / 344 (473) | 10,000,000 | 227.8 | 51 | pushed down |
| order_all | csr | 456 (456–490) | 407 (394–457) | 276 / 112 (277) | 10,000,000 | 227.8 | 0 | memory scan |
| join | lance | 65 (59–69) | 63 (55–65) | 28 / 6 (28) | 20 | 0.0 | 1 | pushed down, memory scan |
| join | csr-lance | 66 (60–73) | 60 (54–69) | 40 / 6 (40) | 20 | 0.0 | 1 | pushed down |
| join | csr | 12 (12–12) | 8 (6–9) | 20 / 3 (20) | 20 | 0.0 | 0 | memory scan |
| select_all | lance | 801 (786–814) | 676 (627–763) | 632 / 582 (638) | 10,000,000 | 2,833.0 | 1,890 | pushed down |
| select_all | csr-lance | 719 (705–744) | 705 (636–738) | 684 / 621 (692) | 10,000,000 | 2,833.0 | 1,890 | pushed down |
| select_all | csr | 71 (48–76) | 48 (44–52) | 11 / 0 (11) | 10,000,000 | 2,833.0 | 0 | memory scan |
| vector | lance | 12 (10–17) | 8 (7–10) | 27 / 13 (27) | 1,000 | 0.1 | 13 | pushed down |
| vector | csr-lance | 13 (10–18) | 8 (6–12) | 44 / 12 (44) | 1,000 | 0.1 | 13 | pushed down |
| vector | csr | 5 (3–12) | 2 (1–3) | 14 / 0 (15) | 1,000 | 0.1 | 0 | memory scan |
| blob | lance | 2 (2–2) | 1 (1–2) | 8 / 0 (8) | 100 | 0.0 | 0 | pushed down |
| blob | csr-lance | 4 (4–4) | 1 (1–2) | 24 / 0 (24) | 100 | 0.0 | 0 | pushed down |
| blob | csr | 3 (2–3) | 0 (0–1) | 12 / 0 (12) | 100 | 0.0 | 0 | memory scan |

**`scale~m1`**:

| Query | Engine | Cold ms | Warm ms | Peak MB over start, cold / warm (max) | Rows | Answer MB | Read MB | Plan |
|---|---|---|---|---|---|---|---|---|
| count | lance | 2 (2–8) | 1 (0–1) | 10 / 0 (10) | 1 | 0.0 | 0 |  |
| count | csr-lance | 2 (2–32) | 0 (0–1) | 21 / 0 (21) | 1 | 0.0 | 0 |  |
| count | csr | 2 (2–2) | 0 (0–0) | 15 / 0 (15) | 1 | 0.0 | 0 |  |
| count_indexed | lance | 5 (4–6) | 1 (1–2) | 16 / 0 (16) | 1 | 0.0 | 0 | index, pushed down |
| count_indexed | csr-lance | 5 (4–39) | 1 (1–2) | 32 / 0 (32) | 1 | 0.0 | 0 | index, pushed down |
| count_indexed | csr | 3 (2–4) | 1 (1–1) | 15 / 0 (15) | 1 | 0.0 | 0 | memory scan |
| count_fts | lance | 307 (288–320) | 303 (258–329) | 85 / 71 (85) | 1 | 0.0 | 56 | pushed down |
| count_fts | csr-lance | refused at planning: "Invalid function 'contains_tokens'" |||||||
| count_fts | csr | refused at planning: "Invalid function 'contains_tokens'" |||||||
| count_unindexed | lance | 12 (11–13) | 12 (10–14) | 19 / 6 (19) | 1 | 0.0 | 4 | pushed down |
| count_unindexed | csr-lance | 15 (12–18) | 9 (9–11) | 36 / 5 (36) | 1 | 0.0 | 4 | pushed down |
| count_unindexed | csr | 4 (3–4) | 1 (1–2) | 16 / 0 (16) | 1 | 0.0 | 0 | memory scan |
| filter_limit | lance | 8 (8–11) | 7 (6–8) | 18 / 6 (18) | 100 | 0.0 | 5 | pushed down |
| filter_limit | csr-lance | 9 (8–12) | 5 (5–7) | 36 / 6 (37) | 100 | 0.0 | 5 | pushed down |
| filter_limit | csr | 3 (2–4) | 1 (1–2) | 15 / 0 (15) | 100 | 0.0 | 0 | memory scan |
| group_few | lance | 14 (11–15) | 10 (10–15) | 24 / 8 (26) | 20 | 0.0 | 4 | pushed down |
| group_few | csr-lance | 11 (11–18) | 9 (8–10) | 41 / 7 (41) | 20 | 0.0 | 4 | pushed down |
| group_few | csr | 7 (6–8) | 4 (3–6) | 21 / 0 (22) | 20 | 0.0 | 0 | memory scan |
| group_many | lance | 139 (120–211) | 133 (114–182) | 188 / 175 (189) | 1,000,000 | 91.0 | 56 | pushed down |
| group_many | csr-lance | 120 (118–342) | 125 (112–156) | 202 / 170 (205) | 1,000,000 | 91.0 | 56 | pushed down |
| group_many | csr | 118 (97–220) | 97 (82–164) | 203 / 173 (209) | 1,000,000 | 91.0 | 0 | memory scan |
| order_limit | lance | 18 (12–19) | 13 (11–16) | 18 / 6 (18) | 100 | 0.0 | 5 | pushed down |
| order_limit | csr-lance | 11 (10–14) | 8 (8–10) | 34 / 6 (35) | 100 | 0.0 | 5 | pushed down |
| order_limit | csr | 3 (3–4) | 2 (2–2) | 15 / 0 (15) | 100 | 0.0 | 0 | memory scan |
| order_all | lance | 91 (86–91) | 87 (83–92) | 44 / 32 (47) | 1,000,000 | 21.8 | 5 | pushed down |
| order_all | csr-lance | 88 (68–98) | 71 (63–105) | 62 / 30 (64) | 1,000,000 | 21.8 | 5 | pushed down |
| order_all | csr | 71 (52–77) | 45 (44–72) | 49 / 23 (49) | 1,000,000 | 21.8 | 0 | memory scan |
| join | lance | 14 (14–16) | 12 (11–12) | 20 / 2 (20) | 16 | 0.0 | 0 | pushed down, memory scan |
| join | csr-lance | 15 (12–16) | 12 (10–13) | 36 / 2 (36) | 16 | 0.0 | 0 | pushed down |
| join | csr | 6 (5–6) | 5 (3–5) | 20 / 0 (20) | 16 | 0.0 | 0 | memory scan |
| select_all | lance | 105 (98–126) | 112 (80–123) | 248 / 223 (249) | 1,000,000 | 280.4 | 189 | pushed down |
| select_all | csr-lance | 92 (90–182) | 86 (72–118) | 262 / 222 (268) | 1,000,000 | 280.4 | 189 | pushed down |
| select_all | csr | 7 (6–10) | 6 (5–9) | 12 / 0 (12) | 1,000,000 | 280.4 | 0 | memory scan |
| vector | lance | 6 (6–7) | 5 (4–5) | 14 / 3 (14) | 1,000 | 0.1 | 2 | pushed down |
| vector | csr-lance | 7 (7–8) | 3 (3–4) | 32 / 2 (32) | 1,000 | 0.1 | 2 | pushed down |
| vector | csr | 2 (2–2) | 1 (0–1) | 16 / 0 (17) | 1,000 | 0.1 | 0 | memory scan |
| blob | lance | 2 (2–3) | 1 (1–1) | 9 / 0 (9) | 100 | 0.0 | 0 | pushed down |
| blob | csr-lance | 3 (3–4) | 1 (1–1) | 25 / 0 (25) | 100 | 0.0 | 0 | pushed down |
| blob | csr | 1 (1–4) | 0 (0–0) | 12 / 0 (12) | 100 | 0.0 | 0 | memory scan |

**`scale~m1f`**, `lance` only (500 fragments of 2,000 rows):

| Query | Engine | Cold ms | Warm ms | Peak MB over start, cold / warm (max) | Rows | Answer MB | Read MB | Plan |
|---|---|---|---|---|---|---|---|---|
| count | lance | 1 (1–2) | 1 (0–1) | 9 / 0 (9) | 1 | 0.0 | 0 |  |
| count_indexed | lance | 5 (4–7) | 2 (2–2) | 16 / 0 (16) | 1 | 0.0 | 0 | index, pushed down |
| count_fts | lance | 356 (350–360) | 372 (334–404) | 29 / 4 (29) | 1 | 0.0 | 58 | pushed down |
| count_unindexed | lance | 48 (43–49) | 42 (41–45) | 21 / 0 (21) | 1 | 0.0 | 6 | pushed down |
| filter_limit | lance | 14 (12–14) | 9 (8–10) | 15 / 1 (16) | 100 | 0.0 | 1 | pushed down |
| group_few | lance | 55 (49–58) | 42 (40–45) | 27 / 4 (28) | 20 | 0.0 | 6 | pushed down |
| group_many | lance | 194 (192–201) | 175 (153–200) | 210 / 182 (222) | 1,000,000 | 91.0 | 58 | pushed down |
| order_limit | lance | 66 (60–71) | 48 (45–87) | 25 / 1 (25) | 100 | 0.0 | 10 | pushed down |
| order_all | lance | 160 (141–196) | 118 (102–126) | 64 / 22 (64) | 1,000,000 | 21.8 | 10 | pushed down |
| join | lance | 47 (46–52) | 42 (35–46) | 26 / 2 (26) | 16 | 0.0 | 2 | pushed down, memory scan |
| select_all | lance | 174 (174–180) | 190 (166–223) | 42 / 17 (42) | 1,000,000 | 280.4 | 195 | pushed down |
| vector | lance | 11 (11–13) | 9 (8–10) | 15 / 1 (15) | 1,000 | 0.1 | 0 | pushed down |
| blob | lance | 3 (2–3) | 2 (1–2) | 8 / 0 (8) | 100 | 0.0 | 0 | pushed down |


### What a deadline, a cancel and a cap do

The three queries that hold memory before they answer or as they stream, on `scale~m10`, each stopped 0.25 s after it
started, every way a door could stop it (`stop-<engine>-<stop>-<query>-scale_m10.json`, 3 processes each): **between
batches**, the reading thread stops at the first batch past the deadline and closes the reader; **row cap**, the same
at 16,384 rows or 16 MiB; **timeout**, lance-csr's own `timeout=` (pylance's `LanceDataset.sql` has none); **close from
another thread**, `RecordBatchReader.close()` called at the deadline while the reading thread waits in a read; **kill**,
the process killed at the deadline; **watchdog**, the process killed once its resident set passes 352 MiB (a build slot)
over what it held when the query started, read every 10 ms by the reading. "After" is the process's resident set 2 s
after the stop, against 161 to 200 MB when it started.

| Query | Engine | Stop | Stopped at (s) | First batch (s) | Peak MB over start | After 2 s, MB | How it ended |
|---|---|---|---|---|---|---|---|
| group_many | lance | between batches | 0.73–0.76 | 0.73–0.76 | 1,763–1,764 | 249–252 | stopped at the deadline ×3 |
| group_many | lance | row cap | 0.83–0.96 | 0.83–0.96 | 1,741–1,765 | 250–255 | row cap ×3 |
| group_many | lance | close other thread | — | — | — | — | SIGSEGV ×3 |
| group_many | lance | kill | — | — | — | — | killed, reaped in 49–61 ms |
| group_many | lance | watchdog | 0.07–0.15 | — | — | — | killed 0–13 MB past the cap, reaped in 36–52 ms |
| group_many | csr-lance | between batches | 0.69–0.91 | 0.69–0.91 | 1,722–1,816 | 296–299 | stopped at the deadline ×3 |
| group_many | csr-lance | row cap | 0.69–0.82 | 0.69–0.82 | 1,722–1,791 | 294–300 | row cap ×3 |
| group_many | csr-lance | timeout | 0.25–0.35 | — | 785–813 | 245–250 | timeout raised ×3 |
| group_many | csr-lance | close other thread | — | — | — | — | hung (killed at the 30 s guard) ×3 |
| group_many | csr-lance | kill | — | — | — | — | killed, reaped in 49–68 ms |
| group_many | csr | row cap | 0.39–0.67 | 0.39–0.67 | 1,626–1,688 | 3,161–3,166 | row cap ×3 |
| group_many | csr | timeout | 0.25–0.54 | — | 491–940 | 3,113–3,117 | timeout raised ×3 |
| group_many | csr | close other thread | — | — | — | — | hung (killed at the 30 s guard) ×3 |
| order_all | lance | between batches | 0.32–0.32 | 0.32–0.32 | 377–448 | 358–372 | stopped at the deadline ×3 |
| order_all | lance | row cap | 0.17–0.25 | 0.17–0.25 | 411–457 | 319–336 | row cap ×3 |
| order_all | lance | close other thread | — | — | — | — | SIGABRT ×2; SIGSEGV |
| order_all | lance | kill | — | — | — | — | killed, reaped in 25–27 ms |
| order_all | lance | watchdog | 0.10–0.13 | — | — | — | killed 6–25 MB past the cap, reaped in 34–36 ms |
| order_all | csr-lance | between batches | 0.27–0.37 | 0.17–0.35 | 432–454 | 318–417 | stopped at the deadline ×3 |
| order_all | csr-lance | row cap | 0.18–0.21 | 0.16–0.18 | 448–463 | 307–378 | row cap ×3 |
| order_all | csr-lance | timeout | 0.27–0.27 | 0.18–0.18 | 448–456 | 373–408 | timeout raised ×3 |
| order_all | csr-lance | close other thread | — | — | — | — | SIGABRT ×3 |
| order_all | csr-lance | kill | — | — | — | — | killed, reaped in 48–80 ms |
| order_all | csr | row cap | 0.11–0.17 | 0.11–0.17 | 264–267 | 3,197–3,248 | row cap ×3 |
| order_all | csr | timeout | 0.25–0.25 | 0.10–0.12 | 271–274 | 3,242–3,317 | timeout raised ×3 |
| order_all | csr | close other thread | — | — | — | — | SIGSEGV ×3 |
| select_all | lance | between batches | 0.25–0.25 | 0.11–0.15 | 636–716 | 230–238 | stopped at the deadline ×3 |
| select_all | lance | row cap | 0.08–0.16 | 0.08–0.15 | 522–609 | 220–222 | row cap ×3 |
| select_all | lance | close other thread | — | — | — | — | SIGSEGV ×3 |
| select_all | lance | kill | — | — | — | — | killed, reaped in 46–62 ms |
| select_all | lance | watchdog | 0.08–0.11 | — | — | — | killed 17–35 MB past the cap, reaped in 36–54 ms |
| select_all | csr-lance | between batches | 0.31–0.35 | 0.11–0.15 | 682–696 | 271–273 | stopped at the deadline ×3 |
| select_all | csr-lance | row cap | 0.17–0.33 | 0.08–0.23 | 594–655 | 262–266 | row cap ×3 |
| select_all | csr-lance | timeout | 0.34–0.35 | 0.08–0.13 | 675–734 | 264–278 | timeout raised ×3 |
| select_all | csr-lance | close other thread | — | — | — | — | SIGSEGV ×3 |
| select_all | csr-lance | kill | — | — | — | — | killed, reaped in 50–66 ms |
| select_all | csr | row cap | 0.00–0.00 | 0.00–0.00 | 10 | 3,109–3,115 | row cap ×3 |
| select_all | csr | timeout | 0.05–0.07 | 0.00–0.00 | 11 | 3,108–3,117 | answered whole before the deadline ×3 |
| select_all | csr | close other thread | 0.05–0.08 | 0.00–0.00 | 10 | 3,109–3,111 | answered whole before the deadline ×3 |

- **Nothing an engine offers stops a blocking operator before its first batch except lance-csr's `timeout`.** Between
  batches and at a row cap, `GROUP BY text` ran to its first batch (0.69 to 0.96 s) and peaked 1.7 to 1.8 GB over its
  start, whatever the deadline; lance-csr's `timeout` stopped it at 0.25 to 0.35 s (cooperative, as the viewer's search
  for paths in a graph relies on: 0.29 s late at the worst, on the whole-table engine 0.54 s), its memory back to its
  start plus 45 to 55 MB within 0.5 s and its CPU stopped.
- **A row cap does not bound a scan's memory.** `SELECT *` stopped at 16,384 rows peaked 520 to 610 MB over its start on
  `lance` and 590 to 660 MB on `csr-lance`, having read 360 to 890 MB of the table's files in 0.08 to 0.33 s: the scan
  reads ahead on every core (20 here) before the first batch is taken. The readahead knobs (Lance's scanner's
  `batch_readahead`, `fragment_readahead`, `io_buffer_size`) are not exposed by `LanceDataset.sql` (only `batch_size`
  and `batch_size_bytes`) nor by lance-csr's `SqlEngine`; neither engine exposes DataFusion's memory pool, so neither
  can be told a memory bound.
- **Closing a reader from another thread is never safe.** `lance` crashed in every run on m10 (SIGSEGV 7 times, SIGABRT
  twice, 9 runs); `csr-lance` hung for good on the aggregation (the reading killed it at its 30 s guard), aborted on the sort and
  segfaulted on the stream; the whole-table engine hung on the aggregation and segfaulted on the sort. A door must never cancel that
  way.
- **A process is killed in 25 to 80 ms**, measured from the kill to the process reaped, and every byte it held goes with
  it. The watchdog at 10 ms killed every query that passed the slot 70 to 154 ms after it started, 0 to 35 MB past the
  cap; `GROUP BY text`, the fastest to grow, gains about 3 GB a second.
- **An address-space limit cannot be the bound.** A process that has run one trivial query maps 1.7 GB with the media
  image's allocator settings (3.8 GB without them) against 165 to 200 MB resident, so `RLIMIT_AS` at a slot would refuse
  every query; at 16 GiB it bounded the host and no case reached it.
- On m1 the aggregation ends in 0.10 to 0.18 s, before the deadline (`stop-…-group_many-scale_m1.json`, the one
  query stopped there): the stops say nothing at a million rows, and the watchdog never fired (peak 183 to 194 MB over
  the start).

### What refuses a write

Each statement run once on each engine against a scratch shallow clone of `scale~m1`'s `chunks` (`writes-<engine>.json`;
the clone's version and the file the statement names read afterwards, and `scale~m1`'s own version, 3 before and after):

| Statement | `lance` (`LanceDataset.sql`) | `csr-lance`, `csr` (lance-csr `SqlEngine`) |
|---|---|---|
| `INSERT`, `UPDATE`, `DELETE`, `WITH … INSERT` | refused at planning ("not implemented … for this table" / "for Base table") | refused at planning ("DML not supported") |
| `CREATE TABLE … AS`, `CREATE VIEW`, `DROP TABLE`, `CREATE EXTERNAL TABLE … LOCATION '/etc/hostname'` | **run**: answer no rows, change no table (the session is the call's) | refused ("DDL not supported") |
| `COPY (…) TO '<path>' STORED AS CSV` or `JSON`, after a `/* comment */`, or under `EXPLAIN ANALYZE` | **run: the file is written**, its directory made if missing | refused ("DML not supported: COPY"), `EXPLAIN COPY` too |
| `EXPLAIN COPY …` | run (plans only, writes nothing) | refused |
| `SET datafusion.execution.batch_size = 1` | run | refused ("Statement not supported: SetVariable") |
| two statements (`CREATE EXTERNAL TABLE …; SELECT * FROM host`) | refused ("only supports a single SQL statement") | refused |
| `SELECT * FROM '/etc/hostname'`, `FROM 'http://…'` | refused (no such table: DataFusion's file and URL tables are off) | refused |
| `read_csv('/etc/hostname')` | refused (no such table function) | refused |
| `EXPLAIN ANALYZE SELECT …` | **runs the query** | **runs the query** |

**`LanceDataset.sql` is not read-only**: it writes a file anywhere the process may write, by a statement no prefix
check catches (a comment, `EXPLAIN ANALYZE`), and so a door over it would need a parser of its own in front. lance-csr's
planner refuses every statement that is not a query, by its kind, before anything runs. Neither reads a path or a URL a
query names. `EXPLAIN ANALYZE` is a query that runs to its end and answers its plan, so it is held to the same deadline
and slot or refused. The hybrid search table function `hybrid(…)` that `lance_docs` documents for `Dataset.sql` is not in
pylance 15.0.0 ("table function 'hybrid' not found"); `contains_tokens` is registered by `LanceDataset.sql` only (lance-csr:
"Invalid function"), and does not use the full-text index there: its plan is a `LanceRead` of the whole `text` column
with the function as a refine filter, 563 MB read and 3.0 s at 10M.

### The engine, and the bounds a Query door runs under

**lance-csr's `SqlEngine` over the dataset's tables as Lance datasets opened by URI, scanned in place**, each query in a
process of its own that the viewer kills at its memory slot, its deadline or the person's cancel.

Against the four facts:

- **Lance-idiomatic.** It is DataFusion over Lance's own scanner, the engine #151 names: the plan is Lance's `LanceRead`
  with the projection and the filter pushed down and a BTREE index used (`ScalarIndexQuery`), its time and memory within
  the spread of `LanceDataset.sql`'s on every query (table above), and a join scans both tables in place where
  `LanceDataset.sql` reads the other side whole into memory. `LanceDataset.sql` is Lance's own API but not a read-only
  one (it writes files), has no deadline and crashes on a cross-thread close; the FFI provider does not run.
- **Zero trust.** The planner refuses writes, definitions, settings, `COPY` and a second statement by their kind,
  before a byte is read, and no query reaches a path or a URL; the door still admits only what it asked the planner for
  (a query plan) and the tables of the one dataset the person may read. The tables are opened as the caller, on the
  credentials their source gives, and the child process would be handed those on its stdin, never in its environment.
- **Cloud native.** No new workload and no new dependency: lance-csr is in the viewer's image for the graph. The
  child process is a viewer's own, as `derive`'s decodes are `derive`'s (`services/derive/src/derive/decodes.py`), and
  its memory is counted in the pod's limit like a derived build's.
- **GitOps.** Its bounds are the chart's values, rendered into settings the budget checks at start.

The bounds, from the pod's budget (`workbench.media.memory`, the chart's 2,048 MiB viewer):

- **Memory: a query takes one of the viewer's derived build slots (352 MiB, `workbench.build_slots`), or is refused with
  503 and Retry-After, and its process is killed when its resident set passes 352 MiB.** A query's process starts at
  192 to 200 MB with lance-csr imported and its tables opened (the start the m10 table names); every query that holds no
  sort, no group per row and no unbounded stream peaked at most 85 MB over that at 10M rows (count, filtered counts
  with and without an index, a filter with LIMIT, 20 groups, ORDER BY with LIMIT, the join, the vector column, the blob
  descriptions), so 352 MiB in all holds it with about 65 MiB to spare (the watchdog here was read at 352 MiB over the start,
  so its overshoot holds for a cap on the whole process). The rest (a sort with no LIMIT, 450 MB; a group a
  row, 1.8 GB; `SELECT *`, 0.6 to 0.7 GB even under a row cap; `contains_tokens` over every row, 400 MB) cannot be bounded inside the engine, and are stopped at
  the slot by the kill (measured: within 35 MB of it, reaped in 34 to 54 ms), the person told the query passed its memory
  bound of 352 MiB. Sharing the slot with the derived builds costs no memory; a slot of its own costs what a second
  build does (`chart/values.yaml`: two sources' pairs then get 2.0 MiB of cache each).
- **Time: 15 s, the derived views' deadline (`viewer.services.derived_views.DEADLINE_SECONDS`)**, as lance-csr's
  `timeout`, which stops even a blocking operator within 0.1 to 0.3 s and frees its memory; the process is killed at
  the deadline and 2 s more if it has not answered. On 20 cores every query here but the full-text count (3.0 s) answers
  within 1.2 s at 10M rows; on one core, as the pod runs, within 5 s (below).
- **Rows and bytes: at most 10,000 rows and 16 MiB of Arrow answered**, read from the engine's stream and the stream
  dropped at the first that is reached, the answer saying which stopped it. These bound the answer, not the engine's
  memory (above).
- **Cancel: the viewer kills the query's process** when the person cancels or leaves (a closed request), never closing
  the reader from another thread.
- **Refused before the engine runs**: anything lance-csr's planner does not plan as a query (it names the statement's
  kind), `EXPLAIN ANALYZE` unless it is held to the same bounds, and a table name the dataset does not hold. A table
  must reach the engine opened by its URI, or the engine reads it whole (3.1 GB at 10M): a door that hands it a
  namespace-opened dataset is refused by the slot at its first table.

### On one core

The viewer's pod is given one CPU (`chart/values.yaml`, `limits: { cpu: "1" }`). The same queries on `scale~m10`,
`lance`, each process pinned to one CPU (`--cpus 1`, `taskset -c 0`; `query-lance-<query>-scale_m10-cpus1.json`):

| Query | Engine | Cold ms | Warm ms | Peak MB over start, cold / warm (max) | Rows | Answer MB | Read MB | Plan |
|---|---|---|---|---|---|---|---|---|
| count | lance | 2 (2–3) | 1 (1–1) | 10 / 0 (10) | 1 | 0.0 | 0 |  |
| count_indexed | lance | 5 (4–9) | 2 (2–2) | 15 / 0 (15) | 1 | 0.0 | 0 | index, pushed down |
| count_fts | lance | 4,631 (4,606–4,653) | 4,593 (4,467–4,764) | 380 / 356 (380) | 1 | 0.0 | 563 | pushed down |
| count_unindexed | lance | 121 (118–142) | 116 (114–122) | 53 / 39 (53) | 1 | 0.0 | 38 | pushed down |
| filter_limit | lance | 44 (35–51) | 38 (36–40) | 64 / 41 (66) | 100 | 0.0 | 51 | pushed down |
| group_few | lance | 261 (259–263) | 256 (255–264) | 51 / 38 (51) | 20 | 0.0 | 38 | pushed down |
| group_many | lance | 3,064 (2,938–3,351) | 2,755 (2,734–3,144) | 1,641 / 1,624 (1,642) | 10,000,000 | 909.7 | 563 | pushed down |
| order_limit | lance | 131 (131–138) | 126 (124–132) | 64 / 51 (64) | 100 | 0.0 | 51 | pushed down |
| order_all | lance | 1,967 (1,949–2,086) | 1,905 (1,840–1,996) | 243 / 50 (243) | 10,000,000 | 227.8 | 51 | pushed down |
| join | lance | 89 (89–97) | 84 (78–86) | 18 / 2 (18) | 20 | 0.0 | 1 | pushed down, memory scan |
| select_all | lance | 2,864 (2,742–2,868) | 2,556 (2,438–2,951) | 625 / 620 (639) | 10,000,000 | 2,833.0 | 1,890 | pushed down |
| vector | lance | 19 (19–20) | 14 (13–15) | 26 / 13 (26) | 1,000 | 0.1 | 13 | pushed down |
| blob | lance | 3 (2–4) | 2 (2–2) | 8 / 0 (8) | 100 | 0.0 | 0 | pushed down |

On one core every query here answers within 5 s at 10M rows (the full-text count 4.6 s, the group a row 3.1 s, the
whole table 2.9 s); the 15 s deadline is three times the slowest. Memory barely moves with the cores: the bounded
queries peak 8 to 66 MB, the whole-table stream still 625 MB and the group a row 1.6 GB; only the sort with no LIMIT
drops, to 243 MB, which with the process's start still passes 352 MiB. `scale~m1f`'s 500 small fragments stream the
whole table at 42 MB over the start against `scale~m10`'s 630 MB in ten fragments of a million rows: what a stream
holds follows how much of the table Lance reads ahead, not the rows answered.

### What was not measured

- **An object store, through `make sql-readings`.** Its cases read the local disk; § On an object store below was read by
  hand. A credential renewed while a query runs is not read: a query is over in 17 s, and a vend lasts minutes.
- **A process forked from the viewer or a pooled one.** The child here is a new Python (165 to 200 MB before its query);
  a door's own child may differ, and the slot holds what is measured.
- **Readers at once.** One query at a time; the slots make a second wait or be refused.
- **The OS page cache dropped.** Cold is the engine's cold, not the disk's.
- **The pod's CPU limit as a cgroup quota.** The one-core reading pins the process to one CPU (`taskset`), which the
  engines' thread pools size themselves by; a quota of one CPU over 20 visible is not the same and is not read.
- **The readahead knobs and DataFusion's memory pool**, which neither engine exposes in Python.
- **Stops on m1 beyond the aggregation, and on `m1f`**; `csr-lance` and `csr` on `m1f`; `csr` (whole tables) was not stopped by kill or watchdog,
  having held 3.1 GB before its query.
- **`csr-lance` on one core**: the one-core reading is `lance`'s; on 20 cores the two are within each other's spread.
- **Vector distance in SQL** (`array_distance` and similar): the vector query projects the column, filtered and limited.

### On an object store, on a vended credential

A lakehouse's tables lie on an object store and are read on the session credentials its catalog vends, so what a URI open
reads there was measured before the Query door was built on it (#152, 2026-12-22, by hand, not by `make sql-readings`):
`scale~m1`'s `chunks` (223,530,465 bytes) and `documents` in the pinned RustFS, opened by `lance.dataset(uri, version=,
storage_options=)` on a session credential of its STS, through a proxy that counted the requests and the bytes the store
answered, each query in a new process held to one CPU as the door holds its own.

| Read | Requests | Bytes | Resident at its peak |
|---|---|---|---|
| the engine built over both tables, nothing asked | 8 | 11,187 | 170 MB |
| `count(*)` | 8 | 11,187 | 191 MB |
| `count(*) WHERE atlas_x > 10` | 11 | 4,081,927 | 205 MB |
| `… WHERE atlas_cluster = 7 LIMIT 100` | 19 | 5,523,140 | |
| `GROUP BY topic_l0` | 11 | 132,691 | |
| the join with `documents`, grouped | 17 | 266,376 | |

**A table opened by its URI on vended options reads what the query needs and no more**, as on a disk: the engine's build
reads the manifests, a count nothing else, and the rest the columns they name. Each took about 1.3 s, most of it the
process's start and the opens. The suite holds it on every run through a stand-in store that counts and judges the
credential (`services/viewer/tests/test_a_dataset_is_asked_in_read_only_sql.py`).

The order of an answer, on `scale~m1f` (500 fragments), 10,000 rows of each query from three processes of one CPU: the same
rows in the same order for a plain read, a filter, a grouping, a join, a `DISTINCT`, a `LIMIT` and an `ORDER BY` with ties;
other ones for a `UNION ALL`. On every core a grouping, a join, a `DISTINCT` and a union each differed from run to run.

## A graph asked in Cypher (#124)

A query in Cypher runs as one in SQL does, in a process of its own (ADR 0050), so what it costs was read of that process:
`python -m viewer.services.query_process` handed the job the viewer hands it, started from a bare process, its seconds from
its start to its end and the most it held resident, with nothing watching it. Read 2026-12-23 on the machine of the
readings above, lance-csr 0.20.0 and pylance 15.0.0, tables on the local disk, the one-minute load under 12 (by hand, not
by `make sql-readings`). Three graphs with keys of text: the demo's (3,000 entities, 4,968 relationships, 7,901 mentions,
11 passages), an entity's key 16 characters, and two written for this, of 200,000 entities with 1,000,000 relationships,
400,000 mentions and 40,000 passages, and of five times that, their keys 3 to 8 (`e-199999`). The first seven are the
questions the Query panel offers of the demo's graph (`frontend/app/src/lib/query/demo-questions.json`), the rest what a
person may ask of all of a graph. The median seconds of five runs (three on the larger two) and the highest peak:

| Question | 3,000 entities | 200,000 | 1,000,000 |
|---|---|---|---|
| Which are mentioned most? | 0.31 s, 176 MiB | 0.32 s, 177 MiB | 0.38 s, 191 MiB |
| How are they related? (any 50) | 0.32 s, 177 MiB | 0.51 s, 318 MiB | 1.26 s, **872 MiB** |
| What is one related to? | 0.29 s, 178 MiB | 0.37 s, 217 MiB | 1.12 s, **371 MiB** |
| Where is each found? (any 50) | 0.28 s, 177 MiB | 0.32 s, 193 MiB | 0.43 s, 280 MiB |
| What is found together with one? | 0.35 s, 211 MiB | 0.32 s, 182 MiB | 0.48 s, 208 MiB |
| What kinds are there? | 0.31 s, 177 MiB | 0.30 s, 176 MiB | 0.31 s, 182 MiB |
| Find by a word | 0.31 s, 178 MiB | 0.29 s, 179 MiB | 0.33 s, 187 MiB |
| the most related, of all | 0.26 s, 178 MiB | 0.88 s, 287 MiB | 3.00 s, **716 MiB** |
| two steps, from all | 0.29 s, 180 MiB | 1.75 s, **760 MiB** | 8.23 s, **2,923 MiB** |
| found together, of all | 1.30 s, **812 MiB** | 1.57 s, **625 MiB** | 9.29 s, **2,341 MiB** |
| one to three steps, from all | 0.27 s, 180 MiB | 4.56 s, **1,322 MiB** | stopped at 15 s, **3,487 MiB** |

What the door stops at 336 MiB is in bold.

- **About 0.3 s and 175 MiB are the process's own**: its start, its imports and the tables' opens. On the demo's graph every
  question offered costs that and nothing to be seen beside it, but for the one that counts each passage once, 211 MiB.
- **What a question costs follows the nodes it looks up, not the rows it answers.** One that starts from a node, or reads
  one node type, stays small on a million entities. One that joins every relationship to both its ends keeps every node to
  look them up in, whatever its `LIMIT`: any 50 relationships hold 872 MiB there. So the panel opens on the nodes mentioned
  most, whose drawing shows how those are related, and not on the relationships.
- **Longer keys hold more.** Any 50 relationships, among 1,000,000 that join 200,000 entities at random, hold 300 MiB with
  keys of 8 characters, 334 with 16, 367 with 24 and 410 with 36, a UUID's length (the most of seven runs each): with keys
  much past 16 characters that question is refused there.
- **The nodes returned beside their relationship cost more, and say nothing more.** Any 50 relationships returned as
  `a, a.name, r, b, b.name` hold 18 MiB more over 200,000 entities than as `a.name, r, b.name`, which is past the bound, and
  91 MiB more over a million (the most of eight runs each). `r` returned whole names both nodes, and draws them, so that is
  what the questions offered return.
- **Few passages make the worst case.** What is found together, over all, pairs every two entities of a passage: the demo's
  graph has 7,901 mentions in 11 passages and holds more than one of fifty times the mentions. The Graph panel's console
  offered it as an example and ran it in the viewer's own process, which bounded no query's memory.
- **A relationship asked for either way is read twice**, once in each direction: 371 MiB where one way holds 292.

## Many people at once (#157)

What Lance read of a source is one cache for everyone since #157 (ADR 0051), where each person had a cache of their own.
This is what that is worth, and how it is read again:

    make people-readings                                       # PEOPLE=1,10,50,100 PEOPLE_VISITS=read,label
    make people-readings PEOPLE_CODE=<another checkout>        # the services of another commit, installed there

`scripts/readings/people_readings.py` stands up two copies of each service, each held to its pod's processors and memory
(`chart/values.yaml`), over a stand-in lakehouse on the loopback: RustFS holding the 1M-row scale dataset, 20 ms before each
request, and a catalog at 60 ms a call that vends each person a storage key of their own. The people are signed in one by
one, arrive over ten seconds and do what the app does: list the datasets, open one, draw its map, search three times,
open an item, look at the tables; or, labeling, open their project, claim an item, open it, save eight times (four, when
the table below was taken), submit. The copies are new for every case, so each begins cold. One JSON a case, under
`perf-readings/<commit>/people/`. A recording on one machine, never a gate.

Read 2026-12-25, before at `39deb9b5` and after with this row, twice each, the runs pooled. Half of the people waited at
most the first number, 19 of 20 at most the second, in seconds. No step failed or was refused in any case.

| Step | | 1 person | 10 | 50 | 100 |
|---|---|---|---|---|---|
| list the datasets | before | 0.29 / 0.29 | 0.25 / 0.26 | 0.25 / 0.35 | 0.32 / 0.73 |
|  | after | 0.28 / 0.28 | 0.25 / 0.28 | 0.25 / 0.35 | 0.44 / 0.67 |
| open the dataset | before | 0.93 / 0.93 | 0.47 / 0.72 | 0.55 / 1.05 | 1.26 / 2.48 |
|  | after | 0.69 / 0.69 | 0.31 / 0.54 | 0.34 / 0.61 | 0.96 / 1.58 |
| draw the map | before | 1.27 / 1.27 | 1.09 / 1.18 | 1.17 / 1.74 | 3.30 / 4.47 |
|  | after | 1.10 / 1.10 | 0.73 / 0.96 | 0.76 / 1.15 | 2.23 / 2.82 |
| first search | before | 1.73 / 1.73 | 1.60 / 1.73 | 1.61 / 1.64 | 1.62 / 1.67 |
|  | after | 0.68 / 0.68 | 0.33 / 0.68 | 0.33 / 0.51 | 0.33 / 0.39 |
| later search | before | 1.68 / 1.69 | 1.02 / 1.62 | 1.02 / 1.62 | 1.04 / 1.64 |
|  | after | 0.19 / 0.68 | 0.19 / 0.37 | 0.19 / 0.33 | 0.19 / 0.35 |
| open an item | before | 0.28 / 0.28 | 0.27 / 0.35 | 0.28 / 0.35 | 0.68 / 1.15 |
|  | after | 0.24 / 0.24 | 0.20 / 0.27 | 0.19 / 0.22 | 0.20 / 0.22 |
| look at the tables | before | 0.01 / 0.01 | 0.01 / 0.01 | 0.00 / 0.01 | 0.00 / 0.25 |
|  | after | 0.00 / 0.00 | 0.00 / 0.01 | 0.00 / 0.01 | 0.00 / 0.01 |

| What 100 people asked of | before | after |
|---|---|---|
| the catalog, calls a person | 114 | 70 |
| the store, requests a person | 212 | 129 |
| the store, MiB a person | 18.6 | 10.6 |
| a viewer copy: processor seconds, most MiB held | 19.6, 345 | 15.3, 328 |
| a search copy: processor seconds, most MiB held | 14.0, 634 | 6.5, 345 |

- **A search no longer waits for what somebody else has read.** Five times faster at 50 and 100 people.
- **What a service holds no longer grows with who is there by a cache each**: a search copy at 100 people peaks at 345
  MiB, where it was 634.
- **The viewer is short of processor at 100, not of memory.** Its pod has one, and 100 people arriving in ten seconds use
  all of it: opening a dataset and drawing its map take two to three times what they take at 50, before and after. Listing
  the datasets took longer after (0.44 s against 0.32 s), though it asks what it asked before: the map's requests now come
  sooner, up to 192 of them in the first two seconds where up to 129 came, and the pod is held back for its processor longer
  (8 to 10 s in all, where it was 3 to 5).
- **Connections grew.** Each open signs through a store client of its own, which keeps its own connections: the four
  copies held 6,378 to the store at 100 people, where they held 4,501. Counted once each way on the host, not
  by the command. The development estate's pods may open 1,048,576 files each.
- **The first reads of a new viewer waited up to 8 s in 3 of 7 runs at 100 people**, until this row fixed it: each that came
  before the first had finished worked out the code's own revision (`answers.revision`), hundreds of small file reads, each
  handing the interpreter to another thread. It is worked out before a pod is ready now. In 6 runs since, the slowest single
  request took 0.98 s.

- **Not measured here**: more than one source (a second halves the room each cache has), a search by meaning or by both
  legs, pictures' links, and a key's renewal while people read.

**People labeling at once**, on the annotator's two copies:

| Step | | 1 person | 10 | 50 | 100 |
|---|---|---|---|---|---|
| open the project | before | 0.08 / 0.08 | 0.02 / 0.10 | 0.02 / 0.05 | 0.03 / 0.05 |
|  | after | 0.09 / 0.09 | 0.02 / 0.08 | 0.02 / 0.04 | 0.02 / 0.05 |
| claim an item | before | 0.07 / 0.07 | 0.02 / 0.04 | 0.02 / 0.03 | 0.03 / 0.06 |
|  | after | 0.05 / 0.05 | 0.02 / 0.03 | 0.02 / 0.04 | 0.02 / 0.05 |
| open the item | before | 0.27 / 0.27 | 0.25 / 0.27 | 0.26 / 0.27 | 0.26 / 0.31 |
|  | after | 0.26 / 0.26 | 0.23 / 0.26 | 0.23 / 0.25 | 0.24 / 0.27 |
| save the draft | before | 0.03 / 0.29 | 0.02 / 0.27 | 0.02 / 0.27 | 0.03 / 0.27 |
|  | after | 0.02 / 0.27 | 0.02 / 0.25 | 0.02 / 0.25 | 0.02 / 0.24 |
| submit | before | 0.03 / 0.03 | 0.02 / 0.03 | 0.02 / 0.03 | 0.02 / 0.03 |
|  | after | 0.03 / 0.03 | 0.02 / 0.03 | 0.02 / 0.03 | 0.02 / 0.03 |

Nothing was slow and nothing refused. The slowest saves (0.23 s) are a person's first on a copy, which asks the catalog about the
item's table; the others take 0.02 s. A copy peaked at 221 MiB of its 2,048.

**A page of pictures.** `POST /api/signed-media` asked the catalog two questions a picture, one after another, and now asks
two for the whole page. The other half stands: each picture is still found by three reads of the store, one picture after
another. Read on the suite's store at 20 ms and catalog at 60 ms with one question a picture (a lakehouse asks two): 24
pictures took 3.86 s and take 1.86 s, 12 took 1.93 s and take 0.97 s.

## Live updates with many people (#174)

What a save waits for while a hundred people work in one project with its live updates open (ADR 0040), against the same
visit with nobody following them:

    make live-readings                                         # LIVE=off,on LIVE_ITEMS=0,100000 LIVE_PEOPLE=100
    make live-readings LIVE_CODE=<another checkout>            # the services of another commit, installed there

It is the labeling visit of `people-readings`, on the same two annotator copies of a pod's processor and memory: each
person opens the project, claims an item of their own, opens it and the walk of their claims, saves it eight times and
submits it. With live updates on, each also holds the project's stream and reads what the open canvas reads when it is told
of a change. `LIVE_ITEMS` puts that many untouched items more in the project. `LIVE_PAGES` is how many
more people only have the project's Items open meanwhile, each reading what that page does of the changes. Each case starts under a one-minute load of 6
on new copies, and one JSON a case goes to `perf-readings/<commit>/live/`. A recording on one machine, never a gate.

Measured 2027-01-01, two rounds of each, in seconds: the median of 800 saves, and the time 95 in 100 were within. "Before" is
the code at `cffe0cda`, read by the same visits with its own open canvas's reads (each asked for its whole walk on every
change): those are `frontend/app/perf/people.ts` as of `3adb6d6b`, and the command above, whose visit reads as the page
does now, gives other numbers on that code. "After" is #174's. Each pair of numbers is the two rounds.

| The project | Live updates | Save, median, before | after | Save, 95%, before | after |
| --- | --- | --- | --- | --- | --- |
| 100 items | off | 0.020, 0.021 | 0.021, 0.020 | 0.24, 0.25 | 0.24, 0.24 |
| 100 items | on | 0.82, 0.98 | 0.021, 0.021 | 1.45, 1.58 | 0.25, 0.25 |
| 100,100 items | off | 0.052, 0.056 | 0.041, 0.044 | 0.28, 0.31 | 0.26, 0.27 |
| 100,100 items | on | 5.17, 9.92 | 0.055, 0.057 | 7.91, 14.19 | 0.28, 0.31 |

At 100,000 items a save with live updates on takes 1.3 times what it takes with them off, where it took 100 to 180 times as
long. The host was shared: the two slowest cases before ended under a one-minute load of 23 and 24, part of it their own.

An open canvas reads nothing of other people's items now, so what still reads is a project's Items page. With a hundred
more people who only have it open (`LIVE_PAGES=100`; no reading before, since the old page's reads were not in the visit):

| The project | Save, median | Save, 95% | Claim, median |
| --- | --- | --- | --- |
| 100 items | 0.025 | 0.29 | 0.06 |
| 100,100 items | 0.047, 0.081 | 0.35, 0.48 | 0.16, 1.02 |

What was tried on that case, in order, each read once at 100,100 items by the median claim: 8.07 s as first written; 4.53 s
once an answer about named items counted those alone and a project's counts read no page and no untouched item; 0.16 s and
1.02 s once a page rests ten times as long as its last answer took. Both annotator copies were at their one processor in the
first two. The stores' processor seconds a case records count every PostgreSQL of this user on the host, so they say
nothing where another runs.

Not measured: a hundred Label grids open at once, whose pages ask for an item's work at each save too; the browser's own work.

## An item's published labels (#163)

What opening an item costs more while a publish's labels are shown on it, on a publish of 1,000,000 labels.

    make label-readings                                        # LABEL_STORES=disk,s3 LABEL_CATALOG=<root>

`scripts/readings/label_readings.py` writes a publish of ten labels on each of 100,000 items with the annotator's own schema,
metadata and write size, once, in two copies: as a publish leaves it, and with a `LABEL_LIST` index on `item_keys`, the
column an item's labels are found by. It asks the viewer's doors for one item with a viewer that never opened the table
(first), for twenty others (each a new item), for the last of them again, for the labels of three whole documents (as a
recording or a film asks), for the list of publishes, and for the count of labels whose item is gone. On the store, a
stand-in catalog waits 60 ms before each call and the proxy waits 0 or 20 ms before each request. The viewer runs in the
reading's own process, so no network lies between a browser and it.

Read 2026-12-25 on the shared development machine (its one-minute load from 5 to 7), three runs; the middle one, ms. On
the store the runs lie within a sixth of it, on the disk within a half.

| Where | Table | First item | Twenty others, half within | most | Again | A document's | Requests to the store, first / other / a document's | List | Labels of missing items |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| disk | as written | 162 | 61 | 67 | 6 | 85 | | 43 | 144 |
| disk | with an index | 88 | 26 | 28 | 7 | 88 | | 34 | 175 |
| store, 0 ms | as written | 239 | 120 | 131 | 66 | 159 | 154 / 35 / 38 | 258 | 307 |
| store, 0 ms | with an index | 232 | 90 | 104 | 66 | 156 | 48 / 11 / 38 | 362 | 287 |
| store, 20 ms | as written | 474 | 187 | 202 | 66 | 243 | 154 / 35 / 38 | 330 | 788 |
| store, 20 ms | with an index | 536 | 213 | 226 | 65 | 255 | 48 / 11 / 38 | 369 | 771 |

- **Going back to an item costs one call of the catalog**, 60 ms of the 66: the labels table is held open for the person
  and their answer kept, and each request still asks once whether the table stands and is theirs to read. That call is in
  every other number of the store's too.
- **An item's rows are found in the publish's 29 fragments together** (`workbench.lancekit.scans.scan_options`). One fragment after
  another, the same 29 requests took 690 ms on the 20 ms store, not 71, and held as much (19 and 20 MiB), its keys being
  1 MiB. On long keys more files ahead hold more: 16 files of 293 MiB of keys in all held +66 MiB one ahead, +108 at the 3
  they are read at and +94 at 16; of 791 MiB, +129 to +135 at the 1 they are read at and +202 at 16. So past 64 MiB of keys the files ahead are as many
  as hold 64 MiB.
- **Labels are read one a batch**, so no writer of a table decides what a read holds (`docs/design/data-path.md` § An item's
  published labels). Items of 5, 50 and 1,000 labels among 18,000 others, in files of 3,000 rows, the middle of nine reads:
  88, 121 and 193 ms on the 20 ms store in batches of growing size, and 87, 102 and 283 ms one a batch; on the disk 55, 55
  and 74 ms, and 50, 60 and 226 ms.
- **A publish writes no index, and none is proposed.** On the 20 ms store an index makes an item no faster (213 ms, not
  187): it asks for less, but in more round trips one after another. On the disk and a store that answers at once it saves
  30 to 40 ms. Lance's guide says of `LABEL_LIST` that it is "Not intended for arbitrary high-cardinality arrays"
  (`lance_docs/lance/guide/scalar_indexing.md`), which item keys are. Where a table has one the read uses it as it stands.
- **A whole document's labels use no index**: they are found by the start of a key, which no index of Lance's over a list
  answers, so each read goes through the publish's keys.
- **The count of missing items peaked at 115 MiB** over what the pod held, on 1,000,000 items labelled, half of them gone,
  in 2.1 s from the disk; it holds 16 bytes an item, and never a key.

Not measured: more than one reader at once, a publish larger than a million labels, and a real object store.

## A publish and an export of any size (#91)

What publishing and exporting a project cost the annotator that writes it, and a person who saves meanwhile.

    make publish-readings                                      # PUBLISH_LABELS=50000,1000000 PUBLISH_EACH=20

`scripts/readings/publish_readings.py` makes a project of accepted boxes, 20 an item, runs one annotator in a control group
with a pod's limits (1 CPU, 2,048 MiB), and has it publish to a stand-in lakehouse, export to the pinned RustFS, and do both at
once, while one person saves an item of another project about eight times a second. It reads the group's anonymous memory ten
times a second, and each save's wait in a process of its own.

Read 2027-01-01 on the shared development machine, **each case once**, so a figure's spread is not known. Before is `e3ed2153`,
which read a whole project into memory and exported inside the request, at a one-minute load from 1.2 to 2.8; after is
`c43ea480`, at 3.1 to 5.0. The JSON is `docs/perf-baselines/2027-01-01-publish/`. Memory is MiB before the run and at the most;
waits are ms.

| Labels | Run | Before: ended | memory | longest save | After: ended | memory | save, half within | longest |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 50,000 | publish | 1.8 s | 147 to 539 | 1,037 | 2.7 s | 144 to 196 | 19 | 88 |
| 50,000 | export | 1.9 s | 147 to 524 | 1,195 | 2.8 s | 144 to 186 | 21 | 110 |
| 50,000 | both | 3.9 s | 147 to 887 | 2,847 | 5.5 s | 144 to 206 | 21 | 119 |
| 1,000,000 | publish | killed after 5.8 s | 148 to 2,019 | killed | 50.6 s | 144 to 216 | 22 | 157 |
| 1,000,000 | export | killed after 6.1 s | 147 to 2,019 | killed | 49.5 s | 144 to 237 | 25 | 186 |
| 1,000,000 | both | killed after 3.9 s | 147 to 2,032 | killed | 76.7 s | 144 to 257 | 99 | 308 |
| 200,000 in items of 10,000 | publish | not read | | | 12.4 s | 144 to 251 | 111 | 232 |
| 200,000 in items of 10,000 | export | not read | | | 11.6 s | 144 to 261 | 109 | 270 |
| 200,000 in items of 10,000 | both | not read | | | 18.4 s | 144 to 340 | 224 | 461 |

With nothing running, half the saves took 15 to 18 ms and the longest 54.

- **A run holds a bounded part of its project**: a part of the items (4 MiB as stored, or one item where it is larger), one
  batch as Arrow, and its bytes as they are sent. Twenty times the labels took a publish from 52 to 72 MiB and an export from 42
  to 93, where before each grew until it was killed. One run held 117 at the most, on items of 10,000 boxes, which are 5.6 MiB
  each as stored, of the 8 an item may be.
- **The largest items** were read apart, as one run's two readings of one item in a process of its own, six times each
  (`after/largest-items.txt`): one polygon of 8.0 MiB took 100 to 164 MiB more, 10,000 boxes with 10,000 links 71, and one text of
  7.6 MiB 26. The polygon's 164 is a moment while its two million numbers are parsed, which a reading every 2 ms does not always
  meet. Each run is given 176 MiB of the pod's budget (`annotator.core.config.RUN_BYTES`), and its Lance session 16 more.
- **No save waited 500 ms.** The pod has one CPU, which a run keeps busy in a thread, so a save beside one shares it. The longest
  was 461 ms, beside a publish and an export of items of 10,000 labels at once.
- **What a part freed is given back after each part**, since the allocators keep it otherwise, in each thread that parsed one.
- **A part is found by its first item**, and then joined to the drafts: joined first, the query reads every draft before the part.
- **A run takes longer than before on a small project** (2.7 s, not 1.8, for 50,000 labels), since it reads each item twice. The
  machine was busier when the after was read, one sample each, so how much longer is not known.

Not measured: a real lakehouse and a real object store, which answer slower and so leave the CPU freer, and more than one person
saving.

## A page of long cells

What a request holds, and how long it takes, where rows' cells are read a few at a time (`workbench.lancekit.cells`,
`docs/design/data-path.md` § A few rows' cells) and where they were read together. Read 2026-12-26 on pylance 15.0.0 with the
media image's allocator settings, on the shared development machine.

**What it holds**, the peak past what the process held before, MiB: 2,000 small rows and 16 cells of 40 MiB among the first 50,
of one letter repeated (1.6 MB on disk for every table) and of random text (333 MiB a table), each door in a process of its own, and
for what it holds now on two CPUs, since a slow reader is what lets Lance decode ahead of it.

| Door | Repeated, before | now | Random, before | now |
| --- | --- | --- | --- | --- |
| a plain table's page of 50, of 200 | 239, 239 | 45, 84 | 664, 664 | 63, 63 |
| sorted, filtered by a number | 242, 240 | 48, 46 | 668, 666 | 65, 63 |
| sorted by the long column, which the 256 rows its width is judged by meet | 1,982 | refused | 2,315 | refused |
| filtered by the long column | refused | refused | 974 | refused |
| found by a word, similar rows, one row | 10, 45, 39 | 7, 48, 42 | 671, 66, 60 | 8, 67, 62 |
| a page of lists | 519 | 114 | 851 | 83 |
| a profile; an atlas, a graph or a tree set up on it | 1,280 | 86 | 1,279 | 66 |
| a described dataset's rows | 1,163 | 55 | 1,161 | 63 |
| its documents, one document | 841, 160 | 44, 41 | 841, 161 | 62, 61 |
| a document's parts | 2,564 | 51 | 2,562 | 62 |
| 50 selected points' rows, 50 items' rows by key | 4,484 | 105 | 4,483 | 93 |
| an item's neighbours | 1,016 | 101 | 1,343 | 69 |
| the suggested description | 119 | 42 | 119 | 62 |
| 200 hits of a search by words, the 16 among them | 6,076 | 202 | past the 12 GiB it was given | 194 |
| the words a graph's passages are looked for in, a document's | 1,279 | 44 | 1,278 | 63 |
| a plain binary cell of 320 MiB behind a media link, refused | 959 | 640 | 959 | 640 |

**The worst that is left**: the 16 cells of random text lying together after 34 short rows, a page of 50 and of 200 rows, holds 540 and
498 MiB of a table of 2,000 rows (two, 4, 8 and 16 rows are short, and the next 16 are asked for by them), and up to 700 MiB of one
of 400,000, whose average is small, so that the first step holds them all. The repeated text there holds 83 and 166 MiB.

**What it costs a table of short cells**, the 1,000,000-row scale dataset, each request a new one, the middle of 40 reads on
the disk and of 12 on the store of `scripts/readings/scale_store.py` at 20 ms a request; the last line is a table of 1,200 pages of
140 KB of text each.

| Request | Disk, before | now | 20 ms store, before | now |
| --- | --- | --- | --- | --- |
| a plain table's page of 50 | 7.2 | 9.3 | 55 | 59 |
| of 200 | 7.8 to 8.6 | 10.5 to 12.5 | 58 | 61 |
| a described dataset's rows, 50 | 10.2 | 11.1 | 79 | 83 |
| its documents, 24 | 6.7 | 9.1 | 54 | 56 |
| 50 selected points' rows | 8.3 | 11.2 | 103 | 107 |
| 1,000 selected points' rows | 13 | 33 | 109 | 129 |
| a search's 50 hits | 13 | 15 | 133 | 140 |
| a search's 200 hits | 13 | 18 | 94 | 101 |
| a profile, the first | 56 | 94 | 119 | 168 |
| a page of 50 rows of 140 KB each | 23 | 40 | 72 | 200 |

- **A batch costs about 0.05 ms**, which is a page's 2 to 3 ms.
- **A page of long rows is asked for in steps** of 2, 4, 8, 16, 16 and 4 rows, a round trip each. Steps of up to 32 rows took one
  round trip less, 176 ms on the store, and could hold twice as much.
- **One long row makes the three steps from it on small.** A page of 200 such rows with one of 24 MiB at the twenty-first takes 20 reads,
  659 ms on the store and 177 on the disk. Were it remembered to the page's end it would be 174 reads, 4,482 ms and 505.
- **A sort's long cells are looked for in 256 rows alone.** 16 repeated texts of 40 MiB that lie between them, among 2,016 rows, are
  sorted, holding 2.0 GiB for a page of 50. The longest `octet_length` of the column, streamed, takes 64 ms of the 1,000,000 short
  texts whose sort takes 66, and holds 1.3 GiB of those 16 itself; four rows a batch it holds 0.3 GiB and takes 0.45 s of 100,000 rows.
- **The words a graph's passages are looked for in** take about 15 ms more for 1,000 rows of the named documents: 166 ms, not 20, for 10,000.

Not measured: many readers at once, and a real object store.

## A film read in ranges (#105)

Each range of a film, a recording or a picture that a table holds asked the store three times in a row: twice to find the
cell, once for its bytes. The viewer keeps the cell's handle now, and asks for the bytes alone. Read 2026-12-26 on pylance
15.0.0: the signed media door in one process, over a 96 MiB blob in the pinned RustFS behind the proxy of
`scripts/readings/scale_store.py`, 30 ranges a figure, the middle one, in milliseconds. By hand, not by a command.

| A store request waits | a 1-byte range, before | now | a 1 MiB range, before | now |
| --- | --- | --- | --- | --- |
| 0 ms | 7.6 | 6.2 | 11.6 | 7.4 |
| 5 ms | 26 | 11 | 28 | 13 |
| 20 ms | 72 | 27 | 74 | 28 |
| 50 ms | 164 | 57 | 164 | 58 |

- **A jump in a film** makes about one such request on the film #105 read (`frontend/app/perf/films.ts`' far jumps), where
  the jump took 450 to 550 ms, mostly decoding: at 20 ms about 45 of them are saved. No jump was timed again with the handle
  kept.
- **A waveform or a spectrogram** gains more: `derive` reads the whole recording through this door, 1 MiB after another. The
  96 MiB took 7.1 s at 20 ms and takes 2.7 (291 store requests, now 97); at no delay 1.0 and 0.7 s.
- **What it holds**: 4.5 KiB a kept cell, 2,000 of them measured, each read once.
- **On the development estate it is not felt.** The viewer's own requests there take 0.74 ms on average (2,053 GETs in seven
  days, 99.9% under 5 ms, by Lance's `lance_object_store_request_duration_seconds`). By the viewer's traces of the same days
  a page picture took this door 9.9 ms (the middle of 172), of which the lookup now spared was 2.4 (`lance.scan`) and 1.1
  (`lance.blob`).

Not measured: many people playing at once, and a real store across a network.

## A cache on disk, or a read service in Rust (#158)

What either could save, read before anything is built. Read 2026-12-26 on pylance 15.0.0 and lance-csr 0.20.0, by hand:
the scale datasets' `chunks` in the pinned RustFS behind a proxy that waits 20 ms a request, each case three new processes,
the middle one. **No disk cache was built.** One already filled is stood in for by a proxy that does not wait for the files
it would hold: the index's alone, or every file but the `_versions/` that say which version is the newest. Its bytes still
cross the loopback, so a real one may be a little faster or slower.

| Milliseconds | As today | The index on disk | Every file on disk |
| --- | --- | --- | --- |
| first text search, 1M rows | 355 | 105 | 46 |
| a later one for another word | 76 | 34 | 12 |
| first text search, 10M rows | 449 | 196 | 145 |
| a later one | 130 | 68 | 45 |
| first read of 50 rows, from row 100,000: 1M rows, 10M | 75, 73 | not read | 13, 14 |
| another 50, from row 300,000: 1M, 10M | 24, 24 | not read | 3, 3 |
| first 50 rows sorted by a number, 1M and 10M | 37, 175 | not read | 17, 138 |

SQL over 10M rows by the engine the Query panel uses, the first run and the second, by the processors it may use (above, a
search was given two and a page of rows one):

| Milliseconds | 1 | 4 | 8 | 1, every file on disk | Most MiB held |
| --- | --- | --- | --- | --- | --- |
| 20 groups | 341, 285 | 166, 103 | 356, 220 (the host was busy) | 293, 268 | 245 |
| count of distinct documents | 236, 189 | 130, 79 | 109, 54 | 186, 173 | 185 |
| the 100 largest | 217, 161 | 155, 102 | 126, 72 | 163, 143 | 245 |
| count of texts that hold a word (`LIKE`) | 1,325, 1,219 | 669, 584 | 519, 410 | 1,276, 1,242 | 837 |

- **Four processors make SQL 1.4 to 2.8 times faster than one, and today's engine uses them already.** A query runs on one
  because the viewer holds its process to one (`viewer.services.query_process`), so that the same statement answers the same
  rows in the same order, and because the pod has one. That is a decision and a chart value, and needs no Rust.
- **The slowest query is refused for its memory, not its time**: `LIKE` over the text holds 837 MiB, and the door stops a
  query at 336.
- **Opening the table is in none of these.** It took 1.02 to 1.07 s in every case, 1.02 with no delay at all, so next to none
  of it is the store's; why was not looked into.
- The one-minute load was 2 to 3 for the first table, 3 to 11 for the second.

**What pylance 15.0.0 lets a caller plug in.** `lance.Session(index_cache_backend=…, metadata_cache_backend=…)` takes a
backend by its kind, and the wheel knows one, `moka`, in memory; `foyer`, `disk`, `file` and `quick` are each "unknown cache
backend kind", so another needs a pylance built with it. A session also takes a `store_registry`: a provider of object stores
from a wheel of one's own, handed over by `_ObjectStoreProvider.from_capsule`, whose docstring names "an on-node NVMe cache" as
its use. That needs no pylance of our own, and sees every file, rows too. A provider registered for `s3` was asked both by an
open by location and by one through a namespace client (measured with the built-in memory provider). The names are private
(`lance.lance._…`), the wheel must be built in step with each pylance release, and a provider written in Python is refused.

Not measured: such a wheel, foyer itself, a disk shared by several readers, a Rust service, vector search, and what of the
viewer's processor time at 100 people is Python's.
