/** Every program the app draws with, its own and the atlas's, for the browser suite's shader test (`hooks.client.ts`). */
import { programs as atlas } from '@workbench/atlas/programs';
import type { Program } from '@workbench/gpu/pipelines';

export const programs: readonly Program<unknown>[] = [
	...atlas,
	...Object.values(
		import.meta.glob<Program<unknown>>('/src/lib/**/*.pipeline.ts', {
			import: 'program',
			eager: true,
		}),
	),
];
