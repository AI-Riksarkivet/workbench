# Design: the workbench's own drawing layer on WebGPU, in place of pixi

Status: decided in part by the owner (2026-12-04), and built by the issues titled WB-143 to WB-154, each citing the
section it builds; pixi left the app with #69, and ADR 0046 records the decision. The sections describe the design as
it was decided; where a row built it otherwise, an *As built* note beside the section says so.

Owner's decision this answers (2026-12-04): remove pixi, and build something very performant for image, video and audio
labeling and viewing. Text labeling stays DOM and is out of scope.

Decided (2026-12-04): rows R1 to R11 and R13 go ahead; the budgets of §6.2 are accepted; stroke width is in screen
pixels; Chromium first. Not chosen: R12, R15. R14 was made by the owner's answer to #83 (2026-12-08, label format 4). Open: a track as one row. Every chosen row works on today's published format (§11).

## What this rests on

Two source studies of Rerun at `d9d5bd64` (a viewer study, whose 22 numbered points are each answered in §13, and a
data study) and five deeper studies (media and time, which §3 to §5 follow; types and time; store and queries; viewer
state and agents; the workbench's own data flow). The studies were session notes and are not in git: what this design
takes from each is restated here with its source file and line. Where the text names `rerun-study-*.md`, `deep-*.md`,
`workbench-flow.md`, `gpu-readings/` or `renderer-rows/`, it names those notes; the row bodies are the issues.

Three things in this design have no precedent in any source read and are marked where they appear: the stroke join
cut (§2.4), the antialiased-nearest magnification filter (§3), and the check of a video's two zeros, the sound's clock
against the frames' table (§4.3).

## 0. Summary

1. **One device, one core, TypeGPU only at the declaration edge.** A single `GPUDevice` for the whole app
   (`tgpu.initFromDevice`), every canvas a `Surface` on it. TypeGPU keeps the struct schemas, vertex and bind-group
   layouts and pipeline creation; every per-frame path (buffer writes, pass encoding, external textures, readback) is
   raw WebGPU. All TypeGPU contact sits in one module so a break in a pre-1.0 release is one file.
2. **Labels go from Arrow to GPU as columns.** Float columns are zero-copy views; `polygon` is read as the list's
   offsets and values; the string columns become integer codes. Geometry lives in three buffers (quads, one
   shared points buffer, one triangle index buffer) plus an 8-byte-per-row **style table** every shader reads by row id.
3. **An edit touches bytes, not the scene.** Selection, hover, hide, delete, status, accept/reject and colour are
   writes into the style table (8 B a row). A geometry edit goes into a small **delta batch** that holds only dirty
   rows; the base batch is rebuilt only when a saved table comes back. A confidence threshold is one uniform.
4. **Polygon fill: earcut on the CPU, in bulk.** Measured 8 ms for the stress item's 1,525 polygons (39,391
   triangles). Stencil-then-cover is rejected because one batch cannot blend overlapping translucent polygons
   separately; an outline that crosses itself is cut on the CPU too, by the even-odd rule (§2.4).
