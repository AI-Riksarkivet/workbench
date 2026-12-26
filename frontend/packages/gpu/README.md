# @workbench/gpu

What every canvas here stands on, and nothing one canvas alone uses.

- **The device and its surfaces**: `host` (one GPU device a page, made again when it is lost), `surface` (a canvas on it:
  its size, its window's pixel ratio, its frames), `buffers`, `pipelines` (each built once a device), `view`.
- **Shaders**: `shaders` declares GPU work with TypeGPU, which is imported in `src/core` alone, and holds the page's one
  registry. A package that draws puts its own files in it and takes a body by its name:

  ```ts
  export const wgsl = shaderSet(
  	'atlas',
  	import.meta.glob('./*.wgsl', { query: '?raw', import: 'default', eager: true }),
  );
  ```

  `wgsl`'s `sharedWgsl` gives the helpers any renderer may draw with. A suite compiles every shader through `test-hooks`, handed
  the pipelines each package lists.

- **A flat map's parts**: `map-camera`, `map-pointer`, `over-canvas` (what lies over a map, which no name is written
  under), `text/*` (names on the GPU), `categorical` and `theme-colours`, `PointerCard.svelte`, `ZoomControls.svelte`.
- **What a canvas costs**: `perf`, `frame` and `PerfReadout.svelte`, off until `startPerf` is told otherwise. What the page
  adds to a reading it hands to `startPerf`.
- `styles.css`: the look of what lies over a canvas, and the classes these components use.

It needs what `@workbench/atlas` needs (its README). It imports nothing of any app: `frontend/.oxlintrc.json` holds it.
