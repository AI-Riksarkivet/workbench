/**
 * A canvas's camera easing to where it is asked to go (a fit, an entity brought into view), rather than jumping there:
 * under a quarter of a second, and none for a reader who asked for reduced motion. A gesture made meanwhile takes the
 * camera at once.
 */
import { ownWindow } from '@ui-kit/core/element-size';

/** What a canvas shows: the data at its middle, and its device pixels to a data unit. */
export interface Camera {
	readonly x: number;
	readonly y: number;
	readonly scale: number;
}

/** How long a camera takes to where it goes, in ms. */
const EASE_MS = 220;

/** The camera `t` of the way (0 to 1) from `from` to `to`: the scale by equal factors, and the middle along with it, so
 *  the point both views draw in the same place is drawn there all the way. */
export function easedCamera(from: Camera, to: Camera, t: number): Camera {
	if (t <= 0) return from;
	if (t >= 1) return to;
	const eased = 1 - (1 - t) ** 3;
	const ratio = to.scale / from.scale;
	const scale = from.scale * ratio ** eased;
	const moved = Math.abs(ratio - 1) < 1e-3 ? eased : (from.scale / scale - 1) / (1 / ratio - 1);
	return { x: from.x + (to.x - from.x) * moved, y: from.y + (to.y - from.y) * moved, scale };
}

/** The camera that draws every point where `camera` drew it, from the canvas's top left, once a canvas `was` large (CSS
 *  px) `is` another size: a pane opened beside a map takes some of it away and moves nothing. */
export function heldOnResize(
	camera: Camera,
	was: { width: number; height: number },
	is: { width: number; height: number },
	ratio: number,
): Camera {
	const unit = ratio / (2 * camera.scale);
	return {
		x: camera.x + (is.width - was.width) * unit,
		y: camera.y + (is.height - was.height) * unit,
		scale: camera.scale,
	};
}

/** A resize at least this large in one go is a pane opening or closing, whose new view is eased to; smaller ones follow
 *  a divider or a window being dragged, and are drawn as they come. */
export const RESIZE_STEP = 32;

/** Call `step` with how far along an ease is (over 0, to 1 exactly at its end), a frame at a time, from now until it is
 *  over or the function answered is called; once, at its end, where `node`'s window asks for reduced motion. */
export function eased(node: Node, step: (t: number) => void): () => void {
	const view = ownWindow(node);
	if (view.matchMedia('(prefers-reduced-motion: reduce)').matches) {
		step(1);
		return () => {};
	}
	const started = view.performance.now();
	let id = 0;
	const frame = (): void => {
		const t = Math.min(1, (view.performance.now() - started) / EASE_MS);
		if (t < 1) id = view.requestAnimationFrame(frame);
		step(1 - (1 - t) ** 3);
	};
	id = view.requestAnimationFrame(frame);
	return () => view.cancelAnimationFrame(id);
}

/** Eases one canvas's camera: `go` starts, a later `go` or `stop` ends the one before it. */
export class CameraEase {
	#frame: (() => void) | null = null;
	#to: Camera | null = null;

	/** Whether the camera is on its way. */
	get running(): boolean {
		return this.#frame !== null;
	}

	/** Where the camera is on its way to; null at rest. */
	get target(): Camera | null {
		return this.#frame === null ? null : this.#to;
	}

	/** Take the camera from `from` to `to`, telling `set` each step, the last exactly `to`; at once where `node`'s
	 *  window asks for reduced motion. */
	go(node: Node, from: Camera, to: Camera, set: (camera: Camera) => void): void {
		this.stop();
		const view = ownWindow(node);
		if (view.matchMedia('(prefers-reduced-motion: reduce)').matches) return set(to);
		this.#to = to;
		const started = view.performance.now();
		const step = (): void => {
			const t = (view.performance.now() - started) / EASE_MS;
			this.#frame = null;
			if (t < 1) {
				const id = view.requestAnimationFrame(step);
				this.#frame = () => view.cancelAnimationFrame(id);
			}
			set(easedCamera(from, to, t));
		};
		const id = view.requestAnimationFrame(step);
		this.#frame = () => view.cancelAnimationFrame(id);
	}

	stop(): void {
		this.#frame?.();
		this.#frame = null;
	}
}