5. **Picking: a CPU spatial index (flatbush, already a dependency), not a GPU ID buffer.** Measured 0.6 µs a pick at
   5,000 rows against 10 µs for today's scan. The tools need every hit under the cursor ordered by area, a lasso, and
   an answer in the same event; a GPU ID pass gives the top hit one or more frames later (Rerun's own comments say so).
6. **Masks: one R8 atlas, one draw call.** 748 masks are 1.64 Mpx: one 2048² page at 1 B/px, where pixi holds 8 B/px
   in 748 textures. A mask is its run lengths with its height and width (label format 4), which the atlas decodes with
   no image decoder.
7. **Video: one path, the app's own (A′, ADR 0045).** mediabunny reads the sample table, a WebCodecs decoder gives
   the exact frame, each decoded frame is copied once into a byte-bounded ring of textures and its `VideoFrame` closed
   at once, playing and paused. A hidden `<audio>` element is the sound and the clock while playing; paused, the
   playhead is a frame of the file's table. Frames behind the cursor are kept, because annotators step back. Tracks are interpolated in the vertex
   shader from static keyframe-segment instances (playback is one uniform write a frame).
8. **Audio: the waveform is a data texture with its pyramid, drawn by a fragment shader (zero CPU per frame), with
   buckets anchored on the timeline so it does not crawl when panned. The spectrogram is precomputed by the viewer
   as tiles;** a GPU FFT is deferred to an optional zoomed-in window. Audio and video share one timeline renderer.
   **Time is exact integers in each media's own timescale, plus a frame or sample number**; there is no single tick.
9. **Measure first.** The first row fixes the readout and takes a pixi baseline for open and edit, which today are
   unattributed (open) or unmeasured (edit).
10. **Honest size: about 6,400 lines to replace pixi (rows 1–8), about 10,600 for the twelve chosen rows, tests on
    top.**
11. **Two designs are recorded here and not chosen**: bulk review of proposals (§7.1, R12) and a control surface for
    agents (§7.2, R15).

Three things found while reading the app:

- **Links between shapes are drawn by pixi too** (`ArrowDataPlugin.ts` `setLinks`, `linkPath`, redrawn on every
  sync). They are strokes with an arrowhead in the new layer (§2.4, R5).
- **Every shape drawn re-decodes and re-uploads every mask.** `_appendInsert` (`controller.svelte.ts:1273-1292`) builds
  a new table with `t.concat(...)` and calls `arrow.load(next)`; `sync()` sees a new table reference and calls
  `releaseMasks()` (`ArrowDataPlugin.ts`, the `table !== this.cachedTable` branch at about :497-536). On the 748-mask
  item each new box releases and reloads 748 textures. By code reading; not measured.
- **Annotation strokes are in image units, not screen pixels.** `g.stroke({ width: this.style.strokeWidth })` inside
  the scaled stage means a 1.5-unit stroke is 0.3 px at zoom 0.2. Tools divide by the scale; the annotation layer
  does not. The new layer makes it a screen-space width (owner, 2026-12-04); it is a visible change and R5's commit
  says so.

## 1. What was read, and what it showed

### 1.1 The app (workbench `main` at `ea01e1fc`)

| Fact | Where |
|---|---|
| 20 files name pixi, 5,248 lines; most are tool logic that only calls `Graphics` | `grep -rl pixi frontend/app/src` |
| pixi calls actually used: `Application`, `Container`, `Graphics` (`rect`, `poly`, `circle`, `moveTo`, `lineTo`, `fill`, `stroke`, `clear`), `Sprite`, `Texture`, `ImageSource`, `ColorMatrixFilter`, `runners.prerender/postrender` | `engine/pixi/ArrowDataPlugin.ts`, `media/image/ImagePlugin.ts`, `engine/tools/*`, `engine/editors/*`, `gpu/perf.ts` |
| Shapes are batched: one `Graphics` per group and colour | `ArrowDataPlugin.ts:709-720`; reading `labeling-p5000.json`: `graphics objects: 5` |
| Any dirty flag rebuilds every `Graphics` (a hover or highlight only its own) | `sync()`; drag end → `setOverride` + `sync()` (`InteractionManager.ts:355-368`) |
| A track's display at a new playhead is `setTrackDisplay` → `dirty = true` → full `sync()` | `ArrowDataPlugin.ts` `setTrackDisplay` |
| Polygons are read per vertex into `number[]`; five string columns into `string[]` | `ArrowDataPlugin.ts:503-518` and below |
| Picking is a linear scan with two `Map.get` per row | `getAllAnnotationsAtPoint` |
| Masks: run lengths (COCO's compressed counts, label format 4) in a **string** column with `mask_height`, `mask_width` int32; painted to RGBA on the main thread, `createImageBitmap(ImageData)` each; one texture each; 8 B/px counted | `mask-residency.ts` (`decodedBytes`), `takeArrived` (:914), `UPLOADS_AT_REST = Infinity` |
| The image is one texture from one `ImageBitmap`, no mipmaps; filters are a `ColorMatrixFilter` (an extra pass) | `ImagePlugin.ts` `showStill`, `setImageAdjustments` |
| Video: a hidden `<video>`; each `requestVideoFrameCallback` copies the frame to a texture (`copyExternalImageToTexture` through pixi's `ImageSource`); seeking is `currentTime =`; the frame rate is the time base the item's dataset declares, which the annotator names with the rows, and a keyframe is on a frame when their numbers are equal | `ImagePlugin.attachVideo/showVideoFrame`, `TemporalCanvas.svelte`, `@workbench/timeline/time-base` |
| Audio: the viewer answers ≤ 360,000 buckets of 3 bytes (100 a second up to an hour, so a 3-hour file gets 33 a second), base64 inside JSON; the app builds the pyramid in floats with `pow`/`log10`; every draw rebuilds every rectangle into a `number[]`. (Replaced by WB-151, #70: §5.1 and §5.3 as built) | `waveform/peaks.ts`, `strip.ts` `stripRects`, CLAUDE.md § viewer peaks, all at `ea01e1fc` |
| There is no spectrogram anywhere today | grep of `frontend/app/src`, `docs`, CLAUDE.md |
| Each TypeGPU canvas makes and destroys its own device. (No longer: every canvas is a surface on the app's one device, `gpu/core`) | `gpu/webgpu.ts` `acquireGpuCanvas`, `rects.ts` `destroy`, at `ea01e1fc` |
| TypeGPU is already bypassed on the hot path: `writeVertices` writes through `device.queue` because TypeGPU's `write` keeps a host-side shadow copy; `root.unwrap` at `gpu-scatter.svelte:655`; JIT disabled for the CSP; a 29-line patch to `fnCore.js` | `gpu/webgpu.ts`, `frontend/patches/typegpu@0.12.12.patch` |
| CSP: `default-src 'self'; worker-src 'self' blob:; connect-src 'self'; img-src 'self' data: blob:; media-src 'self'; script-src 'self' 'sha256-…'`. No `unsafe-eval`, no `wasm-unsafe-eval`. The "shim" is the import `pixi.js/unsafe-eval` in `media/image/pixi.ts`, which replaces pixi's `new Function` | `frontend/app/vite.config.ts:152-162`, built `index.html` |
| Label wire schema: `x,y,width,height,rotation,confidence,uncertainty` float32; `time_start,time_end` int64 and `time_base_num,time_base_den` int32 (label format 2); `polygon` list<float32>; `label` a dictionary of strings (label format 3); `shape_type,status,group,source,mask,…` plain strings | `services/annotator/src/annotator/annotations/schema.py:293-328`, `work.py:188` |

### 1.2 The readings (`gpu-readings/`, NVIDIA GB10, headless Chromium 154)

Read from the raw JSON, not the issue text:

- Pan and zoom at 5,000 shapes: frame 5.0 / 6.7 / 7.3 ms (median / p95 / p99), **prepare 0.1 ms, GPU 0.13 ms**. The
  ~5 ms is the `onSubmittedWorkDone` floor. Panning is not a problem on pixi and will not be the gain.
- Masks kept: 748 in **13.1 MiB at 8 B/px**, so about 1.64 Mpx in all, about 2,190 px (47×47) a mask.
- Video with 20 tracks: prepare p99 0.7 ms; the 18 ms frames are in "render", which includes waiting.
- Time strip while playing: 2,370–3,247 rectangles rebuilt per frame, prepare 0.2–0.3 ms (which excludes the layout,
  per the review note).

So the measured costs worth designing against are **open** (568 ms, unattributed), **edit** (unmeasured, full rebuild
by code), and **scale** (everything is O(rows) per change). GPU time is never the cost.

### 1.3 Micro-benchmark (bun 1.x, so JavaScriptCore, not V8: orders of magnitude, not browser numbers)

`bench/bench.ts` (a session script, not in git),
a table shaped like the stress item (5,000 rows, 1,525 polygons, 42,441 vertices, through Arrow IPC), and ten times it.

| Work | 5,000 rows | 50,000 rows |
|---|---|---|
| Polygons, per-vertex Arrow `get` into `number[]` (today) | 4.0 ms cold, 1.7 warm | 15.7 cold, 9.6 warm |
| Polygons, offsets + values copied in bulk | 0.41 cold, 0.11 warm | 1.1 |
| earcut every polygon | 9.8 cold, 8.0 warm (39,391 triangles) | 30 (384,691) |
| Triangle-fan indices (what stencil-then-cover needs) | 0.22 | 2.2 |
| Outline segments packed | 0.32 | 2.4 |
| Rect instances interleaved | 0.04 | 0.22 |
| flatbush build | 0.48 | 4.3 |
| 1,000 point picks, flatbush | 0.60 | 1.6 |
| 1,000 point picks, linear over typed arrays | 9.8 | 101 |
| 1,000 point picks, today's shape (Maps + `number[]`) | 11.3 | 200 |
| One view cull, linear | 0.07 | 0.51 |

Also: a u8 min/max/RMS pyramid over 1,080,000 buckets (3 h at 100 a second) takes 2.5 ms for all levels; one level of
today's float `halve()` with `pow`/`log10` takes 17 ms. Decoding 748 masks of 48 × 48 from COCO's compressed counts
(`frontend/packages/image/src/labels/mask-rle.ts`) into RGBA takes 2.6 to 5.4 ms (bun, five runs, 2026-12-10); the atlas as built paints
them into R8 texels (`mask-paint.ts`), a quarter of those bytes, so this bounds its decode from above.

What this settles: bulk Arrow reads are 15–35× cheaper but the per-vertex read was only a few ms, so **the 139 ms
"prepare" at open is not mainly the Arrow read**; it is more likely pixi path building (unproven). earcut in bulk is
affordable. A spatial index pays for itself after about 50 picks.

### 1.4 Rerun, read from source

`rerun-io/rerun` `main` at `d9d5bd64917dc7a88f81e67201be0801dde7a2fb` (2026-12-04). The newest heading in its
`CHANGELOG.md` is 0.44.0; GitHub's "latest release" API answered 0.45.0, which is not this commit. Read by a delegated
agent from a sparse clone, then re-read by two source studies (`rerun-study-viewer.md`, `rerun-study-data.md`) and
by the deeper media study (`deep-media-time.md`), which the video, audio and time rows below follow; I did not open
the files myself. The crates have moved: `crates/ui_tools/re_renderer`,
`crates/views/re_view_spatial`, `crates/utils/re_video`.

| Rerun does | Source | What we take or leave |
|---|---|---|
| `Renderer` (immutable pipelines) apart from `DrawData` (GPU data for one draw); bind group 0 is the view globals | `renderer/mod.rs:125-200`, `global_bindings.rs` | **Take**: the same split, and one view-globals group every pipeline shares. |
| **Rebuilds and re-uploads all GPU geometry every frame** ("Expected to be recreated every frame") through a staging belt. It now caches the CPU side by query hash for points, meshes and splats, and its own docs call the per-frame rebuild a stopgap | `renderer/lines.rs:193-194`, `allocator/cpu_write_gpu_read_belt.rs`; viewer study §1.4 | **Leave**: a labeling item is static between edits, and Rerun itself is moving away from the rebuild. We retain buffers and patch them. |
| Lines: no vertex buffer and no instancing ("GPUs are notoriously bad at processing instances with a small batch size"); 6 vertices per point from `vertex_index`, data read from textures (16 B a vertex, 8 B a strip); overlapping quads with a capsule distance in the fragment shader; caps from flags; a one-pixel feather. **No join de-duplication and no stippling** (a TODO only). Data textures are a WebGL concession: raw buffers would be "a better match" on WebGPU | `lines.rs:1-75, 104-133`, `lines.wgsl:159, 346-358` | **Take** the capsule technique and the non-instanced draw, on storage buffers. The join cut and the dashes in §2.4 are ours, with no precedent. |
| Opaque lines use alpha-to-coverage with 4x MSAA; a blended 2D pipeline exists. MSAA plus coverage alpha is where its worst workaround lives | `lines.wgsl`, `context.rs:29-58`, `view_builder.rs:355-383` | **Leave** MSAA: analytic coverage with premultiplied blending. |
| Points: positions are a memcpy of Arrow-backed slices; colours and radii are recomputed per instance every frame (an annotation lookup), which is why a `Points3DCache` exists | `point_cloud_builder.rs:188-270`, `visualizers/points2d.rs:286-315`, `points3d.rs:155-157` | **Take** columns in, memcpy out for geometry. For colour, the row style table with class codes and a palette (§2.4) is better than what Rerun does; it is not modelled on it. |
| A `discard` in a high-overdraw shader measured as a significant pessimisation on Apple Silicon | `point_cloud.wgsl:175-182` | **Take**: no `discard` anywhere; rejected fragments get zero coverage. |
| A deterministic-rendering flag turns coverage into `step(0.5)`; a test validates every WGSL file | `global_bindings.rs`, `lines.wgsl`; viewer study point 21 | **Take** both (§6.1). |
| Images: one draw call and one bind group **per rectangle**; filtering by hand with `textureLoad`; **no mipmaps, no tiling**; refused past `max_texture_dimension_2d` | `rectangles.rs:9-11, 43-47`, `image_data_to_texture.rs:51-59` | **Do better**: mipmaps, tiles past the limit. Take the manual magnification filter idea. |
| Segmentation images: a class-id → colour lookup texture, nearest sampling forced | `gpu_bridge/image_to_gpu.rs:457-555`, `rectangle_fs.wgsl:168-178` | **Take** for semantic masks: a class-id page plus a palette texture. |
| Boxes2D are 5-vertex line strips; **no filled 2D shapes, no triangulation** anywhere | `visualizers/boxes2d.rs:60-86`; no earcut/lyon in `Cargo.lock` | Fill is ours to design. |
| GPU picking: a small rect (8–128 px) around the cursor into `Rgba32Uint`, read back with `map_async`; "some frames we don't get a picking result and the frame after we get several"; skipped while dragging; box interiors are not pickable; image hits are CPU ray–plane | `draw_phases/picking_layer.rs`, `re_view_spatial/src/picking.rs:265-275`, `picking_ui.rs:42-62` | **Leave**: this is the evidence for a CPU index (§2.7). |
| Outlines: jump flooding, a full-resolution `Rg8Uint` mask, log2(radius)+1 full-screen passes | `draw_phases/outlines.rs` | **Leave**: a selection outline is a stroke flag here. |
| Video on the web: WebCodecs `VideoDecoder`, `optimizeForLatency`, outputs matched to samples through a map keyed by timestamp because browsers emit out of order; each frame copied once with **`copyExternalImageToTexture` into one persistent `Rgba8Unorm` texture**; seek decodes from the keyframe before; any backward move resets the decoder ("super inefficient"); a frame is shown only within 3 frames of the request, else the stale frame stays and a spinner shows after 400 ms. It never calls `isConfigSupported` and never reads `decodeQueueSize` | `re_video/src/decode/webcodecs.rs`, `re_renderer/src/video/chunk_decoder.rs:144-175`, `re_video/src/player/mod.rs` | **Take** the keyed map, decode-from-keyframe, the 3-frame rule, the late spinner, and the copy into a persistent texture **for the paused path**. **Ours**: no copy while playing, frames kept behind the cursor, the `isConfigSupported` gate, back-pressure on `decodeQueueSize` (§4). |
| Feeding the decoder: the per-codec minimum ahead (16 for H.264 on the web, 0 otherwise) is treated as "an unverified claim" until the decoder has produced a frame; the feed continues up to 25 samples past the minimum and crosses into the next GOP; `flush` only at the end of the video, after which the next chunk must be a keyframe | `re_video/src/player/mod.rs:763-862`, `player/sample_decoder.rs:222-228` | **Take** the rules, not the numbers (§4.2): the feed goes on until the wanted frame is out rather than to a minimum. |
| Video times are integers in the track's own timescale; a frame is identified by its sample, not by a time. Its MP4 reader shifts timestamps so the smallest is zero and does not apply edit lists | `re_video/src/time.rs`, `demux/mod.rs`, `re_mp4` 0.6.0 `reader.rs:487-495, 630-636` | **Take** integer time in the media's own timescale and frame identity (§5.3). mediabunny applies the edit list, and the sound's clock is checked against it once per file (§4.1, §4.3). |
| The timeline is the clock; media follows it and can only stall it. Audio free-runs and is pulled back past 0.1 s of drift; no frame pacing, no latency compensation | `re_viewer_context/src/time_control/mod.rs:533`, `re_audio/src/mixer.rs:20-22` | **Leave**: the `<audio>` element is the clock while playing, smoothed (§4.3). |
| No interactive shape editing; no device-loss handling found in the crates searched (eframe and egui-wgpu are outside the repository, so recovery there is unknown) | `ui_2d.rs`, `picking_ui.rs`; search for `device_lost` | Editing, incremental updates and restore are ours. |
| An audio view exists (since 0.39.0): the whole file decoded to PCM in memory, one min/max band a pixel column built on the CPU every repaint, from raw samples or from **one 4,096-bucket envelope** of a mono downmix; no pyramid, no spectrogram, no FFT. It admits a blocky zoom band past about 90 s, and that out-of-phase channels cancel | `re_view_audio/src/waveform.rs:9-24, 246-297`, `re_audio/src/waveform_envelope.rs:21-24` | **Leave** the mono downmix: the viewer's peaks already take the maximum over channels and the loudest channel's RMS (§5.1). **Do better**: the pyramid in a texture fixes exactly the blocky band. **Take** the zoom floor. |
| Time series: a point's bucket is `time.div_euclid(bucket_width)`, so it "always lands in the same bucket regardless of which part of the timeline is visible"; the bucket width is rounded up to the ladder 1, 2, 3, 4, 6, 8, 12, 16, 24…, which keeps each bucket at least a pixel wide and the coarsening below 1.5× | `re_view_time_series/src/aggregation.rs:6-9, 225-242`, `util.rs:235-256` | **Take** both for the waveform (§5.1): this is what stops the band crawling when panned. |
| Time panel: a density histogram per row; events are drawn singly only while at most 10,000 are visible on a row, a cap the source calls arbitrary; measured 1.5 ms to build for 100,000 sorted events on a Ryzen 9 7950X, with a wish to stay near 1 ms; a 1.5-point minimum radius | `re_time_panel/src/data_density_graph.rs:27-28, 286-288, 755-769` | **Take** the minimum size, and the density strip for point marks only (§5.3). |
| State lanes: spans narrower than 4 px on screen are folded with their narrow neighbours into one block labelled "N states" | `re_view_state_timeline/src/view_class.rs:32-34, 613-783` | **Take** for lanes of regions (§5.3). |
| Images past the device limit are refused with a plain error before allocation; magnified-or-not is decided from the x derivative alone | `re_renderer/src/resource_managers/image_data_to_texture.rs:51-59, 194-207`, `rectangle_fs.wgsl:6-16` | **Take** the check-first order; **do better** with tiles, a smaller decode, and both axes (§3). |
| Agents: a viewer-control API (state, selection, time cursor, blueprint, screenshot, highlight, commands listed and described), answers bounded with a count of what was left out, served outside the paint path; every operation declares `ReadOnly`, `NonDestructive` or `Destructive` | `re_viewer/src/app/viewer_control/mod.rs`, `re_viewer_control_tools/src/operation.rs:7-88` | **Take** the shape for the canvas (§7.2). |

## 2. Architecture

### 2.1 TypeGPU or raw WebGPU

**Decision: TypeGPU at the declaration edge, raw WebGPU on every per-frame path, behind one module.**

Evidence for keeping it:
- It is already the house rule (CLAUDE.md § Every canvas draws with WebGPU only) and about 2,250 lines use it (atlas
  1,138, graph 689, thumbs 279, rects 141).
- 0.12.12 has what this design needs: `initFromDevice`, an `externalTexture` layout entry, stencil and multisample
  state, compute pipelines, indirect draws (checked in the installed `.d.ts`).
- A typed struct schema is the one thing that prevents a class of silent bugs (a shader reading a field at the wrong
  byte offset), and this design has about a dozen structs.

Evidence for holding it at arm's length:
- With its JIT off (required by the CSP) its buffer writers are the plain path, and `webgpu.ts` already goes around
  them with `queue.writeBuffer`. I did not measure TypeGPU's `write` without JIT; the existing comment says it copies
  into a retained host-side shadow.
- It is pre-1.0, pinned exactly, patched (29 lines), and 0.12.12 is already out.

So: shaders stay WGSL strings (no TGSL, no `unplugin-typegpu`); schemas, layouts and pipeline creation are TypeGPU's;
`frontend/packages/gpu/src/core/` is the only place that imports `typegpu`. If a release breaks, the fallback is raw WebGPU with
hand-written `GPUVertexBufferLayout`s, which I estimate at about 300 more lines and no change above the core.

### 2.2 Modules

```
packages/gpu/src/core/  (@workbench/gpu, under frontend/)
                    host.ts      one adapter + device, limits, loss and restore, timestamp queries
                    surface.ts   a canvas on the device: context, size, view uniform, frame scheduler, one pass;
                                 it follows its own window's device pixel ratio, holds the screen pixels the window lays
                                 it out on (`device-pixel-content-box`) and takes its frames from that window
                    frame.ts     the phases every frame is timed in (§6)
                    buffers.ts   growable buffers, dirty-range writes
packages/image/src/ labels/      the picture's labels (`@workbench/image`)
                    columns.ts   Arrow table -> typed columns, codes, kind partition
                    style.ts     the row style table
                    scene.ts     base batch + delta batch + preview; what an edit touches
                    shape-index.ts  flatbush picking, lasso, cull
                    quads.ts     SDF quads from a storage buffer: rect, rotated rect, circle, diamond, handle, tick
                    strokes.ts   polylines and outlines from the shared points buffer
                    fills.ts     indexed triangles over the same points buffer
                    masks.ts     R8 atlas pages, one draw
                    stage/picture.ts  mipmapped or tiled picture, external (video) variant, colour adjustments
                    edit/draft.ts  the immediate-mode builder tools and editors draw previews with
packages/gpu/src/   core/page-light.wgsl  the opacity that gives a pixel the light of what it holds (§2.10)
                    map-camera.svelte.ts  map-pointer.svelte.ts  over-canvas.ts
                                 a flat map's camera and pointer, and what the page lays over it (the atlas, the graph)
packages/timeline/src/  time-base.ts  an item's time base: whole units, and the seconds they are (`@workbench/timeline`)
                    strip/       the time-axis surface: axis.ts, lanes and merged blocks (strip.ts), strip-renderer.ts and
                                 its shaders, regions.ts and region-rows.ts
                    waveform/peaks.ts  the levels' data texture, halved from bucket 0
                    spectrogram/  the plan and tiles, their cache, the reader's choice and the colour maps
                    transport/   playback.svelte.ts, one media element's state; the two ways its playhead moves
                    Timeline.svelte  the parts put together for an app; edit/  marks drawn and changed
@workbench/timeline/film   film.ts      opening a file with mediabunny, the gate, the link renewed (§4.1)
                    frames.ts    the sample table read one group at a time; a frame is (pts, seq)
                    feed.ts      decoder.ts   the feeding rules and the decoder that runs them (§4.2)
                    ring.ts      the byte-bounded ring of textures (§4.2)
                    clock.ts     sound.ts     the smoothed clock, the sound's latency, the two zeros (§4.3)
                    player.svelte.ts          playing and stepping on the stage
                    decoded-transport.svelte.ts  FilmPicture.svelte   how a film's playhead moves, and its picture (§4.3, §4.5)
```

### 2.3 One device

- `host.ts` requests one adapter and one device when the first canvas mounts, with `requiredLimits` raised to the
  adapter's own for `maxTextureDimension2D`, `maxBufferSize` and `maxStorageBufferBindingSize`, and `timestamp-query`
  whenever offered (requesting it costs nothing; using it stays behind `perf=1`). TypeGPU wraps it with
  `initFromDevice`.
- Each canvas calls `context.configure({ device, format, alphaMode: 'premultiplied' })`. Pipelines and shader modules
  compile once for the whole app instead of once per mounted canvas.
- The device lives for the tab. Today each canvas destroys its device on unmount; a shared one cannot.
- **Device loss** (replaces whatever pixi did; I did not verify that pixi 8 restores at all): one `device.lost`
  handler marks the host lost, requests a new device, and calls each surface's `restore()`. Because every GPU
  resource is derived from CPU-side columns, bitmaps or bytes the app still holds, restore is the same code as open.
  Trade-off: one loss now blanks every canvas at once, and they all come back together.

### 2.4 Primitives

**View globals** (bind group 0, 64 B): `worldToClip` (2×3), `pixelsPerUnit`, `devicePixelRatio`, `time` (a 64-bit
integer in the item's time base as two `u32` words, §5.3), `threshold`, `colourMode`, viewport size. Pan and zoom write
this and nothing else.

**Row style table** (bind group 1, a read-only storage buffer, 8 B a row):

```
word 0: rgba8   the row's colour (its layer's, else its class's, else its status's), its alpha its class's opacity
                times its layer's
word 1: flags
flags: hidden, selected, hovered, proposal (thin and light), dimmed, superseded (redrawn in the delta batch), outside
```

Every renderer's vertex shader fetches `style[row]`. A hidden or superseded row collapses to a degenerate triangle. In
`colourMode = confidence` the colour comes from a 256×1 palette texture indexed by the confidence byte, and rows with
`confidence < threshold` collapse: **the confidence slider is one uniform write, at any row count**.

*As built (#85).* Word 1 is the flags alone: nothing draws by confidence or class yet, so the bytes for them are not
written; the confidence colouring brings them back with the shader that reads them.

*How a shape is drawn* is a person's to set, at two places. In the bar's Display popover stand the parts every shape is
drawn in, the shape layer's one uniform (`ShapeLook`): an outline at alpha 0.8, a fill at 0.08 and a brush mask at 0.45
(`frontend/packages/image/src/labels/default-alpha.ts`) until a slider is moved, and 0 for a part switched off, so a step of a slider is one
uniform written and the picture's one pass drawn, with no row read and nothing packed again (`canvas.spec.ts`). Beside
them stand the kinds of shape left out whole (every polygon), which are their rows' hidden flag. In the side panel's
Layers stand each class's colour and opacity, or each layer's where the shapes are grouped by another column: its rows'
word 0, so changing one writes the rows' 8 bytes, and each shader draws its part at its own alpha times that byte, a
byte of 255 being exactly one. A shape has its class's colour whatever it is grouped by, and a layer's colour goes over
it, so grouping by status or source turns nothing into one colour that a person did not ask for.

What a person works on is never drawn away: a selected shape is drawn though its class, its layer or its kind is left
out, its outline opaque whatever the look; a hovered outline, and a selected or hovered mask, are drawn at those
defaults at the least and take no share of their class's or their layer's; a hovered fill stays off with the others,
since it is what a person takes away to see the picture under it. A proposal's outline is opaque at the default, which
its contrast rests on, and it and its halo fade below that as an accepted outline does. The layer of a compared version
keeps a look of its own. The choice is kept by `#lib/canvas/label-look.svelte.ts`.

*Every outline has a casing* (#163): a line of one CSS pixel at alpha 0.35 past the stroke's two each side, black where the
outline's colour is the lighter of the two to it and white where it is the darker, by WCAG's relative luminance
(`shapes-casing.wgsl`), so a class is seen on a page of its own colour. It is the ring a proposal's halo is, in the same
quad: no draw call and no record more. It fades with the outline, and a proposal keeps its own halo. Where shapes can
only be read (the Player's published labels, `ShapeLook.pointed`), the one under the pointer keeps its colour and is drawn
wider, opaque and more filled, in place of the highlight that says something can be done to it.

**Quads** (`quads.ts`), 32 B a quad in a read-only storage buffer, one draw call per layer:

```
centre vec2f | halfSize vec2f | rotation f32 | row u32 | kind u8, flags u8, strokePx u8/4, cornerPx u8 | pad
```

Drawn **non-instanced**: one triangle list of `6 × quads` vertices, the vertex shader reading `quads[vertex_index / 6]`.
This is Rerun's choice ("GPUs are notoriously bad at processing instances with a small batch size", hedged there as
historical) and it is the same mechanism as strokes, so there is one way a shader finds its data. With a storage buffer
the instanced form is a few lines' difference; R5 measures both once at 5,000 and 100,000 quads and keeps the faster,
writing the numbers down.

The fragment shader evaluates the shape's signed distance (box, rounded box, circle, diamond) in the quad's rotated
frame and derives fill and stroke coverage from it with a one-pixel feather (`fwidth`). Boxes, rotated boxes, keypoints,
handles (a "size in pixels" flag), keyframe diamonds and ruler ticks are all this pipeline. 5,000 boxes are 160 KB;
100,000 are 3.2 MB.

**Points buffer** (shared by strokes and fills), 16 B a point, usage `VERTEX | STORAGE`:

```
position vec2f | row u32 | flags u32 (strip start, strip end, closed, cap kind)
```

**Strokes** (`strokes.ts`): Rerun's capsule method on storage buffers. One draw of `6 × points` vertices; the vertex
shader reads points `i-1, i, i+1, i+2` and emits a quad around segment `i → i+1`, widened by half the stroke plus half
a pixel and extended at both ends. The fragment shader computes the distance to the rounded segment (round joins and
caps for free). A closed polygon repeats its first two points at the end. Width is in screen pixels by default, in
image units by flag (the brush preview). The stress item is 42,441 points: 0.68 MB, 255 k vertices, one draw.

*Join de-duplication is this design's own; Rerun has none.* Rerun's overlapping quads double-blend at a joint, which
its opaque alpha-to-coverage lines hide and our translucent strokes (alpha 0.8 today) would show as dark dots. The
design: a fragment on the far side of the bisector plane its segment shares with a neighbour gets **zero coverage**
(multiplied in, never `discard`: Rerun measured `discard` as a pessimisation under overdraw), so each pixel of a joint
belongs to one segment. This has no working precedent and two known hard cases: an acute angle, and a segment shorter
than the stroke width, where the bisector of one joint can cut into the body of the next segment. So:

- it gets its own pixel test in R5: a translucent zig-zag at 15°, 45°, 90° and 170°, a strip whose segments are 0.5,
  1 and 2 stroke widths long, and a closed ring, each compared with a reference rasterised on the CPU; the test
  asserts no pixel is covered twice and none along the centre line is left uncovered;
- the cut is disabled for a joint whose adjoining segment is shorter than the stroke width (that joint double-blends,
  a dot under a pixel across) unless the test shows a rule that holds;
- **fallback, in writing**: if the cut cannot be made right, outlines are drawn opaque (alpha 1, where double coverage
  is invisible apart from the feather) and only fills stay translucent. That is a visible change the row would report.

*As built (#84).* The cut is the bisector's generalisation, which holds for the two hard cases: a pixel of a path's
outline is drawn by **the segment nearest to it**, ties going to the lower record (`shapes-own.wgsl`). Each segment's
fragment measures its distance and its neighbours' along the path, up to eight either way and no further than two half
strokes and a feather of path between them (as far apart as two segments covering one pixel can be), every distance by
one call so two fragments of a pixel compare the same numbers, and draws only where it is the nearest. Near a joint the
boundary is the bisector; with segments shorter than the stroke it is the nearest-segment partition the bisectors
cannot give. A path that comes back over itself further along than that is drawn over itself, as two shapes are. Each
segment record names its path (its count of segments and its first record, words a box spends on its turn and its pad,
`scene.ts`), so the neighbours are found in the records buffer and no points buffer is needed. The join test passes at
zoom 0.2, 1 and 8 (`canvas.spec.ts`), and outlines are drawn at alpha 0.8 by default.

*Dashes also have no precedent* (Rerun carries only a TODO for stippling). The design, distance along the strip
accumulated on the CPU per point when the buffer is packed (a fifth word, 20 B a point), is plain but unproven, and at
a joint it interacts with the cut above. **Dashes are not built**: a proposal is marked by a thinner stroke at lower
alpha (a flag in the style table, no geometry). Dashes belong to R12, which is not chosen.

**Fills** (`fills.ts`): an indexed draw over the same points buffer bound as a vertex buffer (stride 16), with a u32
index buffer from earcut. Fill costs only the indices: 39,391 triangles are 473 KB. The colour and fill alpha come from
the style table. *As built (#84)*: the indices are into the batch's segment records (segment `k` of a polygon starts at
its point `k`), read as a storage buffer by `vertex_index` like every other draw (`scene.ts` `cutInsides`). The delta's
are cut whenever it is packed; the base's in a task of their own after a table's first frame (`Scene.cutFills`, asked by
the layer with the pick index), so the first frame draws the outlines without waiting for them: on the stress item they
are about 9 ms of earcut (9.1 ms in the 2026-12-13 trace, `docs/PERFORMANCE.md`), and the opening's task stays under 25 ms (#67, measured 2026-12-12: first frame 10 to 18 ms,
fills ready 35 to 63 ms; before the annotation list drew only its view, the fills waited 273 to 350 ms that way behind
it). A fold, run when the app is idle, cuts them with its packing. Hiding, a delete and a change of status reach a fill
through the style table alone.

- *Why earcut and not stencil-then-cover*: fills are translucent (alpha 0.08) and overlap. A stencil pass over a whole
  batch merges overlapping polygons into one coverage, so two overlapping proposals would read as one region; doing it
  per polygon is two draw calls each (3,050 at the stress item). earcut gives real triangles that blend per polygon in
  one draw, is what pixi itself uses (pixi 8 depends on earcut), costs 8 ms for the whole stress item, and makes an
  edit a single-polygon re-triangulation (microseconds). The `polygon` column is a flat ring, so there are no holes.
- *An outline that crosses itself* is filled by the **even-odd rule** (#114, `labels/even-odd.ts`): a point is inside
  when a line from it to far away crosses the outline an odd number of times. Both lobes of a figure eight are inside,
  and a loop the outline makes within itself is not. The pick and compare's overlap read an outline by the same module,
  and the tools a published polygon is read with fill it so (measured 2026-12-22: pycocotools 2.0.11 and Pillow 13.0.0),
  so what is drawn, clicked, compared and trained on is one area; by the non-zero rule, or with the shape refused or
  corrected as it is drawn, it would not be. earcut promises nothing for such an outline, so one that meets itself is cut
  into trapezoids with level sides instead, at the heights of its corners and its crossings. Their corners are no point
  of the outline: each is a record of its own past the ones drawn. Any other outline is earcut's, as before. The edges
  that meet a band stay in the order of the band below, put right where a few change places, so a shape shaded to and
  fro costs about what earcut costs: 4.2 ms against 3.1 after 20 s of it (1,188 points), 11.2 against 5.6 after 30 s
  (GB10, headless Chromium 154, measured 2026-12-22). Past 50,000 crossings, which only points in no order or a minute
  of shading make, the cut is earcut's again and covers the inside only roughly.
- *GPU tessellation*: WebGPU has no tessellation stage; a compute-shader triangulator is research, not a row.
- The triangulation runs on the page's own thread. A worker (`worker-src 'self'` allows it) is the next step for an item
  of far more than 100,000 vertices: outlines need no triangulation, so fills could arrive a frame or two after them.

**Masks** (`masks.ts`): R8 pages of 2048² in a `texture_2d_array`, shelf-packed with a 1-texel gutter; a mask instance
is its image-space box, its atlas rect and its row; one draw for every mask, tinted from the style table. Masks, track
segments, image tiles, timeline lanes and spectrogram tiles all find their data the way quads do (`vertex_index / 6`
into a storage buffer); where this document says "instance" below it means one such record.

| | pixi today | atlas |
|---|---|---|
| Textures and bind groups for 748 masks | 748 | 1 page |
| Bytes | 13.1 MiB (8 B/px) | 4 MiB page, 1.64 MiB used |
| Draw calls | up to 748 sprites (pixi batches by texture) | 1 |
| What 256 MiB holds | 33 Mpx | 256 Mpx |

Upload: the `mask` column is the mask's run lengths, COCO's compressed counts, beside `mask_height` and `mask_width`
(label format 4, `docs/PUBLISHED-LABELS.md` § Masks), read as it is.

*As built (#67).* `frontend/packages/image/src/labels/masks.ts` holds which masks are on which page; `mask-pages.ts` packs them, next-fit
shelves with no gutter (the fragment reads no nearer a slot's edge than a texel's centre, so linear filtering never
reaches a neighbour); a mask larger than a page is drawn at the least whole-number scale that fits it, any covered pixel
marking its texel. The masks within reach of the view that are not on a page are placed at once and their run lengths
sent, in one message, to a module worker (`mask-paint.ts`) that paints them straight into the R8 texels of at most two
rectangles a page (the rest of the shelf open before, and the shelves the batch opened, so a batch never writes over a
mask uploaded before it); the next frame uploads each rectangle with one `writeTexture` and draws every mask from its
32-byte record (its box, row, page and slot) in one draw, tinted from the style table at alpha 0.45 by default, before
the batches' fills and outlines. The 748 masks of the stress item are one page and one upload. The texels are not kept
on the CPU: a lost device has every mask painted again. A pan walks only the masks waiting to be painted, so with every
mask on a page it does nothing for them. Masks are keyed by shape id, not row index: a table read again keeps each mask
a row holds with the same counts and size, and appending a row keeps every one. Past the budget (256 MiB, 64 pages) a
new page is made by releasing a whole page holding no mask within the keep band and none being painted, least recently
within the band first; a page whose masks are all gone is given back at once. Semantic masks (one class per pixel)
would become a class-id page with a palette texture, as Rerun does; none is built.

**Keypoints** are quads of kind `circle` sized in pixels; a skeleton's edges are strokes.

**Links** between two shapes (today `linkPath` drawn into a pixi `Graphics`) are strokes whose last point carries an
arrowhead: a quad of kind `arrow`, sized in pixels and turned along the last segment. `linkPath` stays the one
definition of the path. A link is in the delta batch while either endpoint is being dragged. *As built (#84)*: a link
is one record of its own kind (`frontend/packages/image/src/labels/link-path.ts`), its line and its head drawn by one fragment as the
larger of their coverages, so the two never blend twice; the links are a small batch of their own, packed again when
they change or a row at either end of one does, so a dragged endpoint carries its links.

**Text and labels: DOM, pooled.** At most 256 label chips, for shapes wider than about 48 screen pixels plus the
hovered and selected ones, chosen through the spatial index and positioned with `transform`. A chip on each of 5,000
40-pixel boxes is unreadable whatever draws it; class and confidence are carried by colour. Two rules taken from
Rerun's labels: a group (a track, a multi-part object) gets **one chip at its centre**, not one a member; and a chip is
a **hit target** for its row (it is a DOM element, so its own pointer events select the row before the canvas's pick
runs). Rerun's own default is 30 labels an entity, viewport-culled. An MSDF text renderer is
**deferred**, to be built only if a label on every shape is asked for; it needs a font atlas generated at build time.
(The graph and the atlas draw their names on the GPU, from whole names rasterised by the browser: §2.11.)

*As built (#85).* Hover and selection are two flags of the style table (`selected` 2, `hovered` 4): hovering a shape,
selecting it or leaving it writes that row's 8 bytes and nothing else, and every pipeline draws such a row in the
highlight colour (`shapes-row.wgsl`), a selected outline opaque and 1.5 times as wide. A selected row is drawn in its
place in the base's order, not above every other shape as pixi's highlight was: the wider opaque outline is what sets it
apart. Compare's second layer is a second layer of shapes on the stage, under the item's own, each of its rows coloured
from its style table by how it pairs (only theirs amber, differing pink, alike grey); its mask painter starts with the
first mask it is sent, so an item compared with nothing runs one worker. The chips (`NameChips.svelte`,
`AnnotationLayer.nameChips`) are the class of a shape or of a group of the `group` column, placed **above the top left
of the box** (a group's: the box of its members drawn here) rather than at its centre, so a chip covers no shape's
inside, and 10 pixels above it, past the 8 a pick and a handle reach beyond an outline, so a chip takes no press meant
for an edge or a handle. They are chosen, the widest box first, when the app is next idle (or 250 ms on when it is not
idle by then, `idle-fold.ts`, counted from the view's last change, so a busy page does not choose them in the middle of a
pan or a zoom) after the view, the table, the selection, or a row that has or would have a chip changed, from the rows
the pick index finds in view, each chip measured in the font it is drawn in by the page that draws them, and chosen
again once that font has loaded; a chip that
would cover a chip kept before it, or a selected shape's box grown by its handles' reach, is left out, so no two chips
overlap and every handle takes its press. A pan or a zoom in between moves them by three custom properties of the box
that holds them. A chip takes the pointer only while the select tool is chosen and no press on the stage is held (a
drag or a resize passes over chips), never takes the focus, and is hidden from the accessibility tree (the sidebar's
list is the keyboard's way to a row); a wheel over it zooms the stage. A hovered or selected shape narrower than 48 pixels gets no chip of its own: its highlight and the
inspector name it, and a chip chosen at every selection would read the rows in view for each click.

### 2.5 Arrow columns to GPU buffers

`columns.ts` reads a table once, by chunk, with no per-row object:

1. **Floats** (`x, y, width, height, rotation, confidence`): `chunk.values`, a zero-copy `Float32Array`
   view (as today for four of them). A table grown by `concat` has several chunks; they are copied into one array.
2. **`polygon`**: `chunk.valueOffsets` (`Int32Array`) and `chunk.children[0].values` (`Float32Array`), rebased per
   chunk. 0.11 ms warm for the stress item.
3. **Strings** (`shape_type, status, label, group, source, model_version`): integer codes. The class, `label`, arrives
   dictionary-encoded (label format 3, `docs/PUBLISHED-LABELS.md` § Class), so its codes are the dictionary's indices
   and its names the dictionary's words, with no pass over the rows' text; a chunk the canvas appends (a shape drawn,
   `buildBatchTable`) carries a dictionary of its own few words, each named once, a new class taking the next code. The
   other string columns are plain text on the wire and interned once per load (one pass and a `Map` per column); any of
   them sent as a dictionary would be read the same way as `label`.
4. **Kind partition**: one pass over the `shape_type` codes gives a `Uint32Array` of rows per kind (box, rotated box,
   polygon, polyline, point, mask). A box is drawn from `x, y, width, height, rotation` even when it also carries a
   4-point polygon.
5. **Pack**: quad instances (0.04 ms), points (0.3 ms), indices (earcut, 8 ms), style table (one pass over the codes
   with a palette lookup), spatial index (0.5 ms).
6. **Upload**: one `queue.writeBuffer` per buffer. Counted and timed (§6).

Times: `time_start`/`time_end` are whole units of the row's time base (`time_base_num`/`time_base_den` seconds a
unit; a frame on a film, a sample on a recording, `docs/PUBLISHED-LABELS.md` § Time), read as they are stored. A row in
another base than its item's (a migrated one, in microseconds) is rebased once at load in integer arithmetic
(`@workbench/timeline/time-base`), and the renderers use only the item's units.

### 2.6 Incremental edits

Three batches, drawn in order base → delta → preview:

- **Base**: built in bulk from a table version, immutable until the next version.
- **Delta**: the rows whose geometry differs from the base (dragged, reshaped, made another kind of shape, newly drawn,
  newly proposed). Each dirty row's base copy gets the `superseded` flag (8 B), and the delta's small buffers are
  rewritten whole.
- **Preview**: the shape under the pointer during a drag or a draw, and its handles; rewritten each pointer move.

| Action | Today | New |
|---|---|---|
| Hover, select, multi-select | rebuild a highlight `Graphics`, render | 8 B per row changed |
| Hide a layer or a kind of shape, delete, undo a delete | full `sync()` | flags for those rows |
| Opacity of the fills, outlines or masks, or one switched off | not offered | one uniform |
| Colour or opacity of a class or a layer | recompute colours, full `sync()` (no opacity offered) | 8 B a row |
| Status, accept or reject (1 or 10,000 rows) | `setFieldOverride` + full `sync()` | 8 B a row; 80 KB for 10,000 |
| Colour by confidence, threshold slider | recompute colours, full `sync()` | one uniform |
| Drag, per pointer move | editor `Graphics` cleared and redrawn | preview batch, under 2 KB |
| Drag end | `setOverride` + full `sync()` | 8 B flag + delta rewrite (dirty rows only) |
| Draw a new shape | `concat` → new table → full re-cache → **all masks released** → full `sync()` | append to delta, style table grows by 8 B |
| Playhead moves over tracks | `setTrackDisplay` → full `sync()` | one uniform (§4) |
| A saved table comes back | full rebuild | base rebuilt while the old one keeps drawing, then swapped |

The delta is folded into a new base during idle time when it passes 2,000 rows or a fifth of the base, and also
whenever the app is idle with a dirty row no longer selected; a page with no idle moment folds 250 ms after asking, in
tasks of its own (`idle-fold.ts`).

**Draw order.** Nothing here uses a depth buffer; order is buffer order. The base is packed **largest area first**, so
a small shape is drawn over a large one, the same rule picking uses ("smallest first"). Today's order is by group and
colour, which is arbitrary with respect to overlap. Base → delta → preview then means **an edited row is drawn above
every base shape until the next fold**. That is accepted, in writing: the row being edited is selected and its
highlight is already drawn on top today; with fill alpha at 0.08 the difference is the stroke crossing over a
neighbour's; and the idle fold bounds how long an unselected dirty row stays out of order (a rebuild is about 10 ms at
5,000 shapes). Rerun orders by an integer per entity and has no better answer for blended 2D. If the owner wants
strict order at all times, the delta takes the same area key and is merged at draw by splitting the base draw around
it, which costs draw calls per dirty row; not designed further.

Considered and not chosen: patching the base in place with a slot allocator. It needs free-list management for
variable-length polygons and index-buffer patching, and wins nothing while dirty sets are small.

A dependency outside the renderer: `controller.rows` projects every row into a JS object for the sidebar. At 100,000
proposals that projection, not the canvas, will be the cost. It needs typed overlay columns and a virtualised list.
That work is R12's, which is not chosen; no chosen row changes the sidebar.

### 2.7 Picking: a CPU spatial index

**Decision: flatbush over the rows' bounding boxes, exact tests on the typed columns. No GPU ID buffer.**

- The tools need more than the top hit: every hit under the cursor ordered by area (Alt+click cycling, smallest
  first), a lasso region query, snap targets, and handle hits. An ID buffer answers one of those.
- The answer is needed inside the pointer event. Rerun's readback is asynchronous by `map_async`, at least a frame
  late, and its own code widens the rect and caches the previous result to cope; it skips picking while dragging.
- Interiors must be pickable while fills are nearly transparent, and "smallest first" is not draw order.
- It costs an extra render pass and target; the index costs 0.5 ms to build and 0.6 µs to ask at 5,000 rows (1.6 µs
  at 50,000), against 10–200 µs for today's scan.
- flatbush is static. Dirty rows (few) sit in a side list checked linearly and are tombstoned in the index; the index
  is rebuilt with the base.
- Exact tests: point-in-polygon on the values/offsets arrays, distance-to-segment for polylines, the box at `t` for
  tracks, and (new, optional) the mask's own alpha, since the R8 bytes stay on the CPU.
- **The query takes a pixel tolerance, not a point** (Rerun's interaction radius is 5 points, with nearest-hit
  snapping): the index is asked for the cursor's box grown by 5 CSS pixels in image units. Shapes that contain the
  cursor come first, smallest area first, as today; after them the near misses, nearest first, so a thin polyline, a
  keypoint or a 3-pixel box can be picked without landing on it exactly. `HIT_THRESHOLD_PX` (8) stays the handles'.
- Label chips are hit targets of their own (§2.4), tested before the canvas pick.
- Rerun itself does this part on the CPU: its 2D image pick is a ray test, its label pick a rect test, and rectangle
  picking in its GPU layer was never implemented.

A GPU ID pass would be right for millions of points with no CPU structure. The atlas already has a CPU grid.

### 2.8 Culling

None on the CPU for vector shapes up to about a million points: instances are static and the GPU clips them (0.13 ms
of GPU time at 5,000 shapes today, through pixi). Pan and zoom become a uniform write, and "view re-syncs" disappear.
Shapes under half a pixel on screen fade out in the vertex shader to bound overdraw at 100,000 proposals. If a reading
later shows GPU time growing, the index's Hilbert order gives contiguous index ranges to draw per view; not built now.

### 2.9 The live preview and the tools

Tools and editors hold a `Draft` instead of a pixi `Graphics`:

```ts
draft.clear();
draft.rect(x, y, w, h, style);
draft.polyline(points, closed, style);   // flat [x0, y0, ...]
draft.circle(x, y, radiusPx, style);
draft.handle(x, y, kind, hot);
```

It writes into the preview batch's quad and point arrays. The calls the tools make today are `rect`, `poly`, `circle`,
`moveTo`/`lineTo`, `fill`, `stroke` and `clear` (grep of `engine/tools`, `engine/editors`), so each tool changes by a
few lines and its logic, already pixi-free, is untouched. A polygon preview is triangulated on each move (one polygon:
microseconds).

*As built (#68).* `frontend/packages/image/src/edit/draft.ts` is the builder: a draft is 40-byte records (a segment of a path, a box, a
circle) and earcut's fill indices into their ends, with widths and a handle's size in CSS pixels (so a handle is one
size on screen at every zoom) unless a record says image units (the brush's strokes). `draft-layer.ts` is one layer of
the image stage after the shapes, every tool's and editor's draft in one storage buffer each, written from the first
to the last word that changed (a box editor's drag: the records that moved, a few hundred bytes a move; a polygon of 14
points, 1.7 KB); paths reuse the shapes' nearest-segment ownership (`shapes-own.wgsl`), so a translucent preview
covers each pixel once where its segments meet. `handle(x, y, sidePx, style)` takes a size where the sketch above took
a kind: the editors know their sizes. A shape being dragged is drawn dimmed in its place (the style flag 16, its
outline, fill and mask at 0.35 of their alpha) while the editor's draft draws it where the pointer has it; the release
writes the row at its new place and the flag off. From #68 pixi presented no frame: its canvas stayed only as the element
that took the pointer, until #69 removed it. Read on the NVIDIA host (`docs/PERFORMANCE.md` § The labels on TypeGPU):
a drag at 5,000 shapes costs a frame 0.3 ms of CPU at the 99th percentile and one 324-byte write.

### 2.10 Antialiasing without MSAA

Quads and strokes compute coverage analytically. Fill triangles have aliased edges, but every fill's edge lies under
its own stroke, and fill alpha is 0.08 until a person raises it: a polygon drawn by its fill alone, its outline switched
off, shows that edge, the more the stronger the fill (a box's and a keypoint's fill are their quad's own). Rerun gives
no evidence either way (it has no fills); R5's pixel tests are the evidence. If a fill-only shape is ever wanted at high
alpha, 4x MSAA on the pass is one field (WebGPU allows 1 or 4 samples) at 4× the colour target memory. Start without it:
MSAA combined with coverage alpha is where Rerun's worst workaround lives.

**Exactly the screen's pixels, and their light** (2026-12-22). A canvas holds as many pixels as its window lays it out
on, whatever the window's scale (`device-pixel-content-box`, `core/surface.ts`): one drawn with fewer, or with one more
or less (a panel's width at a scale of 1.25 is rarely whole), is stretched by the browser, and every line in it goes
soft. A line's edge is then drawn by the light its pixels should give and not by the number the screen is sent, which
is no measure of light: on a dark page a pixel half covered by a bright line would be a quarter as bright as a whole
one, and a thin line at a slant a row of beads (`draw/page-light.wgsl`, the graph's lines and nodes and the atlas's
spokes).

### 2.11 Names, the graph and the atlas's map

*As built (#149).* What these two canvases write and shade, and what each is bounded by. Both stand on their panel's own
ground (`--card`) with no frame of their own, and what the page keeps over them (the legend, the zoom, a note) has one
look, a see-through card with no edge (`over-canvas`, `app.css`). Only the card beside the pointer is opaque, with an
edge and a shadow, as a popover is.

**Names and icons** (`frontend/packages/gpu/src/text`). A name is rasterised whole, once, by the browser's own 2-D canvas in the page's
face at the canvas's pixel ratio (`text-atlas.ts`), so its shaping, its scripts and its sharpness are the page's and no
font atlas is generated at build time; an icon is a stroked path rasterised the same way. A raster holds two channels,
the glyphs and the glyphs with a border, so the ink and the page-coloured border under it are colours of the instance
and a theme change makes nothing again. The rasters lie on shelves of one `rg8unorm` texture of 2048 × 1024 (4 MiB a
canvas, whatever the dataset), emptied and filled again with what is drawn when it is full. One pipeline draws them,
48 bytes an instance; a level name is kept on whole device pixels, a relationship's is turned along its edge.
Where names stand is worked out on the CPU for each camera (`placement.ts`): asked for in the order they matter, each
takes the first side of its mark free of the names before it and of every mark, and one that finds none is not drawn,
so no name covers another; a pinned one (the hovered and the selected node's, and their neighbours') may cover a mark.
What the page lays over a canvas (its legend, its zoom controls: whatever carries `data-over-canvas`,
`frontend/packages/gpu/src/over-canvas.ts`) is held against every name, the pinned ones too.

**The graph** (`@workbench/graph`: `graph-layer.ts` draws it, `graph-writing.ts` says what is written where). One pass: the
edges, their names, the nodes, their icons, their names.

| What | Bound | When |
|---|---|---|
| node names | 160 | where they find room: a hovered or selected node's first, then the best connected ones', then its neighbours', which may stand over a small node, then the rest |
| relationship names | 60 | a lit edge's, further along it where something lies by its middle and none where a node would hide part of it everywhere; the others from 1.6 times the fit, where the edge keeps half of its colour or more; only on an edge longer than its name, and never a type that says no more than that the two are related |
| icons | 400 | in a node drawn at 15 CSS px or more |
| arrowheads | one an edge | where the edge has two and a half arrowheads' length to show; at rest in a graph of more than 60 edges, only from 1.6 times the fit, since a crowd of them says nothing |

A node's size is its degree, an edge's width its weight. An edge at rest between two nodes side by side keeps its colour
whole, and a longer one less, the less the more of the picture the long ones would cover (`edgeShares`), so what stands
together is read first and the lines from there to the rest after. Up to 24 lit edges keep the accent whole, and more of
them less, down to two fifths of it (`litShare`), so the many of a well connected node do not cover what they join.

*The layout* (`force-layout.ts`, on d3-force; settled before it is drawn, a graph of more than 200 nodes in a worker of its
own, `layout-apart.ts`, while the panel says it is being read: 1,500 nodes held the page 795 ms and now 70) is one of groups: the nodes that relate to each
other more than chance would have it (`graph-groups.ts`, Louvain's method) are drawn about a middle of their own and
apart from the rest, the more so the more loops the graph has, since a chain or a tree shows its shape as it is. The
forces only mend what is near, so they start from places where every two nodes are as far apart as the links between
them. Only connected nodes are simulated; the others are packed in a block of small marks under them. It takes the
shape of the canvas it opens in: the forces draw it together more across the short side, and what is left is spread
along the long one, only ever apart. A canvas that changes shape afterwards keeps the layout, since nodes that move lose
the reader, until they ask for a fit. Measured 2026-12-22 by the share of each node's five nearest that are of its own
group, and by the crossings: the demo's 120 nodes and 245 edges docked, 37 → 100 % and 948 → 1,178; 120 of a corpus of
films, 77 → 92 % and 24 → 29; 300 of it, 61 → 92 % and 223 → 80. Dagre and ELK's layered, stress and force layouts
crossed 1.4 to 3.3 times as often as the one before on the first, and grouped less. To lay out 120 nodes takes 38 ms,
and 1,500 nodes with 3,000 edges one second.

A node dragged stays where it is put, and those that relate to it alone, in the whole graph, go with it; Alt and an arrow
move the one the keyboard is on, and its menu offers the same. Its place is kept with the graph it was given in, and
nothing is written. Two nodes that relate both ways have an edge for each way, on one line, and pull at each other once.
A line the pointer rests on for 120 ms is lit, its two ends named, and what the relationships say each way stands in a
card (`frontend/packages/gpu/src/PointerCard.svelte`, the atlas's too) beside the line, never over it, wherever along it the pointer goes
(`frontend/packages/gpu/src/pointer-card.ts`); the detail of the node selected says the same of each of its neighbours, which is where a
keyboard and a screen reader find it. The types' colours are one order of seven hues
checked for contrast and colour-blind readers (`frontend/packages/gpu/src/categorical.ts`), which the atlas's clusters share, and a type
always carries its icon too. A dimmed node is mixed toward the page rather than faded, so no edge shows through it.

**The steps on a graph** (`graph-state.svelte.ts`, `GraphCanvas.svelte`). A node expanded brings its neighbours in
place: those drawn already stay exactly where they are (`layoutAround` lays out the new ones alone, about the nodes they
grow out of, in some sixty ticks: 46 ms for 100 around one of 120 nodes, 313 ms among 1,900), save one that related to
nothing until this step, which leaves the rows under the graph for a place by what it now relates to, and each new one
eases from its node to its place. The camera stays, unless a node would lie outside the canvas; a graph narrowed to a
node is fitted to the few left, and whole again it stands as the reader had it. A place once given is kept while its
graph can be gone back to, so Back shows what was seen, and gives back what stood beside it: the node selected, its
detail and the rows listed. Back and Forward stand beside the zoom once a step was taken,
each saying the step it passes, and change no data. A graph grows to 2,000 nodes at most. A path followed is lit, its nodes
numbered in order and the rest dimmed, and is brought into view whole. A canvas has no elements for a keyboard or a
screen reader to reach, so over it lies a listbox of the nodes: the arrows go to the nearest node that way, the active
option says the node, its type and how many it is joined to, and every act has a key and a place in the node's menu.
Nothing is drawn while nothing changes, and an expansion costs a pan no more than the graph alone (the demo's 120 nodes
and 245 edges, 2026-12-22, an NVIDIA GB10: main thread about 1.2 ms a frame at the median, GPU 0.02 ms, with it and
without).

**The atlas** (`@workbench/atlas`). A point's size and opacity follow how many share the view (`atlas-look.ts`): 11 CSS px and
whole for a few, 2.2 px and faint at a million, so a crowd reads darker than a scattering. Those that stand back, of no
group or left out by a filter or a selection, are drawn under the rest, and in a crowd fainter still, up to the size at
which each is read by itself; there they are as strong. The order is a number a point drawn, its index with its state in
the two bits above it (`atlas-order.ts`), made again when a filter, a selection or an arrival changes it, and each point's
place and colour are read by that index: one draw, no vertex for a point that is hidden or has not arrived, and the GPU's
time what it was with the points in their own order (1,000,000 points at the fit, an NVIDIA GB10, 1600 × 1000, median:
0.86 → 0.88 ms at a ratio of 1, 1.13 → 1.11 at 2; the points drawn twice, a layer each, took 1.40 and 1.63). The pointer
finds the point on top of those under it.

**What its regions are called.** Where the description says which columns hold what a point is about (an atlas space's
`topics`, channels of it, the broadest first), the regions are named by them and the points coloured by the broadest: at the
fit by that one, from 1.8 times closer by the next and from twice that by the one after (`levelAt`, `atlas-names.ts`), and
from the level the reader colours by on. Coloured by a grouping that is no topic, the names are its own groups', so what is
written on the map is what the legend lists; a cluster whose points agree on a topic is called by it with its number beside
it, since the topic itself is other points. The seven largest have the checked
hues and the rest the hues that follow them (`hueRgb`), by size alone, so a topic has one colour on every map of the
dataset; the names say which is which. The sizes are told from every point (a sampled map's sample; all the view asks for,
where the reader came closer before the rest had come), so until those are in the points stand grey and the legend holds its
rows' places: a colour once shown is kept, and a group met later takes the next (`Ranks`, `atlas-legend.ts`). The manifest
names no sizes, since it is answered from what the table records of itself and reads no row. Grey is for the points of no topic, a value that is empty,
and they stand back until a search, a selection or a list of neighbours is lit: then what is lit stands in front whatever its
group, as large and as solid as so few points are drawn (`litLook`, up to 5 CSS px), and only the rest stands back. A space with no topics is named by its clusters, each by its number,
smaller and in the muted colour, or by the channel the reader colours by. A name stands at the middle of where most of its
points crowd with few of another group's (`atlas-regions.ts`), never at their mean, which may lie on another group or on
nothing; a group scattered over the map has none, and a few points are named beside them. It is found once the points are in,
from 160,000 of them at the most (38 to 45 ms a level at 1,000,000 points, where all of them took 137 to 219; bun,
2026-12-26). At most 24 names are drawn, the larger group's where two would meet: the other's stands a line or two off its place while that is still over its own
points, then cut shorter, before it is left out. A cut name is read whole where the pointer rests on it. Each fades once its group fills more than the view.
Pressed, a name or its row in the legend is gone to: the camera eases to its region, a screen reader is told where, and what
comes to lie under the pointer is pointed at only once the pointer moves. The row's own buttons select its points
and hide them.

**What it opens on.** A projection leaves a few points far from every other, and a camera that shows them all shows the rest
as a blot. The camera opens on, and a fit goes back to, the box of all but the strays (`atlas-opening.ts`): of 400 points or
more, the largest crowds as many as it takes to leave out at most a fiftieth of the points in all, and only where that rest
makes the map a third wider or higher; two groups far apart are two crowds. The footer's note says how many lie outside what the camera then shows, which is more than the box. While points arrive the box is that of the manifest, or of what has arrived, and is eased to the better
one once, never after the reader has moved. Every point is still reached by zooming out.

**Its gestures.** A drag moves the map and with Shift held draws a lasso; Lasso in the toolbar has the two the other way.
The legend stands open from 960 CSS px of map and closed below, until the reader opens or closes it, which is kept in the browser. Escape clears a
selection made on the map or in its legend. Open, the camera keeps
the points clear of it wherever at least 300 px are left beside it.

While an item's neighbours are listed (`crossFilter.map.near`) each is ringed and joined to the item by a spoke of a pixel and
a half (`atlas-spokes.*`, one instance each, at most 100, under the points), the nearer the stronger, and every other
point is dimmed to about a third of what a filter leaves, so the few joined are read against the map.

**The camera** and the pointer are one for both canvases (`frontend/packages/gpu/src/map-camera.svelte.ts`, `map-pointer.svelte.ts`). It
eases to a fit, a zoom step and a node or point brought into view in 220 ms (`frontend/packages/gpu/src/camera-ease.ts`), at once under
reduced motion; any gesture takes it over, and a press is a drag only once it has gone 4 px. A picked node's
neighbourhood is laid out with that node under the pointer and eases from there. A canvas resized, by a pane opening
beside it or a divider dragged, draws every point where it was and then eases to its new fit; a camera the reader moved
stays, and only what is picked, or the keys are on, is brought to the middle where the new edge would hide it. The
pointer is remembered in its window, not on the canvas: a canvas that moves under a pointer at rest, or draws something
else there, says what lies under it now. Both canvases carry the image
stage's zoom controls, their percent of the fit.

**What a frame costs** (2026-12-22, an NVIDIA GB10, 1600 × 1000 at a ratio of 1, `perf/gestures.ts`'s pan and zoom,
median, before → after). The atlas at 1,000,000 points: GPU 0.92 → 0.84 ms (the points are smaller), the app's own work before the draw 0.1 → 0.4 ms (its names). The graph's overview, 120 nodes and 245 edges with
65 names and 120 icons: GPU 0.02 → 0.02 ms, the app's own work 0.1 → 1.0 ms, 8.8 KB written a frame. The first frame to
write a graph's names rasters them, 12 ms. On a screen of scale 2, four times the pixels, the graph takes the GPU 0.07 ms
and the atlas's million points 1.13, and the main thread what it takes at 1. The readout states each canvas's names, icons
and memory beside their budgets.

## 3. Image

Built by R4 (#65): `frontend/packages/image/src/stage/picture.ts` (the stage), `picture.pipeline.ts` and its four
`picture*.wgsl` files, on the shared device (§2.3).

- **The size check comes first.** The picture's width and height are read from the loaded `<img>` (`naturalWidth`,
  `naturalHeight`) before `createImageBitmap` and before any texture exists, and compared with two numbers: the
  device's `maxTextureDimension2D` (the host asks for the adapter's own, §2.3), and a memory bound for one picture with
  its mips (width × height × 4 × 4/3 bytes against 1 GiB; the bound is this design's). The check picks one of two
  paths:
  1. *one texture*, when both sides fit the limit and the bytes fit the bound;
  2. *decoded smaller*, when a side passes the limit or the bytes pass the bound: `createImageBitmap` with
     `resizeWidth`, `resizeHeight` and `resizeQuality: 'medium'`, to the largest whole size, the picture's shape kept,
     that fits both. The stage says both sizes ("Shown at W × H of W × H pixels") and carries them on `data-natural`
     and `data-drawn`.
  No path asks the device for a texture it would refuse. **Tiles are deferred** (owner, 2026-12-06) to a row of their
  own, made when a real picture needs them; until then a picture past the limit is drawn smaller and says so. The
  suite's software adapter (SwiftShader) offers 8192 a side and the owner's GB10 16384 (measured 2026-12-07, headless
  Chromium 154): 8192² with its mips is 358 MB, so on SwiftShader the 1 GiB bound is never reached before the side
  limit, and the browser suite lowers it (`globalThis.__workbenchPictureBytes`) to test that path.
- **One texture**, `rgba8unorm-srgb`, with a full mip chain made by **TypeGPU's `generateMipmaps`** (owner,
  2026-12-06: maintained upstream with TypeGPU, not a pass of ours). It blits each level from the one above through
  views in the texture's own format with a linear sampler, so on an sRGB format it averages light. It compiles its own
  shader outside the `.wgsl` registry and submits its own command encoder, so the "every shader compiles" test does not
  cover it and the frame meter does not count it; both are accepted, and the checker test below covers it. Sampling is
  trilinear with 16× anisotropy when minified. Before R4 there were no mipmaps (pixi's default), and a page scan
  zoomed out shimmered on pan.
- **Where decoding sits relative to filtering.** A still is 8-bit and opaque, so the texture is sRGB: the hardware
  decodes each texel to linear light before it filters, the mip chain is made through the same view, and so
  minification averages light, not code values (dark text on paper does not thicken when zoomed out). The fragment
  shader then re-encodes to sRGB (`picture-encode.wgsl`) and runs `adjust()` **on encoded values**, which is what the
  sliders did before, and writes premultiplied to the canvas's non-sRGB format. A 1-pixel black and white checker
  drawn at half size reads 188/255, not 128 (the test of R4).
- **Magnified or minified is decided per fragment from both axes.** The shader takes the picture coordinate in
  texels and its `fwidth` on both axes: how many texels one screen pixel spans, from both screen directions. Rerun
  tests the x derivative alone, which holds only for an unturned picture. A span under 0.5 on both axes (magnified
  past 2×) selects the magnification filter below; otherwise the sampler with mips. No control turns the view; the
  browser suite's hook (`@workbench/image/test-hooks`) turns the picture's drawing alone, and the checker test
  reads it turned a quarter at 0.3, where a span taken per axis reads the footprint as nothing and samples unfiltered.
- **When magnified past 2×: antialiased nearest** ("sharp bilinear": texel centres snapped, edges feathered over one
  screen pixel), so a labeler sees real pixels with clean edges; under the deterministic-coverage switch (§6.1) the
  edge is hard.
- **The texel grid is the labeling grid.** Texel (i, j) covers image units [i, i+1) × [j, j+1), and picking, the
  magnetic tool and the brush use that same grid: the stage's view (`ImageView`) is one zoom and pan, written to the
  picture's uniform, which the layers of labels drawn over it read too, and the tools' `screenToWorld` undoes both. A point placed at
  800 % on a drawn texel's centre lands in that texel (a test).
- **Gigapixel** (a server tile pyramid, IIIF-like): needs a viewer door. **Parked**, owner's call.
- **Off the main thread.** The stage fetches the picture's bytes; a worker decodes a raster with `createImageBitmap`,
  at the size drawn (`picture-decode.ts`), and the kept `<img>` reads the same bytes from an object URL, so the picture
  is downloaded once. Decoded from the `<img>` on the main thread it held that thread 597 ms for a 10000 × 14000 PNG
  and 3956 ms for a 20000 × 14000 one resized (GB10, headless Chromium 159, measured 2026-12-10). The worker decodes
  one picture at a time, and a decode whose load was overtaken before its turn is dropped unstarted; one already
  running cannot be stopped. The bitmap is copied into the texture in bands of 32 MiB of rows, a task each: one copy
  of a whole 10000 × 14000 page held the main thread 144 ms, and a band takes at most 13.2 ms (16384 texels wide) and
  6.1 ms (10000 wide). Opening a 10000 × 14000 and a 20000 × 14000 page in the app, the upload made no long task (the
  two of the first, 80 and 61 ms, are the route's render and its view transition; the second made none), and the
  longest animation frames, 166 to 185 ms, carry no script and no blocking time (measured 2026-12-10, GB10, headless
  Chromium 159, `longtask` and `long-animation-frame` observers). A new texture is drawn once
  `queue.onSubmittedWorkDone()` says the copy and the mipmaps are done; drawn before, the frame waited on the main
  thread 416 to 606 ms for the GPU process, and until then the picture before it stays on screen. Only the holder's
  latest load commits a texture: a page turned away from mid-decode or mid-upload never takes the stage, even when the
  page turned to has not arrived (a test). Chromium decodes no SVG from a Blob, so an SVG picture is rasterized from
  the `<img>`, on the main thread; a raster the worker cannot decode is the load's error, said to the person.
- **Memory**, measured by the GPU process's own memory (`nvidia-smi`) with the page open, on the GB10: 881 MiB for a
  10000 × 14000 page (its texture with mips is 712 MiB), and 1114 MiB for a 20000 × 14000 one drawn at 16384 × 11468
  (956 MiB), against 150 to 195 MiB for a 900 × 1200 page. The `ImageBitmap` is closed after upload; the bytes and the
  `<img>` are kept (the restore's source and the magnetic tool's pixel source). The kept bytes are the encoded file
  (a 20000 × 14000 PNG of 30.1 MB), held as a `Blob` in the browser process; the loaded `<img>`, never drawn, holds a
  second copy of the encoded bytes in the renderer and no decoded pixels (renderer memory +33 MB for that PNG,
  measured 2026-12-10). On the CPU, a decode holds its encoded bytes, its full-size pixels and, when it
  resizes, the smaller copy at once: for a 20000 × 14000 page about 1.1 GB, then 751 MB for the bitmap until it is
  uploaded. Pages turned faster than they load (huge, big, huge, big, huge, 400 ms apart, on the GB10 with the stress
  corpus, which holds one 20000 × 14000 page) raised the renderer's memory from 713 MiB to a peak of 3826 MiB, and it
  settled at 800 MiB on the huge page; the GPU process's device memory peaked at 1254 MiB (measured 2026-12-10). The
  worker decodes one page at a time and drops a decode overtaken before its turn, so the peak is one decode and at
  most one bitmap waiting to be uploaded. Before R4 neither large page was drawn
  at all: pixi's own device keeps the default 8192 texture side, and both raised validation errors and drew nothing.
  Over six item changes the stage made seven picture textures and destroyed six: none is left behind.
- **Reads match the screen.** Any tool that reads pixel values reads the picture before `adjust()`, never the
  adjusted output: a slider does not change what the magnetic tool snaps to.
- **Colour adjustments in the picture's own fragment shader**, no extra pass (pixi's `ColorMatrixFilter` rendered the
  sprite to a texture and filtered it, one more full-screen pass whenever a slider was off 1):

```wgsl
// c is sRGB-encoded: a still re-encoded after linear filtering, or a video frame's copy.
fn adjust(c: vec3f) -> vec3f {
  let luma = dot(c, vec3f(0.2126, 0.7152, 0.0722));
  var v = mix(vec3f(luma), c, adj.saturation);
  v = (v - vec3f(0.5)) * adj.contrast + vec3f(0.5);
  v = v * adj.brightness;
  return clamp(v, vec3f(0.0), vec3f(1.0));
}
```

  The order is the colour matrix's it replaces (saturation, then contrast, then brightness), so brightness and
  contrast draw as before. **Saturation uses Rec.709's weights** (owner, 2026-12-06), not pixi's equal thirds, so a
  desaturated picture changes slightly. A slider step is one uniform write and the picture's one pass; the labels'
  canvas above is not drawn again (a test counts both).
- **The stage's layer contract** (`frontend/packages/image/src/stage/layer.ts` `StageLayer`). The stage is one pass on the shared device:
  the canvas cleared, the picture (a still's texture or a video frame's), then each layer's `record(pass)` in the order
  added, submitted once. A layer's `ready(gpu)` runs on each device it is given (the first, and the one after a loss)
  and `lost()` when one goes; there is no `present()`, since no layer draws on a canvas of its own. A layer is added
  with `picture.addLayer` and taken off by the function it returns. Until #66 the one layer was pixi's labels, on a
  transparent canvas stacked above. #66 adds the first layer that records into the pass (boxes and
  opaque outlines), then #84 (fills, translucent outlines, links) and #85 (hover, selection, compare's second layer,
  chips): the split of R5 in three (owner, 2026-12-06).
- **A video until #72.** Each frame the `<video>` presents is copied into the stage's own texture
  (`copyExternalImageToTexture`, one mip level, made again only when the frame's size changes) and drawn as a still
  is, with the sliders, and every layer above it. #72 replaces the `<video>` as that texture's source with **path A′**
  (owner, 2026-12-07): mediabunny reads every frame, WebCodecs decodes it, and it is copied into the same texture,
  playing and paused, with a hidden `<audio>` as the sound and the clock. The stage's texture and its layers do not
  change.
- **Device loss.** On a loss the stage drops its texture, uniforms and bind group and tells its layers; on the next
  device it makes them again, decodes the still again from its kept bytes in the worker and uploads it (or copies the
  video's current frame), and draws, with no reload (a test, on a paused video's frame).
- A lesson kept for any later overlay that maps values to colours (a heat map, a class mask): filter after the
  mapping, never before. Rerun minifies a colour-mapped image with nearest for this reason.

## 4. Video

One path draws a video (path A′, ADR 0045, `@workbench/timeline/film`): the app's own. mediabunny reads the file's sample
table, a WebCodecs `VideoDecoder` decodes it, each decoded frame is copied once into a ring of textures on the image
stage (#65's `PictureStage`) and its `VideoFrame` closed in the same callback, and the stage draws from the ring,
playing and paused. A hidden `<audio>` element playing the same file is the sound and the clock. There is no external
texture, no second path for playing, and no hand-over between two clocks.

| | Playing | Paused, stepping, scrubbing |
|---|---|---|
| Who decodes | the app's `VideoDecoder`, fed from the sample table | the same decoder |
| How a frame reaches the GPU | one `copyExternalImageToTexture` into a ring slot; the `VideoFrame` closed at once | the same |
| What is kept | the ring: frames around the playhead, bounded in bytes | the same |
| Who is the clock | the `<audio>` element, smoothed (§4.3) | a frame of the file's table (§4.3) |

Why one path: the owner's measurements (#72) found the element's frame for a time is the browser's choice, so exactness
paused needed the app's decoder anyway, and with it a second path while playing bought one copy a frame at the price
of a hand-over between two clocks counting from two zeros. WebAudio was not taken as the clock: it shifts the pitch at
0.5× and 2×, where the element keeps it (1005-1014 Hz for a 1 kHz tone, against 1000 Hz).

### 4.1 Reading the file

**The demuxer** is mediabunny (`mediabunny`, pinned exactly, MPL-2.0 unmodified, `NOTICE`), reading the signed link by
byte ranges through the app's own source (`packages/timeline/src/film/byte-source.ts`, a mediabunny `CustomSource`, mediabunny's
own prefetch off and its cache empty). A read that none of the bytes held or on their way covers starts its own
closed-range GET at its first byte at once, whatever else is in flight, and is answered as its bytes arrive; a read
inside a range on its way waits for that range's bytes. A request at a place no recent request reached asks 1 MiB, one
going on where a recent request ended twice that request, from 256 KiB up to 8 MiB, each cut short where bytes held or
on their way begin; a read past a request's middle starts the next request where it ends, so a film read on from one
place waits on no request's round trip once the first is under way. A read that starts a request cancels every request
nobody waits on, so the place a jump left is not read on. 24 MiB of recent ranges are held, the least recently read let
go first, a cancelled request's bytes as a copy of what it brought. Each request pays the media door's fixed cost before
its first byte (§4.2), which is why a jump's first request is not the least a read needs. mediabunny's own `UrlSource`
was not kept: its network prefetch could hand a jump's far read to the worker reading on from the film's start, so the
jump waited for every byte between (17-24 s in `film.spec.ts`'s long jump, one second a read). On
the demux path it starts no worker and uses no `eval` or WebAssembly
(read in its source); the suite runs it under the app's CSP with no violation and a clean console (`film.spec.ts`).
Its log goes to the app, never the console (`Logging.level`): a warning while a file is opened is a reason the file is
not drawn exactly.

**The table** is read one group of pictures at a time, by metadata-only packets (`EncodedPacketSink.packets(...,
{ metadataOnly: true })`), the group the playhead is in and the next one when the feed crosses into it; the groups far
from the playhead are let go (24 kept). A frame is `(pts, seq)`: its presentation time as an integer in the track's
resolution and its place in decode order (mediabunny's `sequenceNumber`), unique even where two frames share a time.
Nothing assumes a rate. A frame that ends at or before zero (an edit list's trimmed start) is decoded as a reference and
never presented.

**Edit lists** (measured on the test films in the suite's Chromium 159; `scripts/test_films.py` writes them, and FFmpeg's
reading of each is its `<film>.json`): mediabunny applies the first non-empty edit and a leading empty edit to every
timestamp. An H.264 file with B-frames starts at 0 (FFmpeg's edit list for the B-frame delay); a file whose edit list
trims three frames presents frame 3 first, at 0; a leading empty edit of 0.5 s starts frame 0 at 0.5 s; each as FFmpeg
presents it. An edit list of several edits makes mediabunny warn "Unsupported edit list: multiple edits are not
currently supported. Only using first edit.", and the file keeps the element's path (§4.5).

**The gate.** mediabunny is given the formats MP4, MOV, WebM and Matroska alone. Before anything is decoded,
`VideoDecoder.isConfigSupported(config)` is asked, the track's rotation read (`getRotation`; a turned picture keeps the
element's path, since the ring's textures are the coded size), and the frame's size held to the device's
`maxTextureDimension2D`. Any of them refused keeps the element's path (§4.5). An opening is bounded to 30 s, and one
file is opened at a time, so a log line of mediabunny's is the file's own.

### 4.2 The decoder and the ring

**Feeding** (`feed.ts` holds the rules as a pure function, `decoder.ts` runs them):

- *Go on past the wanted frame until it comes out.* A decoder may hold frames back until it is fed further, and how far
  is not known in advance; the feed does not stop at the wanted frame's sample.
- *Cross into the next group.* The feed never stops at a group's end: the last frames of a group would stay inside the
  decoder until a flush.
- *No `flush()` on a step.* It is called once, when the file's last sample is fed, and the decoder is reset before
  anything is fed after it.
- *Back-pressure.* No chunk while `decodeQueueSize` holds 4; feeding resumes on the decoder's `dequeue` event.
- *Frames out as soon as they can be* (`optimizeForLatency`, `film.ts`). Chromium 159's software H.264 decoder otherwise
  held 8 frames back, more than a ring of 8 keeps after its playhead: the flush at the file's end brought them all out
  at once, the last frame found no room, and it was decoded again from its keyframe.
- *Restart* at the wanted frame's keyframe when the frame is behind where the decoder started, already out, or past the
  group after the one being fed; and, while playing, when it is in the group after the one being fed: the clock does not
  wait while the rest of a group is decoded, so a decoder slower than the film (a 4K file on a slow decoder) skips to the
  clock's group and draws on from there instead of falling further behind. The keyframe is one the browser can start from: mediabunny's
  `getKeyPacket(..., { verifyKeyPackets: true })` reads the packet's bitstream, and Chromium's decoder starts on an IDR
  picture alone (measured on `open-gop.mp4`: started at an open group's I-frame, it made eight decoders and gave no
  frame). A wanted frame that leads its keyframe in presentation order (an open group's leading B-frames) is decoded
  from the group before. Going on across groups needs no such keyframe, and an open group's frames come out of it. A
  decoder restarted and not fed yet goes on from its keyframe: the feed may wait between a restart and its first chunk
  (its queue, the frames an animation frame may be fed), and the frame asked for again then is not another restart (counted
  so, a refill paced at its first chunk spent both restarts at once and failed the file: a 2-hour 1080p film, 3 of 3).
- *At most 2 restarts for one frame* (`RESTARTS_PER_FRAME`, counted by the frame, reset when it comes out). A frame the
  decoder still does not give fails the file, which keeps the element's path from the frame shown (§4.5); without the
  bound a frame that never comes out made a decoder at every animation frame.
- *A decoder closed on its own* by the browser reclaiming it (`QuotaExceededError`) is made again and fed from the
  keyframe. Any other error of the decoder fails the file: Chromium reports a corrupt sample as "Decoding error.", and
  every decoder made again stopped on the same sample (`lost-frame.mp4`, `broken.mp4`).

**Matching outputs to frames.** Each chunk's timestamp is the frame's `pts` in the track's own units (and its duration
too), which `VideoFrame` hands back unchanged, so a map from that integer to the frames fed under it (oldest first, for
frames sharing a time) names each output with no rounding.

**The ring** (`ring.ts`) holds slots made on the stage's device (`PictureStage.frameSlot`), each an `rgba8unorm`
texture an output is copied into the browser's way (`writeFrameSlot`, `copyExternalImageToTexture`, which converts the
frame's colours whatever its format, bit depth, chroma, colour space or place in memory) and closed in the same
callback, so no decoder surface is held past its copy: by construction, the ring's `offer` closing it in a `finally`.

**A refill is spread over animation frames.** After a film opens and after a long jump the decoder runs ahead of the
page, and every frame it gives between two animation frames was a copy in one of them: on the owner's 720 × 576 H.264
4:2:2 film, one animation frame held 84 copies and 138 to 148 MiB, its CPU time up to 22 ms and its frame up to 87 ms,
read off Chromium's trace. The `perf=1` readout cannot say it: it charges every copy made between two of the stage's
on-demand draws to the next frame it draws.
What bounds it is what the decoder is fed: every frame that comes out costs the GPU process's main thread, kept or not
(Chromium uploads its planes to a shared image made for it as it hands it out, then its copy into the ring converts it),
about 0.6 ms a frame and 2.35 ms a megapixel (traced in Chromium 159 on the NVIDIA host: 5.5 ms a 1080p frame, 1.6 ms a
720 × 576 one). The feed waits for the next animation frame once it has fed `FEED_BYTES_PER_FRAME` (20 MiB, `decoder.ts`),
each frame counting its bytes in the ring and 1 MiB, one frame at the least: about 12 ms of the GPU process an animation
frame, two 1080p frames, seven of the 720 × 576 film's, one 4K frame. Bounding the frames copied instead (4) asked about
50 ms of it at 1080p: every animation frame stretched to about 76 ms and the canvas's frames waited behind it for up to a
second (a 2-hour 1080p film's jumps, `perf/films.ts`'s `refill`); fed the bytes, its slowest canvas frame is about 20 to
40 ms, and its jumps take about twice as long.

**Not chosen: copying a frame's planes.** A 4K frame copied the browser's way costs the GPU process about 17 ms
(`copyExternalImageToTexture` of a 3840 × 2160 I420 frame in memory, 60 copies waited on, on the NVIDIA host below),
against about 2.6 ms for `VideoFrame.copyTo` of its planes into a buffer and three `writeTexture` into `r8unorm`
textures converted to RGB by the picture's shader, which let the page draw at 60 Hz at 2× on a 4K film where the
browser's copy held it to 112 animation frames in 5 s (the table below). The planes path was built and measured
(2026-12-11) and taken out (owner, 2026-12-12): the owner's corpus is H.264 4:2:2, which it never takes (it read I420
and NV12 at 8 bits alone), so every one of their films made its ring twice on open, for the planes and then for the
browser's copy. It is the measured option for when 4K matters. One more, not measured: importing each frame as an external
texture (`importExternalTexture`, the GPU's own YUV sampling) and drawing it once into the slot, which keeps the
browser's colour conversion and may cost less than its copy.

It is bounded in bytes: 256 MiB by default, a frame's bytes 4 a pixel (`slotBytes`): 32 frames at 1080p and 8 at 4K,
never fewer than 3. A third of the slots are kept
behind the playhead, because an annotator steps back: a step back inside the ring is a lookup, and with 300 slots the
100 behind the playhead decode nothing (`film.spec.ts`). An output outside the window is closed without a copy,
and so is one an edit list trims. A slot whose write fails goes back to the spare ones, and the file keeps the
element's path. The table is read a group at a time and kept whole, nothing read let go: a 3-hour film at 25 fps is
about 270,000 entries, 31 MiB once every group is read (measured on `FrameIndex` in Bun's JavaScriptCore, 121 bytes an
entry, in groups of 50; V8's figure not measured). On a device loss the ring is let go
and made again on the new device, and the frame shown is decoded again (`attachFrames`'s `lost` and `ready`).

**A long jump shows no frames in between**: a frame that comes out on the way is drawn only within 3 frames of the
target, counted in the table; otherwise the old frame stays, and the stage says it is decoding after 400 ms. A step
shows its own frame and no other: a step back that is decoded again from its keyframe would otherwise draw the
group's earlier frames on the way, and the next step would go on from a frame never shown.

**Measured in the suite's Chromium 159** (software decoding, SwiftShader; `film.spec.ts`'s readings; every frame copied the browser's way, before the planes), 100 steps on and
100 back:

| Film | Ring | Steps decoded | p95 decoded | p95 from the ring |
| --- | --- | --- | --- | --- |
| 320×180 H.264, B-frames | 1,165 slots | 1–3 of 220 | 24–52 ms | 0.9–1.7 ms |
| 320×180 VP9, uneven times | 1,165 slots | 1–3 of 220 | 10–52 ms | 0.8–1.2 ms |
| 1080p H.264, B-frames, a keyframe every 60 | 32 slots | 21 of 200 | 262 ms | 0.7 ms |
| 4K H.264, the same | 8 slots | 60 of 200 | 4.6 s | 126 ms |

The queue never held more than 4 chunks in any of them. On a 2-hour 1080p film (25 fps, `scripts/test_films.py
--long`), the first frame was drawn 4.1 s (MP4) and 1.6 s (WebM) after the page was asked for, the page itself
included, and an exact frame 10 s before the end 0.4 s and 0.2 s after it was sought, with a JS heap of 17 to 21 MiB.
**Measured on a real GPU** (an NVIDIA GPU on Linux arm64, Chromium 159, 2026-12-11; `VideoDecoder.isConfigSupported`
answers no hardware decoder for H.264 there, so decoding is software and its frames are I420 in memory), 5 s at each
rate and 100 steps on and 100 back, first with every frame copied the browser's way, then as its planes (the option
not kept, above):

| Film | Copy | Ring | 0.5× drawn / skipped / missed | 1× | 2× | Steps decoded | p95 decoded | p95 from the ring |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1080p H.264 | browser's | 32 slots | 74 / 0 / 0 | 146 / 1 / 10 | 268 / 25 / 25 | 33 of 200 | 201 ms | 0.5 ms |
| 1080p H.264 | planes | 86 slots | 74 / 0 / 0 | 147 / 0 / 0 | 279 / 15 / 14 | 34 of 200 | 118 ms | 0.4 ms |
| 4K H.264 | browser's | 8 slots | 75 / 0 / 14 | 147 / 0 / 29 | 103 / 192 / 49 | 81 of 200 | 354 ms | 0.5 ms |
| 4K H.264 | planes | 21 slots | 74 / 0 / 14 | 146 / 1 / 27 | 235 / 60 / 57 | 61 of 200 | 206 ms | 0.5 ms |

(`missed` counts animation frames, two to a film frame at 1× on a 60 Hz display.) **The browser's copy was the bound at
4K**: over the 5 s at 2× the page's main thread was idle (a CPU profile: 5.9 s idle, 0.28 s in
`copyExternalImageToTexture`), the decoder kept up (355 frames out), and with the copy stubbed out the page drew at
60 Hz (301 animation frames, against 112 with it). One `copyExternalImageToTexture` of a 3840 × 2160 I420 frame in
memory into `rgba8unorm` cost about 17 ms of the GPU process (60 copies, waited on); `VideoFrame.copyTo` into a buffer
and three `writeTexture` of its planes into `r8unorm` about 2.6 ms. Copied as planes, the page draws at 60 Hz at 2× (300
animation frames), and the skips left at 2× are the decoder's: it gives about 59 frames a second at 4K (295 in 5 s), just
under the 60 the film needs. A cold step at 4K as planes decodes from its group's keyframe at that rate, a p95 of
206 ms, within 250 ms.

**A jump's reads** are measured by `perf/films.ts`' far jumps (2026-12-13): each film opened, then jumped five times by
one press each, every request answered as late as the media door's fixed cost makes it, which on the viewer over the
pinned RustFS is 5, 69 and 160 ms a request at 0, 20 and 50 ms of store latency (three store requests before a Range's
first byte, #105). Per jump, at 0 and 160 ms a request, with the sizes of §4.1, and in brackets with the first sizes the
app's source had (256 KiB at a new place, at most 2 MiB, no read-ahead):

| Film | Requests | MiB | Time to the frame, 0 / 160 ms |
| --- | --- | --- | --- |
| tv2, 720 × 576, 0.8 Mbit/s, 80 min (the owner's) | 1.4 (2.0) | 1.8 (0.85) | 438 / 556 ms (430 / 655) |
| 1080p, 4.5 Mbit/s, 10 s, a cold jump 5.9 s on | 1 (4) | 2.4 (3.2) | 491 / 485 ms (523 / 732) |
| 4K, 16 Mbit/s, 10 s, a cold jump 5.9 s on | 4 (6) | 11.4 (8.2) | 1135 / 1238 ms (1125 / 1349) |
| 1080p, 0.2 Mbit/s, 2 h | 1 (1) | 1.0 (0.25) | 1360 / 1509 ms (1374 / 1513) |

A jump's time is its decode's once its first bytes are in; what the sizes save is the round trips the door's fixed cost
adds, which grows with the store's latency. Asking 8 MiB at a new place made every jump one request but read 8 MiB a
jump, and was no faster (tv2: 465 / 620 ms).

The ring stays at 256 MiB, 8 frames at 4K: a step back of more than 2 frames at 4K decodes.

### 4.3 The clock

**Playing, the `<audio>` element is the clock**, its pitch kept at every rate (`preservesPitch`). Its `currentTime`
moves in steps and is read late by as much as an animation frame, so the clock (`clock.ts`) runs at the wall clock
times the rate and is pulled toward the element's word, a share of the difference that grows with the time since its
last answer (`1 − e^(−t/0.25 s)`) when behind it and soon when ahead of it (`1 − e^(−t/0.05 s)`), never back; a
difference past 0.25 s (a seek, a stall) is taken at once. After a press it stands at where playing began until the
element's time first moves: the element's sound is slow to start (measured in the suite's Chromium at 1×: its time moved
7 ms at the press, stood still, moved 12 ms, stood still for 50 ms, then went on in even steps), and a clock running from
the press showed frames up to 90 ms of the film before their sound at 2×. It takes the output's latency off as film
time, the latency times the rate (`AudioContext.outputLatency`, read once a press has let the page make a sound graph; 0
before that), and never answers before where playing began. Clocks anchored on each change of the element's word instead
jumped as the word did: in the suite's Chromium they skipped 7 of a 30 fps film's 90 frames in 3 s at 1×, each of them
decoded in time. Each animation frame the frame of the table that holds the clock's moment is drawn when the ring holds
it; the decoder is kept 8 frames ahead, paused as playing, or as many as the ring keeps after the playhead (5 in a ring of 8),
since a want for more than it keeps is never met. With 3 ahead while paused, the suite's Chromium under load named
frames before they were decoded at 1× (2 of some 90 in 3 s); with 8, none at 0.5×, 1× or 2× (`missed`). A frame
whose whole time falls between two animation frames is passed, as on any display.

**What the suite holds and what it reads.** How many frames are skipped or missed, the share of animation frames on the
element's frame, and the clock's median error against the element depend on the animation-frame rate and the host's
load, so the browser suite logs them as readings and holds none: a gate that moves with the load is a flaky gate. It
holds what holds at any rate, judged against the animation frames that happened: a frame the clock named and the ring
held when an animation frame ran is the one drawn at it, and the moment it drew is the clock's own answer
(`film.spec.ts`); the clock's agreement with the element is held by `clock.test.ts` on a clock of its own.

**Paused, the playhead is a frame, not a time.** A step goes to the frame beside the shown one in presentation order; a
seek to the frame the time falls in; the element's clock is put a quarter of the way into the frame shown, so playing
again starts on it. A label's time is the unit of the item's declared base (#95) whose start is nearest the frame's
start.

**The two zeros.** The element counts time on Chromium's demuxer's timeline, the frames on mediabunny's, each with
the edit list applied by its own reader. They are not compared at run time: the element's earliest buffered moment
is not the zero of its timeline (a sound's encoder priming is buffered from before zero, -21.3 ms on the B-frame film,
and a file opened far from its start buffers only there), so a check on it refused good files. The suite holds both
readers to FFmpeg's times on every test film (`film.spec.ts`: at every animation frame while playing, the frame drawn
is the one whose time holds the element's less the latency), and a file either reader doubts keeps the element's path.

**A pause stops the clock**, and the element is put inside the frame shown; playing again starts the clock where the
element is, at once. **Playing, the ring follows the clock's frame**, not the frame drawn: a decoder that falls behind
(a slow store, a 4K file on a slow decoder) draws the latest frame it holds before the clock's and is wanted at the
clock's frame, so it catches up instead of filling the ring behind a still picture.

A film with no sound is played by the same element, which plays the video file's (silent) timeline.

### 4.4 Tracks: interpolated on the GPU

Every pair of consecutive keyframes of every track is one static instance (64 B):

```
boxA vec4f | boxB vec4f | tA 2×u32 | tB 2×u32 | row u32 | flags u32 | pad
```

`tA` and `tB` are integers in the item's time base (§5.3), 64 bits as two words. The vertex shader subtracts `tA`
from the `time` uniform as integers, with borrow, and only then converts to float:
`f = clamp(float(time − tA) / float(tB − tA), 0, 1)`. It mixes the boxes and collapses the instance when `time` is
outside `[tA, tB)`. The rules of `tracks.ts` are encoded in the instances: hold after the last keyframe is a segment
with `boxA == boxB` and `tB` at the largest value; an outside keyframe ends the segment before it with a hold. The
fragment shader is the quad SDF.

- Playback: **one uniform write a frame**, no CPU per track, no buffer upload. 20 tracks × 30 keyframes are 580
  instances (37 KB); 1,000 tracks × 100 keyframes are 6.4 MB.
- An edit rewrites one or two instances.
- Picking evaluates `boxAt` on the CPU only on a pointer event.
- `tracks.ts` stays the single definition of the rules; a unit test compares the instances' evaluation with `boxAt`.
- **On the label format.** A keyframe is a row whose `time_start` is its frame's number at the film's frame rate, its
  time base one over that rate (`docs/PUBLISHED-LABELS.md` § Time). A keyframe is on the playhead's frame exactly when
  the two numbers are equal, so no tolerance decides it (`tracks.ts`). On a decoded file the playhead is a frame of the
  file's table, and a keyframe is the unit of that base whose start is nearest the frame's start (§4.3). A track as one row with keyframe lists is a further label-format change and an open owner decision
  (§11).

*As built (#71).* A stretch is two records of the shape renderer's own (32 bytes each, kind 4: `scene.ts`
`packSegments`), its start's box and unit and its end's, in a batch of their own drawn by the shapes pipeline after the
delta, so it takes the style table, the highlight, the dim and the fragment every other box has; the second record of
each pair draws nothing. A held stretch carries a flag rather than a largest end. The playhead is a `vec2u` uniform of
the layer's bind group, subtracted from a stretch's units with the borrow by the one function the strip shares (`frontend/packages/gpu/src/core/time-offset.wgsl`). The
stretches come from `tracks.ts` `segmentsOf`, and a unit test evaluates the packed words by the shader's arithmetic in
float32 against `boxAt` on every frame of a track holding every rule. A keyframe row is drawn by its stretch alone
(style flag 64, `STYLE_TRACKED`), whatever batch holds its own box; hiding a track is its rows' hidden flag. The CPU
works a track's box out with `boxAt` only when it is asked for, a pick, the editor's handles or a link's end, once per
playhead. A frame the video presents runs the playhead's move inside the stage's draw (`PictureStage.drawAfter`), so a
frame asked for meanwhile is that frame and not one more. Name chips are not drawn on a video: the canvas sets none
there, as before.

At 20 tracks this saves well under a millisecond a frame (prepare p99 is 0.7 ms today). Its value is the shape: it
removes the full `sync()` per presented frame and holds for thousands of tracks. Read on the NVIDIA host
(`docs/PERFORMANCE.md` § The labels on TypeGPU, the `tracks` case of `frontend/app/perf/films.ts`): a played frame's CPU
0.9 ms at the 99th percentile with 20 tracks of 30 keyframes and 0.7 ms with 1,000 tracks of 100, no storage buffer
written in either.

### 4.5 Files the app does not draw exactly

A file of another format, with no video track, of a codec the browser's decoder refuses, with a timeline of several
edits, a picture its file turns, or frames larger than the GPU's textures, keeps the `<video>` element's path; so does
one whose decoding fails later (the decoder's error, a read that cannot be signed again, a frame that does not come
out), from the frame shown. Its frames are copied into the stage as the element presents them, a step is a seek to the
middle of the next frame at the declared rate, and the stage says "Frames are approximate for this video: <reason>",
the library's own words its tooltip. Where the element decodes no picture either (`videoWidth` 0: HEVC in a Chromium
without a platform decoder), the stage says "This video's picture cannot be shown in this browser: <reason>. Its sound
plays." Only there do the assumed rate, the middle-of-frame seek and the half-frame tolerance remain.
The explorer's player draws every video this way for now: it labels nothing.

**Colour.** The browser converts YUV to RGB on the copy (`copyExternalImageToTexture`, sRGB, not premultiplied), as it
does for a still, so a paused frame and a playing one are the same pixels: they are the same texture. Sources with more
than 8 bits or HDR are shown as the browser tone-maps them and are not called supported.

## 5. Audio

### 5.1 Waveform

The workbench's waveform is already the stronger design, and this section keeps it. `derive` decodes on the server
with PyAV for the viewer (ADR 0043), streamed, never in the browser, and answers three levels a bucket on a decibel scale. Rerun's audio view
decodes the whole file to PCM in memory (on the web, on the main thread), refuses past 512 MiB (about 23 minutes of
48 kHz stereo), and draws one 4,096-bucket envelope of a mono downmix with an admitted blocky band of zoom levels
past about 90 s. What changes here is where the levels live in the browser (a texture, not rectangles), how they
travel (bytes, not base64 in JSON), and how a pixel picks its bucket (anchored, so the band does not crawl).

- **Channels: as `services/derive/src/derive/peaks.py` does today, unchanged.** Each bucket's negative and
  positive peaks are taken **over every channel's samples**, and its RMS is **the loudest channel's**
  (`_reduce`: `power = square(buckets).mean(axis=2).max(axis=0)`). The code records why the RMS is not a mean over
  channels: "A mean over the channels would put speech in the centre channel of a 5.1 mix 7.8 dB below what it is".
  A sound on one of two channels therefore shows at full height. Rerun's mono downmix is the thing not to copy: in
  its own words, out-of-phase content cancels and a one-sided sound shows at half amplitude. One lane, not a lane a
  channel; a per-channel view is a later option the same door could serve.
- **Data**: the levels as bytes in one texture, `rgba8uint` rows of 4096 texels, (negative peak, positive peak, RMS,
  unused) per bucket, with every pyramid level appended and a small table of (offset, count) per level in a uniform.
  360,000 buckets and their pyramid are 176 rows: 2.9 MB.
- **Pyramid**: halving levels built in bytes, **anchored at bucket 0**: bucket `j` of level `k` covers base buckets
  `[j·2ᵏ, (j+1)·2ᵏ)` whatever the view shows. Peaks take the larger; RMS is the mean power through a 256-entry
  table, as the viewer's own fold does. 2.5 ms for 1.08 M buckets, against 17 ms per level for today's float path.
- **Drawing**: one quad for the lane. **Per frame the CPU writes one uniform**; scrolling 3 hours costs the same at
  any zoom.
- **Stable panning: an anchored, quantised bucket ladder.** Two rules, taken from Rerun's time-series view (its
  audio view has neither):
  1. *The bucket width is quantised.* The shader does not use "base buckets per pixel" as it is, because that value
     changes in its last bits from frame to frame and every boundary would move with it. It rounds the value **up**
     to the ladder 1, 2, 3, 4, 6, 8, 12, 16, 24, … (a power of two, or three times one). Rounding up keeps every
     drawn bucket at least one pixel wide; the ladder keeps the coarsening under 1.5×.
  2. *The buckets are anchored on the timeline, not on the view.* A pixel's drawn bucket is
     `b = floor(position / w)`, where `position` is the pixel's place in base buckets from the start of the
     recording and `w` is the ladder width. For `w = 2ᵏ` the shader loads one texel of level `k`; for `w = 3·2ᵏ` it
     loads three neighbouring texels of level `k` and combines them (larger peak, mean power). A pixel that straddles
     two drawn buckets takes the larger of the two **whole** buckets; it never samples one value at its centre.
  What a drawn bucket shows then depends only on `b` and `w`. Panning moves the picture without changing it, and
  zooming changes it only when the width crosses a ladder step.
- **Integers before floats.** `position` is computed as an integer base bucket plus a float fraction: the view's
  origin is split on the CPU into (integer bucket, fraction), and the shader adds the pixel's offset to the fraction
  and carries into the integer. A float32 cannot hold bucket 1,000,000 and a sub-bucket fraction at once.
- **Wire**: the peaks door answers Arrow IPC, one row whose `levels` is a `binary` cell of three bytes a bucket
  beside its scalars (`docs/design/data-path.md` §5), so the bytes reach the texture with no string step: they are
  copied once into four-byte texels with every coarser level after them, and that array goes to `writeTexture`. The
  answer also names the stream's **sample rate** (`sample_rate`, `int32`) and the **samples per bucket**
  (`samples_per_bucket`, `int64`), so a bucket's edges are exact sample numbers and the audio's time base (§5.3)
  needs no second request. The door and its one consumer move in the same commit.
- **Past 2 pixels a bucket, buckets are drawn as steps** (owner, 2026-12-11). The strip invents no detail between
  buckets and interpolates nothing: from 2 CSS pixels a bucket on, a pixel column shows the one bucket its middle is
  in, so each bucket is a flat step exactly as wide as it is, its edges where the bucket's are, counted from the
  recording's start like every drawn bucket above. A scroll moves the steps without changing them.
- **How fine the buckets are.** `derive` gives each recording the fewest whole samples a bucket that keep it, and a
  second more than its header says, within 360,000 buckets, never under a millisecond's (owner, 2026-12-11): an hour
  has just under 100 buckets a second, ten minutes 599, and anything under six minutes 1,000 (980 at 44.1 kHz). A
  3-hour file has 33 a second. The second is room for a header that understates: made buckets fold only in pairs, so
  without it one frame past an exact header would halve what is seen.
- **Where bucket 0 is.** At 0 on the media's own clock, the time `currentTime` counts. Measured in the browser suite's
  Chromium (159): sound whose every stream starts 2 s in plays from `currentTime` 2 in MP4, WebM, Matroska and Ogg
  (nothing is rebased), and a film's soundtrack that starts 2 s in is heard from 2, so `derive` answers silence up to
  the sound's first frame; sound stamped after a hole is heard straight after what preceded it, alone or under a
  picture, so no later stamp moves a bucket.
- **The closest zoom is in the media's own units**: one unit of the strip's time base (a recording's sample, a film's
  frame) is 24 CSS pixels wide, the unit being the sound's sample where the base is finer than it (a player counting
  in microseconds, a 90 kHz timescale). 24 pixels is wide enough to hold with a pointer and to tell two neighbouring
  keyframes' diamonds apart, and 51 units cross a 1,228-pixel strip; nothing closer would show or place anything
  more, since a label's time is a whole unit. It stops sooner on a recording of hours: a pixel column's number,
  counted from the recording's start, is a `u32` in the shader, and the strip asks for at most 2³¹ columns over the
  whole recording (half the range, because a column is a whole number of 65,536ths of a bucket and may be drawn up to
  1.75 times finer than asked), which is 12 device pixels a sample for an hour of 48 kHz and 4 for three hours. At
  that zoom a time in view is placed by the GPU within a thousandth of a pixel (the whole-number difference from the
  origin is under 2²⁴; `axis.test.ts` computes it in 32-bit floats). Every zoom control takes the one path
  (`TimeStrip`'s `zoomBy`), and the canvas's zoom-in says "this is the closest zoom" there. A windowed peaks door
  (`?from=&to=&rate=`) that fills a second "detail" texture with the samples themselves, drawn as a stroke, is not a
  row yet (§10); until it is, the samples of a bucket are not shown, only the bucket.

### 5.2 Spectrogram

**Decision: precomputed by the viewer, as tiles; a GPU FFT only later and only for a zoomed-in window.** Rerun has no
spectrogram, so there is nothing there to check this against.

Why not a GPU FFT as the base: it needs the PCM in the browser. Three hours at 16 kHz mono is 173 M samples (346 MB as
int16), `decodeAudioData` cannot stream, and a WebCodecs audio path needs the same demuxer as §4.1. `derive` already
decodes with PyAV for the viewer, a decode slot and an address-space limit each (ADR 0043).

- **Tiles**: mel magnitudes in dB as bytes, 96 bins × 4,096 columns a tile (393 KB raw), levels halving in time and
  anchored at the recording's start, like the waveform's pyramid. Base columns are a hundredth of a second (a Hann
  window four columns long, centred on its column); the coarse levels, from the first within 16,384 columns to the
  first that fits one tile, are built in one streaming pass and kept like the peaks (at most 3.2 MB of cells, about
  twice the coarse level's, whatever the length: anything under 164 s keeps its base level, nothing else to build);
  fine tiles are decoded for their own time span on demand (a seek and half a second of pre-roll, the first frame
  placed by its own stamp) and kept on their own, a kept one answered without the coarse build. Channels follow the
  peaks' rule, never a mean over channels: a column of the level a build reads the sound for (the coarse level, or a
  fine tile's) is in each band the loudest channel's mean power over its base columns, and a column of a level above the
  coarse one the mean of the two under it, each already the loudest channel's (so where the loudest channel changes
  inside such a column it reads up to 3 dB brighter than the loudest channel's mean over its stretch). A high sample rate transforms fewer columns at
  a time, so a decode holds about 40 MB of spectra at any rate (192 kHz stereo transformed four seconds at once mapped
  past the 512 MiB a decode may). Server cost, measured 2026-12-14 on a generated 3-hour 48 kHz stereo Opus recording
  (44.5 MB) on one aarch64 core: the coarse build 28.6 s, its process's peak resident memory 108 MB (148 MB after a
  fine tile) under `derive`'s 512 MiB address-space cap, 1,080,000 base columns in ten levels, levels 7 to 9 kept
  (1.42 MB of cells; `derive`'s answer 1.9 MB of JSON, the viewer's kept Arrow 1.42 MB, its plan 2 KB, the 6 coarse
  tiles 1.42 MB in all); a finer tile 0.14 s at the base level, doubling with each level up, 6.9 s at level 6 (44
  minutes of sound decoded), 393 KB. Taken again 2026-12-20 on the same host (a 50.5 MB Opus at 32 kb/s, each build
  in a process capped as a decode's, under a one-minute load of 3): the coarse build 32.0 s at 113 MB peak, `derive`'s
  answer 1.89 MB, the kept Arrow 1.42 MB, the plan 2 KB, the 6 coarse tiles 1.42 MB; a base tile 0.14 s, a level-6 tile
  7.5 s, each 524 KB of JSON (393 KB of cells). That is the price of keeping 1.4 MB rather than 6.3 MB (a 65,536-column coarse
  level: 5 to 11 minutes of sound kept 6 to 11 MB, the answer budget's 192 MiB filled by twenty recordings): a zoom in
  from the whole of three hours waits up to 7 s for level 6, with the coarse level drawn stretched meanwhile.
- **Decode slots**: opening a recording asks `derive` for its waveform and its spectrogram's coarse build, two decodes
  of the whole recording (29 s each for three hours), each in one of `derive`'s two slots (`DERIVE_DECODES`); the strip
  asks for the spectrogram's plan only while its lane is shown, so hiding it (the lane's menu, kept per person) costs
  no decode. Fine tiles are read one at a time, after the kept coarse levels (no decode) and the level drawn, so one
  person zooming never holds both slots.
- **Client**: an LRU of `r8unorm` tile textures (64 tiles are 25 MB; a slot is 393 KB of GPU memory whether the
  tile fills it or not, so the lane costs 25 MB of the device while shown and none hidden), drawn in one draw in time
  units; at most four tiles are uploaded a frame, the next frame taking the rest. Three uniforms: the lane's place on
  the view (written when the view moves), the tiles drawn from with the bands and tile width (written when the tiles
  held change), and the look; a frame that names the same spectrogram with no tile arrived since does none of it.
  The fragment shader maps the byte through a colour-map texture (a row of 256 texels a map) with floor, ceiling and
  row in the look's uniform, so a change of contrast or colour map writes that uniform's 16 bytes and no tile. The
  byte is filtered before the colour map only along time within a tile's own level, across a tile's edge into the
  next tile of its level where that is held; across levels it switches, it does not blend (filter after mapping, §3).
  A read a busy service refused (a 503, a 429, a lost connection) is read again after 5 s, doubling to a minute; a
  refusal by name (a 404, a 422, `derive`'s 502) is not. The lane names its pitch scale (0 Hz, 1 kHz and 4 kHz where
  they fit, its top) and reads the time, pitch and level under the pointer from the cells held.
- **Optional later row**: for a window under about 60 s, fetch int16 PCM (960 KB for 30 s) and compute the STFT in a
  compute shader, so window length and hop can be changed live. A worker doing the same on the CPU (about 7,500 FFTs of
  1,024) is an estimated 100 ms and may be enough; decide after the tiles are in use.

### 5.3 One timeline renderer for audio and video

`TimeStrip.svelte` is already shared by both. Its drawing becomes a `Surface` with a one-dimensional view.

**Time: exact integers in each media's own timescale, plus a frame or sample number.** There is no single tick for
every item. One fixed tick cannot be exact for all media: at 1/48,000 s a 30000/1001 frame is 1,601.6 ticks and a
44.1 kHz sample is 1.088 ticks, so times stored in it would still need a tolerance. Rerun keeps each video's times as
integers in that track's timescale, and so does this design:

- An item has one **time base**: `timescale` (integer units a second); a video's frames are read on mediabunny's
  timeline, the edit list applied (§4.1).
  - *Audio item*: the timescale is the stream's sample rate (from the peaks answer). A time is a **sample number**.
  - *Video item*: the timescale is the video track's own (from the sample table, R11). A time is `pts[n]`, and the
    frame is its **frame number** `n`. The film's waveform lane converts from its own sample rate in the shader,
    after the integer subtraction.
  - *Video item with no sample table* (before R11, or a codec the paused path cannot decode): the frame number at the
    frame rate the item's dataset declares (`docs/PUBLISHED-LABELS.md` § Time), the label's own unit. R11 adds each
    frame's `pts[n]`.
- On the GPU a time is a 64-bit integer as two `u32` words. The view is an origin in the same integers and a float
  "units per pixel"; the shader subtracts the origin with borrow and converts only the difference to float. At
  90,000 units a second a single `u32` would end at 13 hours, and at a microsecond timescale at 71 minutes; two words
  have no such limit, and an `int64` Arrow column is already this layout.
- **On the label format.** Regions and keyframes are stored as whole units of their media's time base: samples of a
  recording, frames of a film (`time_start`, `time_end`, `time_base_num`, `time_base_den`; label format 2,
  `docs/PUBLISHED-LABELS.md` § Time). The canvas holds and saves those integers as read, so an edge dragged at deep
  zoom is saved to its sample and a keyframe to its frame. Seconds remain only where the media element and the strip
  speak them: the element's clock read into the unit it falls in, and a unit drawn at its start.

**Lanes** (speakers, segments, regions, a track's presence) are quads with (start, end, lane, row); edges, the
selected outline and the hollow "unlabelled" style are flags in the fragment shader. Keyframes are diamonds, ticks
are ticks. Colours and selection come from the same row style table as the picture's shapes, so selecting a region
highlights it in both places with one write.

**Zoomed out, spans fall under a few pixels.** Over 3 hours a lane of thousands of segments is narrower than the
screen has columns. A lane of regions is spans, not events, so the rule is the one Rerun's state timeline uses, not
its density graph:

- *Spans under 4 px merge.* A run of two or more neighbouring spans that are each narrower than 4 CSS pixels on
  screen is drawn as one block labelled with its count ("12 regions"; the bare number, "12" or "1.2k", on a block
  narrower than 72 pixels, and none where even that does not fit). The block is a hit target: a click zooms to it,
  the block in the middle of the view; where that changes nothing (spans of no length at one moment, which no zoom
  parts) the press takes the span nearest the pointer. An annotator keeps something to click and open, where a
  density band would be only a picture.
- *A lone short span keeps a minimum size*: it is never drawn narrower than 1.5 CSS pixels (widened about its
  centre), so one short region between long ones is still seen and still picked.
- How it is drawn: spans of 4 px or more come from the static instances; narrower ones collapse in the vertex shader,
  and the blocks and lone short spans come from a small second buffer. That buffer is rebuilt on the CPU **when the
  view changes**, by one walk over the spans in view (found by binary search), and uploaded once then, never per
  frame. A still view under a moving playhead does no CPU work and uploads nothing. Of the static instances a frame
  draws only the stretches its view can show (two binary searches a row, `strip.ts` `rangesIn`), so the GPU's
  vertex work follows the view and not the lane's length.
- *Point marks use a density strip.* Keyframe diamonds on a long track are marks, not spans. Past **10,000 marks in
  view on one lane** the lane draws a count per pixel column instead, computed by two binary searches a column and
  uploaded as one row of a small texture on a view change. The 10,000 is Rerun's per-row cap, which its source
  calls arbitrary; what Rerun measured is 1.5 ms to build the graph for 100,000 sorted events on a Ryzen 9 7950X,
  with a stated wish to stay near 1 ms. The number is usable here; it is not a measured budget.
- *Gaps are not collapsed.* Rerun shrinks empty stretches of its timeline. Media time is continuous, and a collapsed
  axis under a waveform would misstate duration.

**The playhead** is a uniform. While playing, the strip writes one uniform a frame from the element's time (split on
the CPU into integer units and a fraction); when paused it is `pts[n]` or the sample number, exactly. Today the strip
rebuilds 2,370–3,247 rectangles a frame.

**The view** is the reader's. The wheel over the strip moves the strip alone: turned down or sideways it scrolls the view
in time, and with Ctrl or Cmd it zooms about the pointer. Where a video's lanes do not all fit the time line's share of
the canvas, the wheel turned down over them scrolls them, and time with Shift. While playing, the view follows the
playhead until the reader takes it elsewhere, and then stays there until the playhead comes into it, is put somewhere or
is played again. Paused, it moves only where a jump, a step or an opening puts the playhead outside it, just far enough
to show it, at the same zoom.

The waveform and the spectrogram are lanes of this surface and share its one view (a separate waveform zoom, as
Rerun has, would break editing a region against the waveform). The ruler's numbers stay DOM. Audio mounts the strip
with a tall waveform and a spectrogram lane; video mounts it with a short waveform and track lanes. Hit testing
stays `strip.ts`'s pure functions.

## 6. Measurement first

Nothing below is believable until the readout can show it. Row 1 does this on pixi, before any renderer work.

### 6.1 Fix the readout

The readout of issue #51 (WB-132) is live, and an independent review of it (the issue's last comment) found that
its numbers cannot be compared across canvases. R1 fixes each flaw the review names:

| Flaw in today's readout | Fix (item below) |
|---|---|
| The pixi "render" figure runs from prerender to the delivery of a callback and includes mask uploads; it is an upper bound, not pixi's render time | 1: `postrender − prerender` apart, uploads apart |
| The time strip's rectangle layout runs before its meter starts, so its prepare leaves that work out | 1: the layout is inside `prepare` |
| The labeling canvas's pan-time mask pass (`syncMasks`) belongs to no frame | 1: inside `prepare` of the frame it causes |
| Frame time cannot tell anything apart below about 5 ms (the `onSubmittedWorkDone` floor), and that wait is shown as "render" | 1: `done` is its own phase, named a latency bound |
| "Over 16.7 ms" counts main-thread stalls, not missed refreshes | 3 and 5: stalls attributed; refresh intervals from a headed run |
| GPU time covers render passes only, not queue uploads or pipeline compiles | 1: uploads counted in ms, calls and bytes |
| Editing and opening were never measured as such | 2: spans |
| `docs/PERFORMANCE.md` says a headless run uses a software adapter (the readings were headless on hardware), and claims a 100 µs rounding the recorded values do not show | 7 |

1. **Every frame is timed in the same phases, by one wrapper** (`frame.ts`), so canvases are like for like by
   construction:
   - `wait`: from the request (a pointer event, a video frame, a data arrival) to the frame callback;
   - `prepare`: CPU work on columns and layout, with the time strip's layout and the mask pass inside it;
   - `upload`: every `writeBuffer`, `writeTexture` and `copyExternalImageToTexture`, as **milliseconds, calls and
     bytes**;
   - `encode`: pass encoding up to `submit`;
   - `gpu`: timestamp queries, where offered;
   - `done`: submit to `onSubmittedWorkDone`, labelled as a latency bound and never called "render".
   On pixi, until it is gone: `postrender − prerender` is its synchronous render, and the upload hook is timed apart.
2. **Open and edit are spans, not frames.** `performance.mark`/`measure` at: task opened, table bytes arrived, columns
   read, first frame submitted, fills ready, masks ready, settled. An edit is pointer-up to frame submitted. User
   Timing marks also appear in a DevTools trace, which is how the 430 ms gets attributed.
3. **Main-thread stalls are attributed**: a `PerformanceObserver` for `long-animation-frame` records the scripts behind
   each frame over 16.7 ms, so the 18–28 ms frames during playback stop being a guess.
4. **Async work is listed**: image decodes, triangulation, tile fetches, each with a count and a duration.
5. **A headed run** reports frame-to-frame intervals from `requestAnimationFrame`, so "missed a refresh" is told
   apart from "a stall".
6. **The gesture scripts go into git** (they are in the session scratchpad today, `gpu-readings/js/`) with a
   `make perf-readings` target that writes the JSON per commit. A recorded reading, not a CI gate: it is hardware.
7. `docs/PERFORMANCE.md` is corrected (headless can be a hardware adapter; the 100 µs rounding claim).

Two tests Rerun has and this design lacked:

8. **A WGSL validation test over every shader.** Each shader is its own `.wgsl` file beside its renderer (imported as
   text, so the test can list them); a browser test creates every pipeline's final module, as TypeGPU resolves it, with
   `device.createShaderModule` and asserts `getCompilationInfo()` holds no error and no warning. It runs on the
   suite's software adapter, which uses the browser's real WGSL compiler. No shader in this document has been
   compiled; from R2 on, none can land uncompiled. This is not a test that reads source text: it compiles it.
9. **A deterministic-coverage switch.** One flag in the view globals turns every analytic coverage into `step(0.5)`
   (Rerun's deterministic mode), set by the screenshot tests and by an agent's screenshot (§7.2), so a pixel test
   does not depend on an adapter's rounding of a feathered edge. Feathering itself is tested separately, with a
   tolerance.

### 6.2 Budgets

**Accepted by the owner (2026-12-04).** Reference: the owner's machine (NVIDIA GB10), Chromium, 1600×1000, device pixel
ratio 1, plus one integrated-GPU laptop the owner names. "CPU" is `prepare + upload + encode`. Today's column is from the
readings or the code. The last column names the row that must meet the line.

| Case | Today | Budget | Row |
|---|---|---|---|
| **Open 5,000 shapes + 748 masks** (after the table's bytes arrive) | 568 ms p95, 9 frames | first frame with the picture and every outline ≤ 50 ms; fills ≤ 80 ms; every mask ≤ 150 ms; no main-thread task over 25 ms; ≤ 6 uploads for shapes, ≤ 2 for masks | R5, R6 |
| Open 500 shapes | 107 ms | ≤ 30 ms | R5 |
| **One edit at 5,000 shapes** (pointer-up to submitted) | unmeasured; full rebuild | CPU ≤ 2 ms p99; ≤ 4 KB uploaded | R5 |
| A drag, per pointer move | unmeasured | CPU ≤ 1 ms p99; ≤ 2 KB | R7 |
| Draw a new shape at 5,000 + 748 masks | unmeasured; re-uploads 748 masks | CPU ≤ 2 ms; 0 mask uploads | R3, R5 |
| **Pan and zoom, 5,000 shapes** | prepare 0.1 ms, GPU 0.13 ms | CPU ≤ 0.5 ms p99; GPU ≤ 1 ms p99; 0 buffer uploads | R5 |
| Pan and zoom, 100,000 boxes | none | CPU ≤ 0.5 ms; GPU ≤ 3 ms p99 | R5 |
| Accept or reject 10,000 proposals | none | ≤ 4 ms to submitted; ≤ 80 KB | R12, not chosen |
| Confidence threshold slider, 100,000 proposals | none | 0 buffer uploads; CPU ≤ 0.5 ms a frame | R12, not chosen |
| Open 100,000 box proposals | none | first frame ≤ 100 ms | R12, not chosen |
| **Video 1080p, 20 tracks, 60 s, playing** | frame p99 18.3 ms, mostly waiting | CPU ≤ 1 ms p99 per presented frame; one texture copy per presented frame until #72, 0 after it; no long-animation-frame attributed to app script; dropped frames ≤ 0.5 % (`getVideoPlaybackQuality`) | R4, R10 |
| Frame step while paused | approximate | the exact frame; ≤ 50 ms p95 inside the ring, ≤ 250 ms p95 cold; one texture copy per decoded frame, none per redraw | R11 |
| **3-hour audio, scroll and zoom** | 2,370–3,247 rects rebuilt a frame | CPU ≤ 0.5 ms p99; GPU ≤ 1 ms; 0 uploads a frame in steady state | R9 |
| 3-hour audio, open | unmeasured | waveform ≤ 100 ms after bytes; ≤ 3 MB of waveform texture; spectrogram cache ≤ 64 MB | R9, R13 |

The pan and zoom budget is not better than today; pixi already meets it. The budgets that change are open, edit, scale
and the per-frame work of video and audio. Two numbers the paused video path introduces are not budgets yet: the
ring's 256 MiB and the decode queue's bound of 4 (§4.2) are this design's starting values, and R11 measures and sets
them.

## 7. Agent-first

**Neither part of this section is chosen** (owner, 2026-12-04): §7.1 is R12 and §7.2 is R15. Both are kept as the
record of a design. What the chosen rows keep of it is small and stated in R5: the style table's proposal flag, and 100,000
boxes drawn within the GPU budget (the confidence byte is not written as built, #85).

### 7.1 Load

Design target: **10,000 proposals on an item comfortably, 100,000 as the ceiling that is tested**.

- **Memory at 100,000**: boxes 3.2 MB + 0.8 MB of style. As polygons of 25 vertices: 40 MB of points, 30 MB of
  indices, about half a second of triangulation, which would want a worker (§2.4), outlines first.
- **Confidence is a shader input**: colour by confidence through a palette texture, and a threshold as a uniform
  (§2.4). Dragging the threshold redraws with no upload.
- **Proposals look different**: a thinner, lighter outline (a flag, §2.4), accepted solid,
  rejected dimmed or hidden. Colour by model
  (`source` code → palette) for comparing two models' answers.
- **Bulk verdicts are column operations**: "accept everything above 0.9" walks the confidence array, sets status
  codes in a typed overlay, writes the style table, and records **one undo entry holding a bitset**. No per-row
  objects.
- **Selection at scale**: box and lasso selection through the index (a region query, then exact tests).
- **Arrival**: proposals streaming from a model append to the delta batch; nothing is rebuilt.
- **Review loop**: "next least sure" is an argsort of the confidence array, and the camera move is an animated
  uniform.
- **Density**: sub-pixel shapes fade; a density layer for the zoomed-out view is a later idea, not a row.
- **Outside the canvas, and blocking the same goal**: the sidebar's per-row projection (`controller.rows`) and its
  lists must virtualise over typed columns.

### 7.2 The canvas's control surface for agents

Rerun ships agents as users of its viewer through one control API, and two properties of it are worth copying exactly
(viewer study §1.5; data study §4, `re_viewer_control_tools/src/operation.rs:7-88`):

- **Answers are bounded on purpose** and say what they left out ("the response reports how many entities were left
  out"). An agent cannot read 100,000 rows in one answer and should not be handed them.
- **Every operation declares its effect**: `ReadOnly` and `NonDestructive` run without asking the person; everything
  else asks first. Non-destructive means undoable, which in Rerun holds because the layout is an undoable log.

Its agents read state, move the time cursor, read and set the selection, take screenshots, highlight a rectangle and
set the layout; they do not read values through the viewer, and they are told to read the schema before naming a
column. The same shape for the canvas, as one typed object the controller owns (`CanvasControl`), each operation a
record of name, description, parameter schema (valibot, as the app's doors use) and effect, with `listOperations` and
`describeOperation` so the surface describes itself:

| Operation | Effect | Answer, and its bound |
|---|---|---|
| `getState` | ReadOnly | item id, media kind and size, view (centre, zoom), time cursor, tool, colour mode, threshold, counts by shape kind, status and source; never rows |
| `getSchema` | ReadOnly | the label columns and their types, the classes, the status and source codes |
| `listShapes(filter, order, limit, after)` | ReadOnly | at most 200 rows a call, chosen columns only (never `mask` bytes or `polygon` beyond its vertex count unless asked for one row), with `omitted: n` and a cursor |
| `getShape(id)` | ReadOnly | one row in full; a polygon cut at 2,000 vertices with the count |
| `getSelection` | ReadOnly | at most 200 ids and the total |
| `hitTest(x, y)` or `(rect)` | ReadOnly | at most 50 ids, nearest first, and the total (the index of §2.7) |
| `screenshot(region?, maxEdge ≤ 1568)` | ReadOnly | one PNG of the canvas, drawn with the deterministic switch (§6.1) into an offscreen target; the person's view does not move |
| `setView` / `flyTo(id or rect)` | NonDestructive | the new view |
| `setTimeCursor(frame or sample number)` | NonDestructive | the frame landed on (exact for a file with a sample table, §4.3) |
| `select(ids)` / `highlightRect(rect, seconds)` | NonDestructive | the count selected |
| `setDisplay(colourMode, threshold, hidden layers)` | NonDestructive | the display state |
| `propose(shapes)` | NonDestructive | ids issued; at most 1,000 shapes a call. They arrive as `prediction` rows from the agent's own `model:<name>` source in the unsaved state, one undo entry |
| `setStatus(ids or filter, status)` / `setLabel` | NonDestructive | rows changed; one undo entry holding a bitset |
| `undo` / `redo` | NonDestructive | what was undone |
| `save`, `submit`, `skip`, `deleteShapes` of saved rows, `acceptAll` past a count the project sets | **Destructive** | asks the person first; the answer says whether they agreed |

What "non-destructive" rests on here is the same thing as in Rerun: the canvas's unsaved state is an undo log
(`_pushUndo`), so anything that only changes that state can be undone by the person in one step. The moment a change
leaves the tab (a save, a submit) it is another person's or the lakehouse's to see, and it asks.

Rules of the surface:

- It is **served outside the paint path**: read operations answer from the columns and the index with no frame;
  writes go through the controller's existing seams (the read-only gate, the claim, `issued` ids for a model's rows),
  so an agent can do nothing the person's own UI could not. `getState` is synchronous; an operation that changes what
  is drawn resolves after the frame that shows it.
- **Zero trust**: the surface is an in-page object. An agent reaches it only through the app, as the signed-in person
  and under their roles; it holds no credential of its own to the canvas, and the surface makes no network call. How
  an agent is connected to it (the assist panel, an MCP bridge) is a separate decision, **not designed here**.
- An unknown column or id is refused by name, never guessed at (`getSchema` first), and a write that would break a
  reference (a link to a shape not present) is rejected whole.
- Every call is recorded with its operation, effect and counts in the canvas's activity, so a person can see what an
  agent did to their item.

From the data study's claim-log section, what bears on the canvas and is already how this design reads the table: one
row per labelled thing (never a list of boxes in one row, which would be replaced whole and lose per-box provenance),
and proposals, a person's labels and a review pass kept apart by `source` and merged at read, which is what the
colour-by-model and compare modes draw. Its larger lessons (an order assigned by the store, tombstones in their own
column, undo as a compensating row for shared state, a published snapshot as a table version) are about the
annotator's store and publish, **outside this document**.

## 8. Migration

Each step leaves the app working and shippable. Sizes are new or rewritten lines excluding tests; add about 30 % for
tests. For calibration, the three existing TypeGPU renderers are 2,250 lines for points, rectangles and a graph.

| Step | What replaces what | Size | Risk |
|---|---|---|---|
| M0 | The readout: phases, uploads, open and edit spans, stall attribution, scripts in git; a pixi baseline and one trace | ~700 | Low |
| M1 | `gpu/core`: one device, surfaces, loss and restore. The atlas, graph and time strip move onto it | ~1,100 (with the shader validation test and the deterministic switch) | Medium: three working canvases change their bring-up; device lifetime changes |
| M2 | `labels/columns`, `style`, `index`: the Arrow reads, codes and flatbush picking, **still drawing with pixi**. Fixes the per-insert mask release | ~750 | Low to medium: a pure data refactor under existing tests |
| M3 | The image stage, `media/image/picture.ts` (the size check, mipmaps by `generateMipmaps`, adjustments in its shader, the layer contract; a `<video>` frame copied into its texture until #72). pixi keeps drawing annotations on a transparent canvas stacked above, following the same view | ~1,000 | Medium: two canvases must draw in the same frame |
| M4 | `draw/quads`, `strokes`, `fills` and `labels/scene`: the annotation layer leaves pixi | ~1,900 (about 450 of it WGSL) | **High**: the stroke join cut has no precedent (§2.4) and may fall back to opaque outlines; visual parity with a canvas people use daily |
| M5 | `draw/masks`: the atlas, worker decode | ~500 | Medium |
| M6 | `draw/draft`: tools and editors off `Graphics` (16 files touched) | ~400 new, ~400 changed | Low to medium: many small edits |
| M7 | **pixi removed**: `media/image/pixi.ts` and with it the `pixi.js/unsafe-eval` import, the dependency, `perf.ts`'s pixi paths, the labels' canvas (`image-stage-labels`), CLAUDE.md's rule, `docs/PERFORMANCE.md` | about −5,000, +150 | Low once M3–M6 are in |
| M8 | The timeline renderer on integer time, the waveform texture with its anchored ladder, binary peaks, merged blocks and the density strip | ~1,300 + ~100 Python | Medium: the ladder shader and the 64-bit subtraction are uncompiled |
| M9 | Tracks on the GPU | ~350 | Low |
| M10 | WebCodecs exact frames: the sample table, feeding, the texture ring, the sound's clock (path A′, ADR 0045) | ~1,400 | **High**: codecs, a new dependency, two decoders agreeing on a frame, an unverified look-ahead, a decoder that closes itself, edit lists |
| M11 | Spectrogram tiles | ~500 Python + ~500 | Medium: server cost unmeasured |
| M12, not chosen | Agent-first review: threshold, bulk verdicts, typed overlays, virtualised lists, dashes if they hold | ~1,000 | Medium: reaches into the controller |
| M13, not chosen | Masks as an RLE column | ~400 across Python and TS | Medium: changes the published schema |
| M14, not chosen | The canvas's control surface for agents (§7.2) | ~700 | Medium: every write must go through the controller's existing gates |

**To replace pixi (M0–M7): about 6,400 lines. The twelve chosen rows (M0–M11): about 10,600.** With the three steps
not chosen it would be about 12,700.

The CSP itself does not change in M7: it never allowed `unsafe-eval`. What is dropped is the shim that let pixi run
under it, and an 88 MB dependency.

*As built (#69).* The labels' canvas is gone: the pointer is taken by a plain element over the stage
(`image-stage-pointer`), and the stage's layers draw in its one pass. A device that fails to start is the host's one
refused state, said on the stage as the device's own failure beside a Try again (`ImageStage.svelte`; a browser with no WebGPU is still told it is required), where pixi's own init had said "No available
renderer" with no way back. The annotation layer is `frontend/packages/image/src/labels/AnnotationLayer.ts`. The built index's
policy is byte-identical before and after.

What pixi gave, and what replaces it:

| From pixi | Replacement |
|---|---|
| MSAA (`antialias: true`) | analytic coverage in quads and strokes; 4x MSAA is one field if ever needed (§2.10) |
| `ColorMatrixFilter` | the image shader's `adjust` (§3), with no extra pass |
| Device-loss restore (not verified that pixi 8 has one on WebGPU) | the host's restore from CPU-side columns (§2.3) |
| Texture garbage collection | explicit budgets: atlas pages, tile LRUs, one picture |
| `Graphics` paths and their triangulation | `Draft`, the three renderers, earcut as a direct dependency (ISC; pixi brought it) |
| Resolution and resize handling | `surface.ts` |
| Batching by texture | one atlas, one draw |
| A maintained library's bug fixes | none: the renderer is the app's own to keep |

TypeGPU risk: pinned exactly, patched, pre-1.0. Contained by §2.1 (one module), and an upgrade is its own row, never
part of a feature row.

## 9. The four facts

- **GitOps**: nothing here is live-only. Shaders, palettes, budgets and the reading scripts are files in git; no
  shader, font or library is fetched at run time; the new viewer doors are code the chart already deploys.
- **Cloud native**: the derived data the canvas needs (finer peaks, spectrogram tiles) is built by the viewer, a
  declarative workload, under its existing build slots and byte budget. Nothing is bundled.
- **Lance-idiomatic**: the browser never reads Lance. Every byte it draws comes through the servers' existing seam
  (`connect_source`, the annotator's doors, the viewer's doors and signed media links), which stay the only readers
  of a table. Labels stay Arrow columns from the door to the GPU (offsets and values, no per-row objects); peaks
  become an Arrow column of bytes. No Lance behaviour is assumed here, and no row changes what is written to a table.
- **Zero trust**: no credential reaches the browser. The page holds the person's own token and short-lived signed
  links, never a store key; the paused path's demuxer makes its Range requests through those same same-origin links
  and takes a fresh one when one expires, each request re-checked by the viewer. The CSP stays as it is (no
  `unsafe-eval`, no `wasm-unsafe-eval`; workers only from `'self'`); WebGPU only, with the plain "WebGPU is required"
  state.

## 10. Rows

**Chosen by the owner (2026-12-04): R1 to R11 and R13.** Each has a full issue body in `renderer-rows/R01.md` …
`R11.md`, `R13.md` beside this file; the lists below are the short form. **Not chosen: R12, R14, R15** (kept at the
end as a record of what they would be).

Model: **Fable** for the foundation and for subtle concurrency or shader work; **Opus** for rows that are fully
specified by an earlier row's interfaces. Every row: one reviewed commit, the gates, a deploy and a live read-back, as
the repo's rules say. "Reading" means a JSON from `make perf-readings` on the reference machine (the owner's NVIDIA
GB10, Chromium), attached to the row. Every row works on **today's** label format (§11).

**R1. Every canvas is timed in the same phases, and open and edit are measured** (M0). Fable.
Depends on: nothing.
- [ ] The readout shows wait, prepare, upload (ms, calls, bytes), encode, GPU and done for every canvas, from one
      wrapper.
- [ ] The readout's known flaws (the review of issue #51, §6.1) are each fixed: the time strip's layout is inside
      its frame's prepare; the labeling canvas's pan-time mask pass belongs to a frame; pixi's synchronous render is
      reported as `postrender − prerender`, apart from waiting and from mask uploads; submit-to-done is labelled a
      latency bound, never "render"; "over 16.7 ms" is reported as a main-thread stall, and a missed refresh is told
      apart from it in a headed run; uploads are counted, since GPU time covers render passes only.
- [ ] "Copy readings" carries an open span (table arrived → settled, with its marks) and an edit span.
- [ ] Frames over 16.7 ms list the scripts behind them (`long-animation-frame`).
- [ ] The gesture scripts are in git and `make perf-readings` writes one JSON per case.
- [ ] A baseline reading on pixi is attached for: open 500 and 5,000; one drag-end edit; one new shape at 5,000 + 748
      masks; video with 20 tracks; and one DevTools trace of the 5,000-shape open that names where the time goes.
- [ ] `docs/PERFORMANCE.md` is corrected (a headless run can be on a hardware adapter; the 100 µs rounding claim).

**R2. One GPU device for the app, and every hand-written canvas is a surface on it** (M1). Fable.
Depends on: R1.
- [ ] The atlas, the graph and the time strip draw on one device; opening and closing panels 50 times creates one.
- [ ] `typegpu` is imported only under `frontend/packages/gpu/src/core` (an oxlint import rule).
- [ ] A forced device loss (`device.destroy()` in a test hook) restores all three canvases with no reload.
- [ ] Every shader is a `.wgsl` file, and a browser test compiles each pipeline's final module and fails on any
      compilation error or warning (§6.1). It stays in the suite for every later row.
- [ ] The view globals carry the deterministic-coverage flag, and the screenshot tests set it.
- [ ] Their readings are within 10 % of R1's.

**R3. The label table is read as columns, and picking asks an index** (M2). Opus.
Depends on: R1.
- [ ] No per-row or per-vertex Arrow `get` remains in the canvas engine's load path; open's "columns read" mark at
      5,000 shapes is ≤ 5 ms.
- [ ] The string columns are interned to integer codes once per load, in the browser. The annotator's wire table is
      unchanged.
- [ ] 1,000 picks at 5,000 rows take ≤ 2 ms in the browser; Alt+click cycling, the lasso and hover behave as before
      (the existing e2e).
- [ ] A pick takes a 5-pixel tolerance: a click 4 CSS pixels off a polyline, a keypoint or a 3-pixel box selects it,
      and a shape containing the cursor still wins over a near miss (a test of each).
- [ ] Drawing a new shape on the 748-mask item uploads 0 masks (reading).

**R4. The still picture is drawn by the workbench's own renderer** (M3, #65). Fable.
Depends on: R2. Rewritten 2026-12-06 to the owner's decisions of that day: the still picture only, tiles deferred,
mipmaps by TypeGPU's `generateMipmaps`, saturation by Rec.709; the playing video moved to #72 (path A′, 2026-12-07),
and until then its `<video>` frame is copied into this stage's texture.
- [x] First, before the renderer: `importExternalTexture` and `copyExternalImageToTexture`, each on a `<video>` and on
      a `VideoFrame`, run on headless Chromium 154 with the owner's GPU (NVIDIA GB10) and on the suite's software
      adapter (SwiftShader): all eight calls succeed, the copy into `rgba8unorm`, `rgba8unorm-srgb` and
      `bgra8unorm-srgb` alike (measured 2026-12-07).
- [ ] The size check runs before any texture is made: a picture within the limit is one texture; one wider than the
      device limit is drawn smaller; one past the 1 GiB bound is drawn smaller; in both the stage shows both sizes.
      None ends in a GPU validation error (`canvas.spec.ts`, one test of the three cases).
- [ ] A still is mipmapped: a zoomed-out page shows no shimmer on pan, and shrinking averages light: a 1-pixel black
      and white checker drawn at half size, at 0.3 at a sub-pixel pan, and at 0.3 turned a quarter (the filter chosen
      from both screen directions), reads as grey 188/255, not 128 (`canvas.spec.ts`, one test of the three).
- [ ] A picture magnified 8× draws sharp pixels, and at 800 % a click on the centre of drawn pixel (i, j) places a
      point inside [i, i+1) × [j, j+1) (`canvas.spec.ts`).
- [ ] A page turned away from while its picture is decoded or uploaded never takes the stage (`player.spec.ts`).
- [ ] Brightness and contrast are today's formulas, saturation Rec.709's, all three within 2/255 of the CPU's; one
      slider step is one uniform write and the picture's one pass (`canvas.spec.ts`).
- [ ] The layer contract is written in the stage's module (§3), and today's pixi labels attach through it.
- [ ] A playing video's frame is drawn by the stage, not by a pixi sprite, and the labels' layer drawn after the
      picture shows above it (`temporal.spec.ts`, on a playing test film).
- [ ] A forced device loss restores the picture with no reload (`webgpu.spec.ts`, #63's device-loss test, on a
      paused video's frame).
- [ ] The labels (still pixi) stay in register during pan, zoom and resize: the canvas, temporal and player e2e pass.
- [ ] Deployed and read back live: a page scan and a large picture open in the explorer and in a labeling task, and
      a video still plays.

**R5. Boxes, outlines and fills are drawn from the columns** (M4). Fable.
Depends on: R3, R4. Split in three (owner, 2026-12-06, "Split in three"): #66 boxes and opaque outlines from the
label columns, the style table and the edit batches; #84 fills, translucent outlines with the join cut, and links; #85
hover, selection, compare's second layer and name chips. Each records into the image stage's pass as a layer of its
contract (§3).
- [ ] Open 5,000 + 748 meets the budget for outlines and fills (reading).
- [ ] Pan and zoom at 5,000: 0 buffer uploads; at 100,000 boxes: GPU ≤ 3 ms p99 (reading).
- [ ] A drag-end edit at 5,000 uploads ≤ 4 KB and takes ≤ 2 ms CPU p99; hover and select upload 8 B a row (reading).
- [ ] The join cut's own test (§2.4) passes: a translucent zig-zag at 15°, 45°, 90° and 170°, segments of 0.5, 1 and
      2 stroke widths, and a closed ring show no pixel covered twice and no gap on the centre line, against a CPU
      reference; no shader uses `discard`. Or the row takes the written fallback (opaque outlines) and says so.
- [ ] Joins and caps match reference pictures at zoom 0.2, 1 and 8 (pixel tests, deterministic coverage).
- [ ] Quads are measured both ways (non-instanced `vertex_index / 6` and instanced) at 5,000 and 100,000, the
      faster kept and both numbers written in the row.
- [ ] The base is drawn largest first; an edited row drawn above the base returns to its place after the idle fold
      (a test), and the commit states the accepted jump.
- [ ] A proposal is told from an accepted shape by its stroke weight, with no dashes.
- [ ] Links between shapes draw as strokes with an arrowhead, and follow an endpoint that is dragged.
- [ ] Label chips: one for a group, at most 256, each selecting its row when clicked.
- [ ] Stroke width is in screen pixels (owner, 2026-12-04), and the row's commit says this is a visible change.
- [ ] The canvas e2e (`canvas.spec.ts`) passes with shapes off pixi.

**R6. Masks are one atlas and one draw call** (M5). Opus.
Depends on: R5.
- [ ] 748 masks: ≤ 2 texture uploads, 1 draw call, ≤ 4 MiB of GPU memory, all visible ≤ 150 ms after the table
      (reading).
- [ ] Mask decoding runs off the main thread: no main-thread task over 25 ms at open.
- [ ] An item whose masks exceed the budget releases pages, not single masks, and shows no hole in the view.
- [ ] The mask column is read as it is today (a PNG `data:` string).

**R7. Tools and editors draw through the draft builder** (M6). Opus.
Depends on: R5.
- [ ] No file under `engine/tools`, `engine/editors` or `engine/interaction` imports pixi.
- [ ] A drag uploads ≤ 2 KB per pointer move and takes ≤ 1 ms CPU p99 (reading).
- [ ] Every tool's existing e2e passes unchanged.

**R8. pixi is gone** (M7). Opus.
Depends on: R4, R5, R6, R7.
- [ ] `pixi.js` is in neither `package.json` nor `bun.lock`; `media/image/pixi.ts` is deleted; no source names pixi.
- [ ] The built CSP is byte-identical to before; the console is clean on every canvas.
- [ ] CLAUDE.md's WebGPU rule, `docs/PERFORMANCE.md` and the frontend skill say what the code now is; ADR 0041 lands.
- [ ] The full readings table is attached beside R1's baseline.

**R9. Audio and video share one timeline renderer, and the waveform is a texture** (M8). Fable.
Depends on: R2.
- [ ] While playing, the strip writes one uniform a frame and uploads 0 bytes (reading).
- [ ] A 3-hour recording scrolls and zooms at CPU ≤ 0.5 ms p99 and GPU ≤ 1 ms (reading); edges are stable at the
      deepest zoom (no jitter in a pixel test at t = 2 h 59 min).
- [ ] The waveform does not crawl: at t = 2 h 59 min, the lane drawn at one view and at that view panned by 37
      pixels is the same picture shifted by 37 pixels (a pixel test, deterministic coverage), at three zoom levels.
- [ ] The peaks door answers Arrow IPC bytes, not base64 in JSON, with the sample rate and samples per bucket; its
      channel rule is unchanged, and a test with a sound on one of two channels draws it at full height.
- [ ] Zoom stops where a bucket would be wider than 2 pixels.
- [ ] A lane with 50,000 segments over 3 hours, fully zoomed out, draws merged blocks that each name their count,
      with CPU ≤ 1 ms a view change and 0 uploads while the view is still; a click on a block zooms to it; a single
      20 ms region alone on a lane is still visible and can be picked at that zoom (1.5-pixel minimum).
- [ ] A lane with 20,000 keyframe marks in view draws as density.
- [ ] Times on the strip are integers in the item's time base; regions load from and save to today's float32 seconds
      unchanged (a save of an untouched item changes no stored value).
- [ ] Selecting a region highlights it on the strip and on the picture from one write.
- [ ] `temporal.spec.ts` and `player.spec.ts` pass.

**R10. A track's box is interpolated on the GPU** (M9). Opus.
Depends on: R5, R9.
- [ ] Playback at 20 tracks: 0 buffer uploads a frame, CPU ≤ 1 ms p99 (reading); the same at 1,000 tracks × 100
      keyframes.
- [ ] A unit test shows the instances evaluate to `boxAt` for every rule in `tracks.ts` (hold, outside, tolerance).
- [ ] Keyframes load from and save to today's rows (one row a keyframe, float32 seconds) unchanged.

**R11. A paused video shows the exact frame** (M10). Fable.
Depends on: R4, R9. Owner first: accept mediabunny's MPL-2.0, or name another demuxer.
- [ ] The demuxer runs under the app's CSP with a clean console, and what it reports about edit lists is written
      down (checked before anything else is built).
- [ ] On its four files, at 20 positions each, played at 0.5, 1 and 2×: the frame drawn is the one the clock names
      (§4.3), it stays on pause, one step forward and back gives `n + 1` and `n − 1`, and playing again starts on `n`.
      A file whose clock is off the frames' by more than a quarter frame keeps the element path and says so.
- [ ] Feeding: a test steps 300 frames forward one at a time on H.264 with B-frames, across at least 3 GOP
      boundaries, and counts 0 restarts from a keyframe and 0 `flush()` calls before the last sample; the last
      frame of the file is reached, by the one flush at the end.
- [ ] `decodeQueueSize` never passes 4 during a 10-second scrub (recorded by the test).
- [ ] A decoder closed from outside (a test hook) is rebuilt and the next step still shows the right frame.
- [ ] No `VideoFrame` is alive after its output callback returns (by construction: the ring closes it in a `finally`); the ring holds at most its
      byte budget (256 MiB unless the row's measurement sets another), and 100 steps back inside it decode nothing.
- [ ] A file with out-of-order output (B-frames) and one with a duplicate timestamp both step correctly.
- [ ] A long seek shows no intermediate frame: only a frame within 3 frames of the target, else the stale frame,
      with a spinner after 400 ms.
- [ ] Stepping 100 frames forward and 100 back on an H.264 MP4 and on a VP9 WebM lands on the starting frame; each
      keyframe row's frame number resolves to that frame's `pts[n]`.
- [ ] A playing frame and the same frame paused agree within 2/255 a channel on a clip of colour bars.
- [ ] A step inside the ring is ≤ 50 ms p95; cold ≤ 250 ms p95 (reading), or the measured numbers and why.
- [ ] The demuxer's requests survive the link's expiry: a session longer than 300 s still steps.
- [ ] An unsupported codec (`isConfigSupported` says no) keeps the element path and says so.

**R13. A recording has a spectrogram** (M11). Opus.
Depends on: R9.
- [ ] The viewer answers spectrogram tiles under its build slots and byte budget; the cost of a 3-hour file is
      measured and written down.
- [ ] Scrolling it: 0 uploads a frame in steady state, CPU ≤ 0.5 ms p99, tile cache ≤ 64 MB (reading).
- [ ] Contrast and colour map change with no upload.

### Not chosen

- **R12. Thousands of proposals are reviewed in bulk** (M12): 100,000 proposals opened in ≤ 100 ms, a confidence
  threshold as a uniform, colour by confidence and by model, bulk accept and reject as one undo entry, lists
  virtualised over typed columns, dashed outlines if they pass R5's join test. Not chosen. R5 still draws 100,000
  boxes within its GPU budget; nothing else of §7.1 is built (the style table's confidence byte is not written, #85).
- **R14. A brush mask is run lengths, not a PNG string** (M13). Made: label format 4 (#97, the owner's answer to #83,
  2026-12-08), a string column of COCO's compressed counts with the mask's height and width. R6 decodes them.
- **R15. An agent can read and steer the canvas through declared operations** (M14, §7.2). Not chosen.

Not rows, by intent: a windowed fine-peaks door (wait for R9 in use), a GPU FFT for a zoomed window (wait for
R13), MSDF text, a server tile pyramid for gigapixel images.

Proposed to the owner and not admitted (found by the media study; each is labeling behaviour, not drawing): the
strip snapping regions, keyframes and the playhead to frame boundaries on video; a region move keeping an unsnapped
position beside the snapped one so snapping does not accumulate; "copy to next frame" targeting the next frame's
time rather than `t + 1/fps` (R11 makes the frame times available); and scrub audio, which would be the first use of
an `AudioContext`.

Order: R1 → (R2, R3) → R4 → R5 → (R6, R7) → R8, with R9 startable after R2, R10 after R5 and R9, R11 after R4 and R9,
R13 after R9.

## 11. Decisions

**Decided by the owner (2026-12-04):**

1. Rows R1 to R11 and R13 go ahead. R12, R14 and R15 are not chosen (R14 was made later, label format 4).
2. The budgets of §6.2 are accepted.
3. Stroke width is in screen pixels (a visible change, stated in R5's commit).
4. Chromium first: the rows are built and tested on current Chrome and Edge (ADR 0018). No other browser is checked.

**Decided by the owner (2026-12-06 and 2026-12-07):**

5. Saturation uses Rec.709's weights, not pixi's equal thirds; the sliders are tested against the formula on the CPU,
   not against pixi (§3).
6. A still's mipmaps are made by TypeGPU's `generateMipmaps`, maintained upstream, not by a pass of ours (§3).
7. Tiles are deferred to a row of their own, made when a real picture needs them; a picture past the device's limit is
   drawn smaller and the stage says both sizes (§3).
8. R5 is split in three: #66 (boxes and opaque outlines), #84 (fills, translucent outlines, links) and #85 (hover,
   selection, compare's second layer, chips) (§10).
9. The video is drawn on path A′ (#72, 2026-12-07): mediabunny reads every frame, WebCodecs decodes it, and it is
   copied into the image stage's texture, playing and paused, with a hidden `<audio>` as the sound and the clock.
   mediabunny's MPL-2.0 is accepted. Until #72 the `<video>` element's frame is copied into that texture (§3).

**Open, and no chosen row waits on them** unless it says so:

1. **The label format** (the draft's JSON, the wire table and the published table, `docs/PUBLISHED-LABELS.md`). Of
   the four changes the studies proposed, three are made: integer time (label format 2: a frame or sample number and the
   media's time base on every row, § Time there), the class as a dictionary-encoded name in the wire and published
   tables (label format 3, § Class there; the renderer reads its codes, §2.5), and a mask as its run lengths (label
   format 4, § Masks there). One remains, and every chosen row works without it:

   | Change | Today | What the renderer does meanwhile |
   |---|---|---|
   | A track as one row with keyframe lists | one row a keyframe, sharing `group` | groups and sorts the rows at load, as `tracks.ts` does (§4.4) |

   Each of the three names the format's version (`annotation.format_version` in the two tables' schema metadata,
   `format_version` in the draft; `docs/PUBLISHED-LABELS.md` § The format's version), so any of these changes moves it
   and is told apart from today's format on all three.

   Integer time is each media's own unit, a frame or a sample, with its time base (`int64` units, `int32`
   numerator and denominator, FFmpeg's `AVRational`): a frame number names the frame in every container, and a
   nanosecond duration would need the frame number beside it to do the same.
2. Answered: mediabunny under MPL-2.0 (decision 9 above).
3. The reference laptop for the integrated-GPU readings.
4. Draw order (§2.6): an edited shape is drawn above the others until the next idle fold. R5 builds this and states
   it in its commit unless the owner asks for strict order.

## 12. Not confirmed, and where I looked

- **What the ~430 ms at open is.** No browser trace was taken (not asked, and the machine is shared). My benchmark
  shows the Arrow read is a few ms under JavaScriptCore; the rest is inference. R1 settles it.
- **Any browser number for the new design.** Every figure in §1.3 is bun (JavaScriptCore) on the CPU side only. No
  shader in this document has been compiled or run, the waveform's ladder and the 64-bit time subtraction included.
- **Edit cost today**, and the per-insert mask re-upload: read from code (`controller.svelte.ts:1273-1292`,
  `ArrowDataPlugin.ts` `sync()`), not measured.
- **The call path from `controller.setTimeCursor` to `setTrackDisplay`** on each presented frame: I read
  `setTrackDisplay` and its doc comment, not the controller lines between. The media study read the chain and
  reports two renders a frame, also unmeasured.
- **TypeGPU's `write` cost with the JIT off**: taken from the comment in `gpu/webgpu.ts`, not measured.
- **`importExternalTexture`**: not used (ADR 0045 draws every frame from the ring); whether it is zero-copy was not
  measured.
- **The cost of `copyExternalImageToTexture` per decoded frame**, and whether WebCodecs frames arrive GPU-backed: no
  measurement in Rerun's source and none taken. It is inside the step times #72 records (§4.2).
- **The ring's size** (256 MiB, a third behind the cursor) and the **`decodeQueueSize` bound** (4): this design's
  numbers, not measured and not from any source.
- **How far a decoder must be fed before it emits** on Chromium for the owner's files: Rerun's 16 for H.264 is its
  own workaround for "Safari and Chrome on mac"; §4.2 feeds until the frame is out, so no number is assumed.
- **The two zeros of §4.3.** Chromium's demuxer was not read; its timeline is compared with mediabunny's on the test
  films only, by their earliest buffered moment, and on the owner's films not at all. What mediabunny does with edit
  lists is read in its source and measured on the test films (§4.1); the films' edit lists are written by
  `scripts/test_films.py` into the MP4 boxes, since PyAV's muxer writes only FFmpeg's own.
- **`copyExternalImageToTexture` into `r8unorm`** and **`VERTEX | STORAGE` on one buffer**: from my knowledge of the
  WebGPU specification, not checked against it today.
- **`maxTextureDimension2D`**: read on the adapters (2026-12-10): 16384 on the owner's GB10, 8192 on the e2e suite's
  SwiftShader. The 1 GiB bound for one picture is this design's.
- **What pixi 8.23 does on device loss and its MSAA sample count**: its source was not read for these. With an
  oversize image it raised validation errors and drew nothing (measured on R4, 2026-12-10, §3 Memory).
- **mediabunny** under the CSP, its seek accuracy, and its bundle size: only its npm metadata was read (1.66.5,
  MPL-2.0).
- **Server costs** of spectrogram tiles and windowed peaks: estimated, nothing run.
- **The viewer's peaks**: `_reduce` in `services/derive/src/derive/peaks.py` was read for the channel rule
  (peaks over every channel, the loudest channel's power). That PyAV exposes the stream's sample rate for every
  container the door accepts was not checked.
- **Rerun**: read at `d9d5bd64` by a delegated agent, two source studies and the deeper media study
  (`deep-media-time.md`), with file and line; I did not open the files myself. Still unread: the outline shader
  bodies, the native decoders' internals, and eframe/egui-wgpu (so Rerun's device-loss recovery at that layer is
  unknown). Its Firefox (#11009) and Safari (#12788) video issues were not opened, only the TODO lines that name
  them.
- **The stroke join cut** has no working precedent anywhere I or the studies looked; nothing was prototyped.
- **That a copied `VideoFrame` matches a still's colour**: from my knowledge of the specification, not run (with one
  path for a video, playing and paused frames are the same texture, so the two video paths cannot disagree). R4's
  checker grey is run: 188/255 (`canvas.spec.ts`).
- **The 4-pixel merge on a lane**: Rerun's rule read from its source; its cost in the browser at 50,000 spans is an
  estimate.
- **Real image sizes in the owner's corpus**, real codecs, frame rates and GOP lengths in the owner's films, and
  whether tiling is needed in practice: not looked at.
- **Line counts in §8** are estimates from the size of the existing renderers, not from a prototype.

## 13. The viewer study's 22 points, each answered

| # | Point | Answer |
|---|---|---|
| 1 | The bisector cut is not Rerun's; it needs its own test; zero coverage, not `discard` | **Adopted.** §2.4: stated as this design's own, zero coverage, a named test (angles, short segments, ring), the cut disabled at joints with a short neighbour, and a written fallback to opaque outlines. R5's box. |
| 2 | Dashes have no precedent | **Adopted.** §2.4: dashes are not built; a proposal is marked by stroke weight. |
| 3 | The points memcpy claim is true for positions only | **Adopted.** §1.4 says positions only; the style table is this design's own, not modelled on Rerun's per-frame colour lookup. |
| 4 | The rebuild row: citation off by two lines; Rerun now caches the CPU side | **Adopted.** §1.4 cites `lines.rs:193-194` and names the caching and the "stopgap". |
| 5 | Magnification filters differ; say where `adjust()` sits relative to sRGB decode | **Adopted.** §3: `rgba8unorm-srgb`, filtered and mipped in linear light, re-encoded, `adjust()` on encoded values; the sharp-bilinear filter named as ours. A test in R4. |
| 6 | Device loss: confirmed absent, same gap (eframe/egui-wgpu) | **Adopted.** §1.4 row and §12 say so. |
| 7 | The commit is 0.44.0, not 0.45.0 | **Adopted.** §1.4 names 0.44.0, the newest changelog heading at that commit. |
| 8 | Quads: non-instanced `vertex_index / 6`, or measure both | **Adopted, both halves.** §2.4: non-instanced is the default and the one mechanism; R5 measures the instanced form once and keeps the faster. Measured in R5, not R1: R1 is the pixi baseline and there is no quad code to measure until R5. |
| 9 | Feed ahead (16 samples for H.264) or flush and restart: name which | **Adopted, on the deeper reading of what Rerun feeds.** §4.2: the minimum ahead is unverified until the first output, so the feed continues past it and across GOP boundaries; no `flush()` on a step, one at the end. R11's box counts restarts and flushes. |
| 10 | The decoder can close on its own; integer-µs timestamps; asynchronous output on Firefox | **Adopted.** §4.2: just-in-time configure and rebuild; outputs matched through a map keyed by integer microseconds; frame times kept in the track's own timescale. R11's boxes. |
| 11 | Firefox WebGPU video is broken in Rerun: test first | **Answered by the owner's "Chromium first".** R4's first box ran both calls on both sources on Chromium (the owner's GPU and the software adapter); ADR 0045 then took the copy alone. Firefox and Safari are not tested by these rows. |
| 12 | Bound the cache of live `VideoFrame`s and say what happens at the bound | **Adopted by removing the cache of live frames.** §4.2: each `VideoFrame` is copied into a texture ring and closed in its output callback, so none is held and the browser's limit does not apply. The ring is bounded in bytes. |
| 13 | The 3-frame tolerance beside the 400 ms rule | **Adopted.** §4.2 and #72. The keyframe-only preview while the pointer moves is not built. |
| 14 | A pixel tolerance with nearest-hit snapping | **Adopted.** §2.7: 5 CSS pixels; containing shapes first by area, then near misses by distance. R3's box. |
| 15 | The delta batch changes draw order | **Adopted as an accepted cost, in writing.** §2.6: the base is ordered large-under-small; a dirty row sits above it until the idle fold. Not adopted: a strict order key for the delta, which costs draw calls per dirty row; open with the owner (§11, open item 4). |
| 16 | Fill edges: no Rerun evidence; MSAA is where Rerun's worst workaround lives | **Adopted.** §2.10 says both; R5's pixel tests are the evidence. |
| 17 | One label for a group; labels as hit targets | **Adopted.** §2.4 and §2.7; R5's box. Chips are DOM, so "laid out before picking" is the browser's own event order. |
| 18 | Rerun has an audio view; mono vs per-channel; a zoom floor | **Adopted; the viewer already does it.** §1.4 row and §5.1: peaks over every channel and the loudest channel's RMS, as `peaks.py` computes them today; a zoom floor. Not adopted: a lane per channel (one lane; a later option). |
| 19 | Spectrogram: nothing to check | Noted in §5.2. |
| 20 | A minimum on-screen size and a density fallback | **Adopted in part.** §5.3: 1.5 pixels for a lone short span; spans under 4 px merge into counted blocks (Rerun's state-timeline rule, which suits regions better than a density band); a density strip only for point marks past 10,000 in view. R9's boxes. This is the timeline's only per-view-change CPU work. |
| 21 | A shader validation test and a deterministic-coverage switch | **Adopted.** §6.1 items 8 and 9; R2's boxes, so every later row has them. |
| 22 | Rerun's viewer-control API as an agent surface | **Designed, not chosen.** §7.2 and R15, with the data study's effect classes. |

From the data study (`rerun-study-data.md` §4 and §8): the effect classes, bounded answers, "read the schema first",
whole-write rejection on a broken reference, and one row per labelled thing are in §7.2. Its lessons on layout as
data (a task's screen as a saved blueprint), layers per producer, a store-assigned order, tombstones, compaction
rules and published snapshots concern the annotator's store, the dock and publish. They are **not adopted here
because they are outside a drawing layer's scope**, not because they are wrong; they belong in a study of their own.
