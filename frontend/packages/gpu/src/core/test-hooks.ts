/**
 * What a browser suite asks of the GPU layer, installed by the app only in a build for the suite or for
 * development (`vite build --mode e2e`, `vite dev`), so a production build carries none of it:
 *
 * - `__workbenchShaders()`: every program built and every shader of the registry compiled on the app's device
 *   (`programs.ts`);
 * - `__workbenchViews()`: each open surface's view as its shaders read it, read back from the GPU buffer itself, named
 *   by the test id of its canvas or of the nearest element around it that has one;
 * - `__workbenchRests()`: how many times a canvas's view came to rest and the work it leaves to a rest was done (the
 *   atlas's pictures laid out), so a test waits for the rest after a gesture rather
 *   than for its delay.
 */
import type { Program } from './pipelines.ts';
import { checkShaders } from './programs.ts';
import { listenForRests } from './rests.ts';
import { Surface } from './surface.ts';

/** One surface's view, read back. */
interface ViewReading {
	canvas: string | null;
	size: [number, number];
	resolution: [number, number];
	deterministic: number;
}

function readViews(): Promise<ViewReading[]> {
	return Promise.all(
		Surface.openViews().map(async ({ canvas, view }) => {
			const read = await view.buffer.read();
			return {
				canvas: canvas.closest('[data-testid]')?.getAttribute('data-testid') ?? null,
				size: [read.size.x, read.size.y],
				resolution: [read.resolution.x, read.resolution.y],
				deterministic: read.deterministic,
			};
		}),
	);
}

/** Install them for a page that draws with `programs` beside this package's own. `files` names every shader file there
 *  is, as the registry would (`<set>/<path>`): one the registry lacks is answered for as drawn with by nothing. */
export function installTestHooks(
	programs: readonly Program<unknown>[],
	files: readonly string[] = [],
): void {
	let rests = 0;
	listenForRests(() => (rests += 1));
	Object.assign(globalThis, {
		__workbenchShaders: () => checkShaders(programs, files),
		__workbenchViews: readViews,
		__workbenchRests: () => rests,
	});
}
