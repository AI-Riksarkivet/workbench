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
- **Backlog**: when frames are submitted faster than the GPU finishes them, each one waits behind the ones before it,
  and its time includes that wait. The readout gives the most frames in flight at once over the window: 1 means none
  waited. A backlog is a real cost, not a measuring error.
- **Distribution**: the median, the 95th and 99th percentile and the maximum over the last 240 frames (about four
  seconds at 60 a second), nearest-rank, so each is a frame that really took that long. It also gives how many of those
  frames took over 16.7 ms (a 60 Hz refresh missed) and over 33.3 ms.
- **GPU time**: the render pass's own begin and end timestamps, where the adapter offers `timestamp-query` (the atlas,
  the graph and the time strip). It is sampled on the frames whose pass carried the writes: while one read is in
  flight, the frames after it carry none. Chrome rounds these timestamps to 100 µs unless it was started with WebGPU
  developer features on (`chrome://flags/#enable-webgpu-developer-features`). The image stage and the labeling canvas
  draw through pixi, whose render passes take no timestamp writes, so they say **not available**. Their frame time is
  still waited on through pixi's own GPU device.
- **Drawn and draw calls**: counted by each canvas. The atlas gives points, pictures and its one or two draw calls. The
  graph gives nodes, edges and draw calls. The time strip gives rectangles in one draw call. pixi 8 reports no
  draw-call count, so the image stage and the labeling canvas give what the app counts instead: the shapes past the
  culling by kind, their polygon vertices, the Graphics objects they are batched into, and the scene graph's sprites,
  graphics and containers.
- **Masks arriving**: the labeling canvas renders once in the next animation frame after brush masks' pictures finish
  decoding, however many finish before it.

## What the numbers do not say

A software adapter (SwiftShader, llvmpipe and the like: the readout says so, from `isFallbackAdapter` or the adapter's
name) renders on the CPU, so its numbers show only that the readout works. They say nothing about a real GPU. The
browser suite and any headless run use one. Take readings in a desktop Chrome or Edge on the machine's own GPU, with
nothing else heavy running, and say which machine.
