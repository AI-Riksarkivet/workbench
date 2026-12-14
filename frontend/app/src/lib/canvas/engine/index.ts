/**
 * The labeling canvas's engine — public API.
 *
 * Framework-agnostic annotation + rendering engine: the shapes and the tools' previews drawn by the workbench's own
 * renderer (`#lib/gpu`), the Apache Arrow data layer, interaction/tools/editors and geometry. Imports no Svelte and no
 * `$app`; the canvas's Svelte binding (`#lib/canvas`) is its one consumer.
 *
 * The picture under the shapes, its stage and its view (fit, zoom, pan) are the shared image viewer's
 * (`#lib/media/image`); this engine draws over that stage, as layers of its one pass.
 */

// ── Rendering (the shapes' layer + context types) ──
export * from './layer/AnnotationLayer.js';
export * from './types.js';

// ── Interaction layer ──
export * from './interaction/InteractionManager.js';
export * from './interaction/geometry.js';
export * from './interaction/types.js';

// ── Drawing tools ──
export * from './tools/RectTool.js';
export * from './tools/PolygonTool.js';
export * from './tools/LassoTool.js';
export * from './tools/MagneticTool.js';
export * from './tools/corners.js';
export * from './tools/PencilTool.js';
export * from './tools/PointTool.js';
export * from './tools/LineTool.js';
export * from './tools/BrushTool.js';

// ── Shape editors ──
export * from './editors/RectEditor.js';
export * from './editors/PolygonEditor.js';

// ── Framework-agnostic state stores + Arrow batch construction ──
// The local-first overlay of pending edits is the canvas's controller, not a store here.
export * from './store/batch.js';
export * from './store/LayerStore.js';

// The public `Tool` is the tool-id union from ./types; the engine-internal `Tool`
// *interface* in ./interaction/types is imported directly by tool classes, not re-exported.
export type { Tool } from './types.js';
