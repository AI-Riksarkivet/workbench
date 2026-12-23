/**
 * What the browser suite asks of the GPU layer, installed by `hooks.client.ts` only in a build for the suite or for
 * development (`vite build --mode e2e`, `vite dev`), so a production build carries none of it:
 *
 * - `__workbenchShaders()`: every program built and every shader of the registry compiled on the app's device
 *   (`programs.ts`);
 * - `__workbenchViews()`: each open surface's view as its shaders read it, read back from the GPU buffer itself, named
 *   by the test id of its canvas or of the nearest element around it that has one;
 * - `__workbenchRests()`: how many times a canvas's view came to rest and the work it leaves to a rest was done (the
 *   atlas's pictures laid out, `#lib/atlas/gpu-scatter.svelte`), so a test waits for the rest after a gesture rather
 *   than for its delay;
 * - `__workbenchGraph()`: what the last frame of a graph's canvas drew (`#lib/graph/gpu-graph.svelte`): its names,
 *   relationship names, icons and arrowheads, what it lit and dimmed, and where each node stands, so a test asserts what
 *   the canvas says and points at a node; and whether that stands, which is told as it is asked.
 */
import { checkShaders } from './programs.ts';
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

let rests = 0;

/** A view came to rest and its rest's work was done. */
export function rested(): void {
	rests += 1;
}

/** What a frame of a graph's canvas drew. */
export interface GraphDrawn {
	nodes: number;
	edges: number;
	arrows: number;
	icons: number;
	names: string[];
	/** Where each of `names` is written: left, top, width and height, CSS px from the canvas's top left. */
	boxes: number[][];
	relations: string[];
	/** Nodes dimmed, and edges lit. */
	dimmed: number;
	lit: number;
	/** The camera's zoom, in fits. */
	zoom: number;
	/** Whether nothing is on its way: the camera, a node, a frame, or the canvas to the size of its place. */
	still: boolean;
	/** Each node's middle, CSS px from the canvas's top left. */
	places: number[][];
}

let graph: (() => GraphDrawn) | null = null;

/** A graph's canvas drew a frame, and `still` tells whether it is what there is to draw. */
export function graphDrawn(drawn: Omit<GraphDrawn, 'still'>, still: () => boolean): void {
	graph = () => ({ ...drawn, still: still() });
}

export function installTestHooks(): void {
	Object.assign(globalThis, {
		__workbenchShaders: checkShaders,
		__workbenchViews: readViews,
		__workbenchRests: () => rests,
		__workbenchGraph: () => graph?.() ?? null,
	});
}
