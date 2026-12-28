/** A map of points, for any app that has some: see the package's README. */
export {
	default as AtlasMap,
	type AtlasTool,
	type Hovered,
	type MapFacts,
	type MapPoint,
	type Undrawn,
} from './AtlasMap.svelte';
export { default as Gallery } from './Gallery.svelte';
export { default as PointCard } from './PointCard.svelte';
export { default as Statistics } from './Statistics.svelte';
export { ATLAS_KEYS, clearSelection, clearsSelection } from './atlas-keys.ts';
export { AtlasState, type ColorBy } from './atlas-state.svelte.ts';
export { DIM_ALPHA } from './atlas-colors.ts';
export { channelLabel } from './atlas-legend.ts';
export type { Picture, PictureLink } from './atlas-thumb-loader.ts';
export type { ThumbPlacement } from './atlas-thumbs.ts';
export { httpAtlas, type HttpAtlas } from './http-atlas.ts';
export { keyOf, type Identity, type Points } from './points.ts';
export type { PointSource } from './source.ts';
export { spreadHeld } from './statistics.ts';
export type { Bound, Distribution, ReadDistribution } from './statistics.ts';
