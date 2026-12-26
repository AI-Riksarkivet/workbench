/**
 * The pointer over the canvas of a flat map (the atlas, the graph), told as what the reader does with it: rests it
 * somewhere, clicks, or drags, which a press becomes once it has gone SLOP from where it was made, and what was pressed is
 * under the pointer from then on. What each does is the map's own to say.
 */
import { frameIn } from '@ui-kit/core/element-size';

/** A place on the canvas, CSS px from its top left. */
export interface Spot {
	readonly x: number;
	readonly y: number;
}
/** A place in the canvas's window, as its events tell it. */
type InWindow = Pick<MouseEvent, 'clientX' | 'clientY'>;

/** What a drag does, from where it was pressed until it is let go. */
export interface MapDrag {
	/** The pointer went to `to`, `by` from where it was last. */
	move: (to: Spot, by: Spot) => void;
	drop?: () => void;
	/** The system took the pointer: what the drag did is taken back. */
	cancel?: () => void;
}

export interface PointerMap {
	canvas: () => HTMLCanvasElement | null;
	/** The pointer rests at `at`, or is elsewhere or dragging (null). */
	hover: (at: Spot | null) => void;
	/** Pressed at `at`: what a drag from there does; null where the press is none of the map's. */
	press: (at: Spot, event: PointerEvent) => MapDrag | null;
	click: (at: Spot, event: PointerEvent) => void;
}

/** How far a press may go and still be a click, CSS px. */
export const SLOP = 4;

export class MapPointer {
	readonly #map: PointerMap;
	/** Where the pointer was last seen over the canvas, in its window: the canvas may have moved under it since. */
	#seen: InWindow | null = null;
	/** The press there is: whose, where it was made, where that pointer was last, and what it drags. */
	#press: { by: number; from: Spot; last: Spot; drag: MapDrag } | null = null;
	#frame: (() => void) | null = null;
	/** Whether the reader is dragging. */
	dragging = $state(false);

	constructor(map: PointerMap) {
		this.#map = map;
	}

	/** Where the pointer is over the canvas; null while it is elsewhere. */
	get at(): Spot | null {
		const canvas = this.#map.canvas();
		if (this.#seen === null || canvas === null) return null;
		const { x, y } = this.spot(this.#seen);
		return x >= 0 && y >= 0 && x < canvas.clientWidth && y < canvas.clientHeight ? { x, y } : null;
	}

	/** Where a place in the window is on the canvas. */
	spot({ clientX, clientY }: InWindow): Spot {
		const box = this.#map.canvas()?.getBoundingClientRect();
		return { x: clientX - (box?.left ?? 0), y: clientY - (box?.top ?? 0) };
	}

	/** What lies under a resting pointer changed: the map is asked again what it rests on, in the next frame. */
	readonly again = (): void => {
		if (this.#seen === null || this.#press !== null) return;
		this.#frame ??= frameIn(this.#map.canvas(), () => {
			this.#frame = null;
			if (this.#press === null) this.#map.hover(this.at);
		});
	};

	readonly down = (event: PointerEvent): void => {
		if (this.#press !== null && this.#press.by !== event.pointerId) return;
		const at = this.spot(event);
		const drag = this.#map.press(at, event);
		if (drag === null) return;
		this.#map.canvas()?.setPointerCapture(event.pointerId);
		this.#press = { by: event.pointerId, from: at, last: at, drag };
	};

	readonly move = (event: PointerEvent): void => {
		const press = this.#press;
		if (press !== null && press.by !== event.pointerId) return;
		const at = this.spot(event);
		this.#seen = { clientX: event.clientX, clientY: event.clientY };
		if (press === null) return this.again();
		if (!this.dragging) {
			if (Math.max(Math.abs(at.x - press.from.x), Math.abs(at.y - press.from.y)) <= SLOP) return;
			this.dragging = true;
			this.#map.hover(null);
		}
		const by = { x: at.x - press.last.x, y: at.y - press.last.y };
		press.last = at;
		press.drag.move(at, by);
	};

	readonly up = (event: PointerEvent): void => {
		const [press, dragged] = this.#end(event);
		if (press === null) return;
		const canvas = this.#map.canvas();
		if (canvas?.hasPointerCapture(event.pointerId)) canvas.releasePointerCapture(event.pointerId);
		if (!dragged) return this.#map.click(this.spot(event), event);
		press.drop?.();
		this.again();
	};

	readonly cancel = (event: PointerEvent): void => {
		const [press, dragged] = this.#end(event);
		if (dragged) press?.cancel?.();
	};

	readonly leave = (): void => {
		this.#seen = null;
		this.stop();
		this.#map.hover(null);
	};

	/** Ask nothing more of the map. */
	stop(): void {
		this.#frame?.();
		this.#frame = null;
	}

	/** End the press `event`'s pointer made: what it dragged, and whether it did; none for another pointer's. */
	#end(event: PointerEvent): [drag: MapDrag | null, dragged: boolean] {
		if (this.#press?.by !== event.pointerId) return [null, false];
		const { drag } = this.#press;
		const dragged = this.dragging;
		this.#press = null;
		this.dragging = false;
		return [drag, dragged];
	}
}
