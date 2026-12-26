/**
 * The app's own shaders and pipelines, beside those of the packages that draw (`@workbench/gpu/shaders`): every `.wgsl`
 * file under `src/lib`, which a pipeline here takes by its path from `src/lib` (`wgsl('graph/graph-clip')`).
 */
import { shaderSet } from '@workbench/gpu/shaders';

export const wgsl = shaderSet(
	'app',
	import.meta.glob<string>('./**/*.wgsl', { query: '?raw', import: 'default', eager: true }),
);
