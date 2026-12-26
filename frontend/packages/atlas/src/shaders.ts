/** The atlas's shaders, in the page's one registry (`@workbench/gpu/shaders`). */
import { shaderSet } from '@workbench/gpu/shaders';

export const wgsl = shaderSet(
	'atlas',
	import.meta.glob<string>('./*.wgsl', { query: '?raw', import: 'default', eager: true }),
);
