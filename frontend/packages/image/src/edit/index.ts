/**
 * Drawing a shape over a picture and changing one, for an app that offers it: the tools, the editors of the shape
 * selected, their previews (a layer of the image stage's one pass, over the labels'), and the rows a drawn shape adds to
 * the table. A page that only shows labels imports none of it, and its build carries none.
 *
 * What a shape is called, whether it is kept and how a change is undone are the app's: `InteractionManager` tells it of
 * each shape drawn, changed or selected. `EditableImage` is the parts put together.
 */
export { default as EditableImage } from './EditableImage.svelte';
export { DRAW_KEYS, SELECTED_KEYS } from './edit-keys.ts';
export { leastSide } from './interaction/geometry.ts';
export { InteractionManager } from './interaction/InteractionManager.ts';
export type { CommitShape, GeometryUpdate } from './interaction/types.ts';
export { buildBatchTable } from './store/batch.ts';
export type { EngineContext, Tool } from './types.ts';
