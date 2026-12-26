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
  every `*.pipeline.ts` and every `.wgsl` file there is, found by `import.meta.glob` (`app/src/lib/programs.ts`): one no
  package registered fails it by name.

- **A flat map's parts**: `map-camera`, `map-pointer`, `over-canvas` (what lies over a map, which no name is written
  under), `text/*` (names on the GPU), `categorical` and `theme-colours`, `PointerCard.svelte`, `ZoomControls.svelte`.
- **What a canvas costs**: `perf`, `frame` and `PerfReadout.svelte`, off until the address says
  `perf=1`. The app hands `startPerf` the key it is kept under for the tab, and what it adds to a reading.
- `styles.css`: the look of what lies over a canvas, and the classes these components use.

It needs what `@workbench/atlas` needs (its README). It imports nothing of any app: `frontend/.oxlintrc.json` holds it.

## A canvas as a package

`@workbench/atlas` is the first, `@workbench/graph` the second. The next is made the same way:

- It takes a **source**, an object of functions that take an `AbortSignal`, and a `name` that tells it from every other
  on the page where what they answer is kept in the page's Arrow store. What cannot be asked is not offered. It fetches nothing itself and names no service, no dataset and no store.
- What the reader did is a **state object an app makes**, one a canvas. Nothing is kept in a module but the page's Arrow
  store and the GPU device.
- It says what happened by plain callbacks (`onselection`, `onhover`, `onpress`, `onselect`) in terms of the data's own
  keys. It draws no toolbar.
- The app owns the one copy of what a page may have once: `svelte`, `@ui-kit/core`, `apache-arrow` are **peers**.
- An **example** under `frontend/examples` uses the package alone, over Lance tables its own small server opens
  (`examples/`), and the browser suite runs it (`app/e2e/example.spec.ts`, `graph-example.spec.ts`).
- Its README says, in this order: what it draws, the smallest use, what it needs, the data and its columns, what the
  reader did, the rest.
