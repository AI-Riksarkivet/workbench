/** The strip's shaders, in the page's one registry (`@workbench/gpu/shaders`). */
import { shaderSet } from '@workbench/gpu/shaders';

export const wgsl = shaderSet(
	'timeline',
	import.meta.glob<string>('./strip/*.wgsl', { query: '?raw', import: 'default', eager: true }),
);
