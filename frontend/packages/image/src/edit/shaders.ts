/** The shaders of what a tool draws as it goes, in the page's one registry (`@workbench/gpu/shaders`). */
import { shaderSet } from '@workbench/gpu/shaders';

export const wgsl = shaderSet(
	'image/edit',
	import.meta.glob<string>('./*.wgsl', { query: '?raw', import: 'default', eager: true }),
);
