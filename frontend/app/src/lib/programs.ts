/**
 * Every program the canvases draw with, and the name of every shader file, for the browser suite's shader test
 * (`@workbench/gpu/test-hooks`). Both are found by the files themselves, the app's and every package's, so a package
 * whose shaders nobody put in the registry, or whose pipelines nobody lists, fails the test by name.
 */
import type { Program } from '@workbench/gpu/pipelines';

const found = import.meta.glob<Program<unknown>>(
	['./**/*.pipeline.ts', '../../../packages/*/src/**/*.pipeline.ts'],
	{ import: 'program', eager: true },
);
/** `@workbench/gpu`'s own are its hooks' to list. */
export const programs: readonly Program<unknown>[] = Object.entries(found)
	.filter(([path]) => !path.includes('/packages/gpu/'))
	.map(([, program]) => program);

/** Each shader file as the registry names it: its package's set (`app` here) and its path in that set's folder. */
export const shaderFiles: readonly string[] = Object.keys(
	import.meta.glob(['./**/*.wgsl', '../../../packages/*/src/**/*.wgsl'], { query: '?raw' }),
).map((path) =>
	path
		.replace(/^\.\//, 'app/')
		.replace(/^.*\/packages\/([^/]+)\/src\//, '$1/')
		.replace(/\.wgsl$/, ''),
);
