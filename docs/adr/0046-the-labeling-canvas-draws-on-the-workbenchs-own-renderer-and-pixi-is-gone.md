# 0046. The labeling canvas draws on the workbench's own renderer, and pixi is gone (2026-12-12)

**Status:** accepted; amends 0007. Source: the owner's decision of 2026-12-04 to remove pixi and build the drawing
layer for image, video and audio labeling (`docs/design/renderer.md`), landed by the rows #62 to #69, #71, #84 and #85.

## Context

ADR 0007 made every canvas draw with WebGPU only. The atlas, the graph and the time strip were the app's own TypeGPU
renderers; the labeling canvas drew with pixi 8 at `preference: ['webgpu']`. pixi builds its uniform and shader sync
functions with `new Function`, which the app's content security policy forbids, so the app loaded pixi's
`pixi.js/unsafe-eval` entry to install precompiled ones in their place. pixi also made a device of its own beside the
app's, held a texture per mask, drew strokes in image units, and gave the readout no draw-call count and no GPU time
without wrapping its encoder.

## Decision

- **Every canvas is a surface on the app's one device** (`frontend/packages/gpu/src/core`): the atlas, the graph, the time strip and the
  image stage. The image stage draws the picture and every layer over it in one render pass a frame
  (`#lib/media/image/picture.ts`); the shapes, masks, links, the tools' previews and a video's tracks are its layers,
  built from the label table's Arrow columns (`#lib/gpu/labels`, `#lib/gpu/draw`, `#lib/labels`).
- **The pointer is taken by a plain element over the stage**, not by a canvas.
- **pixi is not a dependency**, and `pixi.js/unsafe-eval` is gone with it. The content security policy is unchanged: it
  never allowed run-time code, and nothing in the app needs it to.
- **A device that cannot be had is the host's one state** (`frontend/packages/gpu/src/core/host.ts`): the image stage says so beside a
  Try again, as the atlas, the graph and the time strip do, and a device that comes sets every waiting canvas up on it.

## Consequences

- The renderer is the app's own to keep: no library's bug fixes arrive for it.
- earcut, which pixi brought, is a direct dependency (polygon fills).
- The readout times the stage's one pass like every other canvas (`frontend/packages/gpu/src/frame.ts`); the stage reports no draw-call
  count.
- The app's built JavaScript went from 4,104,182 to 3,558,729 bytes (1,265,353 to 1,104,990 gzipped), measured on
  `vite build` of the same tree before and after the removal (2026-12-12).
