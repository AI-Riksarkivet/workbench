/**
 * What the browser suite asks of a graph's canvas, installed by the canvas that first loads this, only in a build for the
 * suite or for development, as the GPU layer's own hooks are (`@workbench/gpu/test-hooks`). `__workbenchGraph()` answers what the last
 * frame drew (`gpu-graph.svelte`): its names, relationship names, icons and arrowheads, what it lit and dimmed, and where
 * each node stands, so a test asserts what the canvas says and points at a node; and whether that stands, which is told
 * as it is asked.
 */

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

Object.assign(globalThis, { __workbenchGraph: () => graph?.() ?? null });
