/**
 * The camera of a flat map drawn on a canvas (the atlas, the graph): where it looks and how close, where each place of the
 * data is drawn, and what takes it elsewhere: the reader's drag, wheel and zoom buttons, a fit, a canvas made another size
 * and a window moved to another screen. What a fit shows, and how close the reader may come, is each map's own to say.
 */
import type { Zoomable, ZoomEnd } from './zoom.ts';
import { CameraEase, heldOnResize, RESIZE_STEP, type Camera } from './camera-ease.ts';
import type { Spot } from './map-pointer.svelte.ts';

interface Size {
	readonly width: number;
	readonly height: number;
}

/** The extent of a map's data. */
export interface Extent {
	readonly minX: number;
	readonly minY: number;
	readonly maxX: number;
	readonly maxY: number;
}

export interface CameraMap {
	/** The canvas drawn on, while there is one. */
	canvas: () => HTMLCanvasElement | null;
	/** Its size, CSS px. */
	size: () => Size;
	/** Whether the reader has seen it: until then a move is made at once. */
	seen: () => boolean;
	/** The scale nearest `scale` that the reader may zoom to. */
	clamp: (scale: number) => number;
	/** The reader asked for the whole of it. */
	fit: () => void;
	/** The reader dragged or zoomed it. */
	onmoved?: () => void;
}

const ZOOM_STEP = 1.5;
/** How close to the canvas's edge a place is drawn and still in view, CSS px. */
export const INSIDE = 24;

export class MapCamera {
	readonly #map: CameraMap;
	readonly #ease = new CameraEase();
	/** The data at the canvas's middle. */
	center = $state.raw<readonly [number, number]>([0, 0]);
	/** Device pixels to a data unit. */
	scale = $state(1);
	/** Device pixels to a CSS pixel: the ratio of the canvas's own window (`Surface.ratio`). */
	ratio = $state(1);
	/** The scale of the last fit, which the zoom is told from. */
	fitScale = $state(1);
	/** Whether the reader has moved it since its last fit: what would fit it again by itself leaves it then. */
	moved = false;
	/** What the zoom controls drive. */
	readonly zoom: Zoomable;

	constructor(map: CameraMap) {
		this.#map = map;
		const zoomed = (): number => this.scale / this.fitScale;
		const end = (): ZoomEnd | null =>
			map.clamp(this.scale / ZOOM_STEP) >= this.scale
				? 'widest'
				: map.clamp(this.scale * ZOOM_STEP) <= this.scale
					? 'closest'
					: null;
		this.zoom = {
			get scale() {
				return zoomed();
			},
			get end() {
				return end();
			},
			zoomIn: () => this.#zoomBy(ZOOM_STEP),
			zoomOut: () => this.#zoomBy(1 / ZOOM_STEP),
			resetView: map.fit,
		};
	}

	get now(): Camera {
		return { x: this.center[0], y: this.center[1], scale: this.scale };
	}
	/** Where it is on its way to; where it is, at rest. */
	get heading(): Camera {
		return this.#ease.target ?? this.now;
	}
	get easing(): boolean {
		return this.#ease.running;
	}

	/** The data drawn at a place on the canvas, CSS px from its top left. */
	dataAt(x: number, y: number): [number, number] {
		const { width, height } = this.#map.size();
		const unit = this.ratio / this.scale;
		return [(x - width / 2) * unit + this.center[0], (y - height / 2) * unit + this.center[1]];
	}
	/** How far from the canvas's left edge data `x` is drawn, CSS px. */
	left(x: number): number {
		return ((x - this.center[0]) * this.scale) / this.ratio + this.#map.size().width / 2;
	}
	/** How far from the canvas's top edge data `y` is drawn, CSS px. */
	top(y: number): number {
		return ((y - this.center[1]) * this.scale) / this.ratio + this.#map.size().height / 2;
	}

	/** The camera that shows `extent` whole in the middle of what `insets` leave free of the canvas, CSS px at each edge,
	 *  filling `share` of it, and no closer than `closest` CSS pixels to a data unit. */
	around(
		{ minX, minY, maxX, maxY }: Extent,
		{ top = 0, right = 0, bottom = 0, left = 0 },
		{ share = 1, closest = Infinity } = {},
	): Camera {
		const { width, height } = this.#map.size();
		const [freeX, freeY] = [width - left - right, height - top - bottom];
		const unit = Math.min(
			closest,
			(share * Math.max(1, freeX)) / (maxX - minX || 1),
			(share * Math.max(1, freeY)) / (maxY - minY || 1),
		);
		return {
			x: (minX + maxX) / 2 - (left - right) / 2 / unit,
			y: (minY + maxY) / 2 - (top - bottom) / 2 / unit,
			scale: unit * this.ratio,
		};
	}

