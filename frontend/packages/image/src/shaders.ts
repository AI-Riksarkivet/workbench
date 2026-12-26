/** The picture's and the labels' shaders, in the page's one registry (`@workbench/gpu/shaders`). Those of drawing a shape
 *  are a set of their own (`edit/shaders.ts`), so a page that only shows holds none of them. */
import { shaderSet } from '@workbench/gpu/shaders';

export const wgsl = shaderSet(
	'image',
	import.meta.glob<string>(['./stage/*.wgsl', './labels/*.wgsl'], {
		query: '?raw',
		import: 'default',
		eager: true,
	}),
);
