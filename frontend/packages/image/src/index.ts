/** A picture, or a film's frames, with labels drawn over it, for any app that has them: see the package's README. What
 *  draws and changes a shape is `@workbench/image/edit`, which nothing here imports. */
export { default as ImageStage } from './stage/ImageStage.svelte';
export type { ImageStageContext, ImageStageFailure } from './stage/ImageStage.svelte';
export type { ImageView, ViewportBounds } from './stage/ImageView.ts';
export type { FrameSlot, PictureStage } from './stage/picture.ts';
export { STAGE_KEYS } from './stage/stage-keys.ts';
export { default as LabelledImage } from './LabelledImage.svelte';
export {
	ImageLabels,
	type LabelAt,
	type LabelSet,
	type PointedLabel,
} from './image-labels.svelte.ts';
export {
	AnnotationLayer,
	DEFAULT_LAYER_COLOUR,
	type AnnotationStyle,
	type LayerConfig,
	type NameChip,
	type ValueLook,
} from './labels/AnnotationLayer.ts';
export { chipWidth } from './labels/chip-width.ts';
export { DEFAULT_ALPHA } from './labels/default-alpha.ts';
export type { LinkEdge } from './labels/link-path.ts';
export { default as NameChips } from './labels/NameChips.svelte';
export { boxAt, keyframeShown, type Box, type Keyframe, type Track } from './labels/tracks.ts';
