/**
 * Every program the canvases draw with, and the name of every shader file, for the browser suite's shader test
 * (`@workbench/gpu/test-hooks`). Both are found by the packages' files themselves (the app draws with none of its own), so
 * a package whose shaders nobody put in the registry, or whose pipelines nobody lists, fails the test by name.
 */
import type { Program } from '@workbench/gpu/pipelines';

const found = import.meta.glob<Program<unknown>>('../../../packages/*/src/**/*.pipeline.ts', {
	import: 'program',
	eager: true,
});
/** `@workbench/gpu`'s own are its hooks' to list. */
export const programs: readonly Program<unknown>[] = Object.entries(found)
	.filter(([path]) => !path.includes('/packages/gpu/'))
	.map(([, program]) => program);

/** Each shader file as the registry names it: its package's set and its path in that set's folder. */
export const shaderFiles: readonly string[] = Object.keys(
	import.meta.glob('../../../packages/*/src/**/*.wgsl', { query: '?raw' }),
).map((path) => path.replace(/^.*\/packages\/([^/]+)\/src\//, '$1/').replace(/\.wgsl$/, ''));
