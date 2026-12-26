/** This package's own shaders, in the page's one registry (`core/shaders.ts`). */
import { shaderSet } from './core/shaders.ts';

export const wgsl = shaderSet(
	'gpu',
	import.meta.glob<string>('./**/*.wgsl', { query: '?raw', import: 'default', eager: true }),
);

/**
 * The body of a helper every renderer may draw with: how much of a pixel a shape's edge holds (`coverage`), the opacity
 * that makes a part of a pixel as bright as its share of the light (`page-light`), and a time less the view's first,
 * word by word (`time-offset`).
 */
export const sharedWgsl = (name: 'coverage' | 'page-light' | 'time-offset'): string =>
	wgsl(`core/${name}`);
