/** Every program the atlas draws with, for a suite that compiles each (`@workbench/gpu/test-hooks`). */
import type { Program } from '@workbench/gpu/pipelines';

export const programs: readonly Program<unknown>[] = Object.values(
	import.meta.glob<Program<unknown>>('./*.pipeline.ts', { import: 'program', eager: true }),
);
