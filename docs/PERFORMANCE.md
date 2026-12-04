# Reading what a canvas costs

Every canvas the workbench draws (the atlas, the knowledge graph, a recording's time strip, the image stage of the
player, and the labeling canvas over it) can show what its frames cost. The readout is opt-in and costs nothing when it
is off: no timer, no allocation and no timestamp query, and the GPU device is requested exactly as it is without it
(`frontend/app/src/lib/gpu/perf.ts`).

## Taking a reading

1. Open any page with `perf=1` in its address, for example `/datasets/<id>?max=atlas&perf=1`. The switch is read once,
   when the app starts, and kept in that tab until `perf=0` or the tab closes, so it survives the sign-in round trip and
   moving around the app. It is never written into a saved view or a view's link.
2. Each canvas shows a small chip in a corner: `perf · <frames a second> · <median frame time>`.
3. Do the thing you want measured for a few seconds: pan, zoom, play, draw.
4. Open the chip (click it, or Tab to it and press Enter) and press **Copy readings**. The JSON holds every canvas on the
   page, with the browser, each canvas's GPU adapter, the device pixel ratio and each canvas's size. Paste it into the
   issue.

For many annotations on the labeling canvas, the local stack has stress items:
`uv run python scripts/stress_items.py --base http://127.0.0.1:8700` makes the project `perf-stress` with pictures
carrying 50, 500 and 5,000 boxes, polygons and brush masks and a video with 20 tracks of 30 keyframes, and prints each
canvas's address with `perf=1`. It runs only against the loopback with sign-in off, through the annotator's own doors.
Run again, it finds that project and adds only the items or annotations it lacks. The annotator has no door that deletes
a project, so to start afresh, freeze and archive the project on its Settings tab; the next run makes a new one.

## What each number means

The canvases draw on demand, not continuously. A frame is one draw the canvas was asked for.

- **Frames a second**: the rate frames were produced at over the last second they were being produced. A canvas that is
  still shows **idle**, not zero and not sixty.
- **Frame time**: from the start of the work that produces the frame to the GPU reporting the submitted work done
  (`GPUQueue.onSubmittedWorkDone`), plus the delivery of that completion callback. It does not cover the compositor
  putting the frame on screen. It is split in two, each with its own distribution:
  - **prepare**: the CPU's part before the GPU is handed the frame. On the atlas, the graph and the time strip, that is
    the draw up to its submit: uniforms, buffers and encoding. On the image stage and the labeling canvas, it is the
    app's own rebuild that led to pixi's render: the annotation layer's sync (culling, a Graphics rebuilt per group and
    colour with every shape drawn into it, the mask pass) or the stage's transform. A render no rebuild led to, such as a
    pan that only moves the stage, is still a frame, and its prepare is zero.
  - **render**: the rest. On pixi that is its own render (scene walk, batching, encoding) and the GPU's work. On the
    TypeGPU canvases it is the GPU's work after the submit.
- **Rebuilt**: how many of the frames the canvas built its geometry again for: every rectangle of a time strip, every
  shape of the annotation layer. Shown only on a canvas that counts them (the time strip, the labeling canvas). A frame that only moves what the canvas holds is not one: a playing video draws a
  frame of the picture and a frame of the strip for each frame it presents, and rebuilds the strip for none of them
  (its playhead is one rectangle drawn over the rest); the annotation layer is rebuilt on a frame only while a track's
  box moves with the playhead.
- **Backlog**: when frames are submitted faster than the GPU finishes them, each one waits behind the ones before it,
  and its time includes that wait. The readout gives the most frames in flight at once over the window: 1 means none
  waited. A backlog is a real cost, not a measuring error.
- **Distribution**: the median, the 95th and 99th percentile and the maximum over the last 240 frames (about four
  seconds at 60 a second), nearest-rank, so each is a frame that really took that long. It also gives how many of those
  frames took over 16.7 ms (a 60 Hz refresh missed) and over 33.3 ms.
- **GPU time**: the render passes' own begin and end timestamps, where the adapter offers `timestamp-query`. The atlas,
  the graph and the time strip draw one pass a frame, which carries them. The image stage and the labeling canvas draw
  through pixi, which asks for no such feature and names no timestamp writes: while the readout is on, the stage hands
  pixi a device made with the feature (pixi's own request plus `timestamp-query`), and each render pass pixi begins in
  a frame carries a begin and an end stamp, added to the descriptor pixi's encoder system is about to pass on; the
  frame's GPU time is the sum of its passes (a frame with more than 8 passes is not sampled). With the readout off,
  pixi makes its own device and nothing is added. It is sampled on the frames whose passes carried the writes: while
  one read is in flight, the frames after it carry none. Chrome rounds these timestamps to 100 µs unless it was started
  with WebGPU developer features on (`chrome://flags/#enable-webgpu-developer-features`).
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
  `masks waiting` (on the screen, picture not there yet), `masks decoded` and `masks decoded again` since the item's
  annotations were read, and `view re-syncs`: the full rebuilds of the shapes a view caused by leaving the region they
  were culled to (the same band). Decoded masks get their textures in the render that comes next, 8 a frame while the
  view moves and all that wait while it rests (an item opening); a mask coming into view arrives a frame or more after the pan
  or zoom that brought it.
- **The atlas's pictures** (#45, `frontend/app/src/lib/atlas/atlas-thumbs.ts`): with the pictures switch on, the atlas
  holds one texture array of 256 tiles of 128 × 128 RGBA texels, **16 MiB** whatever the dataset's size, made when the
  switch goes on and destroyed when it goes off or the panel closes (the browser suite counts it). The least recently
  used picture not on the screen gives its tile to a new one. A picture is asked for only at rest (150 ms after the
  camera stops), only for a cell in view at least four times closer than the fitted view whose points number 64 or
  fewer, with at most **6 downloads in flight** and 48 links a signing request; a pan or a zoom abandons the downloads
  whose cell left the view. The readout gives `pictures` (drawn), `picture tiles MiB` (16 while on, 0 off) and
  `picture tiles held`.

## What the numbers do not say

A software adapter (SwiftShader, llvmpipe and the like: the readout says so, from `isFallbackAdapter` or the adapter's
name) renders on the CPU, so its numbers show only that the readout works. They say nothing about a real GPU. The
browser suite and any headless run use one. Take readings in a desktop Chrome or Edge on the machine's own GPU, with
nothing else heavy running, and say which machine.