	/** Go to `to` at once. */
	jump(to: Camera): void {
		this.stop();
		this.#show(to);
	}
	/** Ease to `to`, from `from` where it is given. */
	ease(to: Camera, from?: Camera): void {
		const canvas = this.#map.canvas();
		if (canvas === null || !this.#map.seen()) return this.jump(to);
		if (from) this.#show(from);
		this.#ease.go(canvas, this.now, to, (camera) => this.#show(camera));
	}
	/** Stop where it is. */
	stop(): void {
		this.#ease.stop();
	}

	/** The camera that draws every point where it was from the canvas's top left, now that a canvas `was` large is another
	 *  size. */
	#held(was: Size): Camera {
		return heldOnResize(this.now, was, this.#map.size(), this.ratio);
	}
	/** Hold every point there; a move under way goes on to where it goes. `mark`, a place in view until now that the new
	 *  edge would hide (a pane opened beside the map lies over it), is brought to the middle. */
	hold(was: Size, mark: Spot | null = null): void {
		const kept = mark !== null && this.#shows(mark, was);
		this.#show(this.#held(was));
		if (kept) this.bring(mark);
	}
	/** Bring a place of the data to the canvas's middle, unless it is in view. */
	bring(place: Spot): void {
		if (this.#shows(place, this.#map.size())) return;
		this.moved = true;
		this.ease({ x: place.x, y: place.y, scale: this.heading.scale });
	}
	/** Whether a place is in view on a canvas `on` large, and not at its very edge, once the camera is where it goes. */
	#shows(place: Spot, on: Size): boolean {
		const { x, y, scale } = this.heading;
		const left = ((place.x - x) * scale) / this.ratio + on.width / 2;
		const top = ((place.y - y) * scale) / this.ratio + on.height / 2;
		// Places are float32: one put at the edge may lie a hair past it.
		return Math.min(left, top, on.width - left, on.height - top) > INSIDE - 1;
	}
	/** Go to `to` from there: eased where that moves what is drawn by RESIZE_STEP or more, as a pane opening beside the
	 *  map makes it, and at once where it follows a divider being dragged. */
	follow(to: Camera, was: Size): void {
		const held = this.#held(was);
		const { width, height } = this.#map.size();
		const across = Math.max(Math.abs(to.x - held.x), Math.abs(to.y - held.y)) * to.scale;
		const closer = Math.abs(to.scale / held.scale - 1) * Math.max(width, height);
		if (across / this.ratio + closer / 2 >= RESIZE_STEP) this.ease(to, held);
		else this.jump(to);
	}

	/** The canvas's window draws `ratio` device pixels to a CSS pixel now: show the same at it. */
	rescale(ratio: number): void {
		this.stop();
		this.scale *= ratio / this.ratio;
		this.fitScale *= ratio / this.ratio;
		this.ratio = ratio;
	}

	/** The reader asked for a part of the map: ease to it. */
	go(to: Camera): void {
		this.#moved();
		this.ease(to);
	}
	/** The reader dragged the map this far, CSS px. */
	pan(x: number, y: number): void {
		const unit = this.ratio / this.scale;
		this.center = [this.center[0] - x * unit, this.center[1] - y * unit];
		this.#moved();
	}
	/** The reader turned the wheel by `turned` with the pointer at `at`: what is under it stays there. */
	wheel(turned: number, at: Spot): void {
		this.stop();
		const [x, y] = this.dataAt(at.x, at.y);
		this.scale = this.#map.clamp(this.scale * Math.exp(-turned * 0.001));
		const [nowX, nowY] = this.dataAt(at.x, at.y);
		this.center = [this.center[0] + x - nowX, this.center[1] + y - nowY];
		this.#moved();
	}
	#zoomBy(factor: number): void {
		this.#moved();
		const [x, y] = this.center;
		this.ease({ x, y, scale: this.#map.clamp(this.scale * factor) });
	}

	#moved(): void {
		this.moved = true;
		this.#map.onmoved?.();
	}
	#show(camera: Camera): void {
		this.center = [camera.x, camera.y];
		this.scale = camera.scale;
	}
}
