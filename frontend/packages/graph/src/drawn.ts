/** What a frame of a graph drew, told to whoever listens: nobody, until a suite's hooks do (`test-hooks.ts`). */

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
	/** Whether nothing is on its way as it is asked: the camera, a node, a frame, or the canvas to the size of its place. */
	readonly still: boolean;
	/** Each node's middle, CSS px from the canvas's top left. */
	places: number[][];
}

let heard: ((drawn: GraphDrawn) => void) | null = null;

export function listenForDrawn(listener: (drawn: GraphDrawn) => void): void {
	heard = listener;
}

/** A frame was drawn; what it drew is made only for a listener. */
export function tellDrawn(drawn: () => GraphDrawn): void {
	heard?.(drawn());
}
