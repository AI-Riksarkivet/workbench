/**
 * What a browser suite asks of a graph, installed by the page a suite drives and by no other: `__graphDrawn()`, what the
 * last frame drew ({@link GraphDrawn}), so a test asserts what the canvas says, points at a node and waits for it to stand.
 */
import { listenForDrawn, type GraphDrawn } from './drawn.ts';

export function installTestHooks(): void {
	let graph: GraphDrawn | null = null;
	listenForDrawn((drawn) => (graph = drawn));
	Object.assign(globalThis, { __graphDrawn: () => graph });
}
