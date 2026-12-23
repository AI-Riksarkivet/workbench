/**
 * Where the camera goes so that a path followed is read whole, the pure part (`./gpu-graph.svelte` eases it there): each
 * of its nodes and the name under it inside the canvas and clear of what the page lays over it (the legend, the zoom
 * controls, the notes). The least that does it: nothing where the path is in view, else a move, and a zoom out only where
 * the path is wider or taller than the room there is.
 */

/** The data at the canvas's middle, and the device pixels to a data unit. */
export interface RouteCamera {
	readonly x: number;
	readonly y: number;
	readonly scale: number;
}

/** The canvas and what lies over it, CSS px from its top left. */
export interface RouteView {
	width: number;
	height: number;
	/** The device pixels to a CSS one. */
	ratio: number;
	/** The least scale the camera goes out to. */
	furthest: number;
	overlays: readonly { left: number; top: number; width: number; height: number }[];
}

export interface RouteNode {
	/** Its place, data units. */
	x: number;
	y: number;
	/** Its drawn radius and its name's size, CSS px. */
	radius: number;
	name: { width: number; height: number };
}

/** The space kept around the path and its names. */
const MARGIN = 8;
/** The space between a node and the name under it, as the names are placed (`./graph-names.ts`). */
const NAME_GAP = 2;

/** One direction of a path: each node's place, how far what is drawn of it reaches before and after that, and the room
 *  there is. */
interface Axis {
	at: readonly number[];
	before: readonly number[];
	after: readonly number[];
	from: number;
	to: number;
}

/** The most pixels a unit at which the axis's nodes and what they reach fit its room; none do at 0 or less. */
function closest({ at, before, after, from, to }: Axis): number {
	let scale = Infinity;
	for (const [i, a] of at.entries())
		for (const [j, b] of at.entries())
			if (b > a) scale = Math.min(scale, (to - from - before[i]! - after[j]!) / (b - a));
	return scale;
}

/** The middle that brings the axis into its room at `scale` with the least move from `middle`; `half` is half the
 *  canvas. */
function moved({ at, before, after, from, to }: Axis, middle: number, scale: number, half: number) {
	const place = (value: number): number => (value - middle) * scale + half;
	const first = Math.min(...at.map((v, i) => place(v) - before[i]!));
	const last = Math.max(...at.map((v, i) => place(v) + after[i]!));
	if (last - first > to - from) return middle + ((first + last) / 2 - (from + to) / 2) / scale;
	const by = first < from ? first - from : last > to ? last - to : 0;
	return middle + by / scale;
}

/** The camera to go to from `camera` for `nodes` to be read whole; null where they are. */
export function cameraOnRoute(
	camera: RouteCamera,
	nodes: readonly RouteNode[],
	{ width, height, ratio, furthest, overlays }: RouteView,
): RouteCamera | null {
	if (nodes.length === 0) return null;
	const at = camera.scale / ratio;
	const side = nodes.map((n) => Math.max(n.radius, n.name.width / 2));
	const above = nodes.map((n) => n.radius);
	const below = nodes.map((n) => n.radius + NAME_GAP + n.name.height);
	const covered = nodes.some((n, i) => {
		const x = (n.x - camera.x) * at + width / 2;
		const y = (n.y - camera.y) * at + height / 2;
		const [left, right] = [x - side[i]!, x + side[i]!];
		const [top, bottom] = [y - above[i]!, y + below[i]!];
		return (
			left < 0 ||
			top < 0 ||
			right > width ||
			bottom > height ||
			overlays.some(
				(o) =>
					left < o.left + o.width && right > o.left && top < o.top + o.height && bottom > o.top,
			)
		);
	});
	if (!covered) return null;

	// What lies over the canvas stands along its head or its foot: the room is what is left between the two.
	const isHead = (o: { top: number; height: number }): boolean => o.top + o.height / 2 < height / 2;
	const head = Math.max(0, ...overlays.filter(isHead).map((o) => o.top + o.height));
	const foot = Math.min(height, ...overlays.filter((o) => !isHead(o)).map((o) => o.top));
	const across: Axis = {
		at: nodes.map((n) => n.x),
		before: side,
		after: side,
		from: MARGIN,
		to: width - MARGIN,
	};
	const down: Axis = {
		at: nodes.map((n) => n.y),
		before: above,
		after: below,
		from: head + MARGIN,
		to: foot - MARGIN,
	};
	const scale = Math.min(at, Math.max(furthest / ratio, Math.min(closest(across), closest(down))));
	return {
		x: moved(across, camera.x, scale, width / 2),
		y: moved(down, camera.y, scale, height / 2),
		scale: scale * ratio,
	};
}
