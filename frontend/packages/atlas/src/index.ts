/** A map of points, for any app that has some: see the package's README. */
export {
	default as AtlasMap,
	type AtlasTool,
	type Hovered,
	type MapFacts,
	type MapPoint,
} from './AtlasMap.svelte';
export { default as PointCard } from './PointCard.svelte';
export { AtlasState } from './atlas-state.svelte.ts';
export { DIM_ALPHA } from './atlas-colors.ts';
export { channelLabel } from './atlas-legend.ts';
export type { ThumbPlacement } from './atlas-thumbs.ts';
export { keyOf, type Identity, type Points } from './points.ts';
export type { PointSource } from './source.ts';
