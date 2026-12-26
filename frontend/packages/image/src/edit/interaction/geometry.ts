/**
 * Pure geometry functions — no GPU, no DOM, testable with Vitest.
 */

export type HandlePosition = 'nw' | 'n' | 'ne' | 'w' | 'e' | 'sw' | 's' | 'se' | 'body';

export interface Rect {
	x: number;
	y: number;
	w: number;
	h: number;
}

/** Compute rect from origin + cursor, applying Shift (square) and Ctrl (center) */
export function computeRect(
	ox: number,
	oy: number,
	cx: number,
	cy: number,
	shift: boolean,
	ctrl: boolean,
): Rect {
	if (ctrl) {
		// Draw from center: origin is center, cursor defines half-size
		let hw = Math.abs(cx - ox);
		let hh = Math.abs(cy - oy);
		if (shift) {
			hw = Math.max(hw, hh);
			hh = hw;
		}
		return { x: ox - hw, y: oy - hh, w: hw * 2, h: hh * 2 };
	}

	let w = Math.abs(cx - ox);
	let h = Math.abs(cy - oy);
	if (shift) {
		w = Math.max(w, h);
		h = w;
	}
	const x = cx < ox ? ox - w : ox;
	const y = cy < oy ? oy - h : oy;
	return { x, y, w, h };
}

/** Bounding box from flat polygon points [x0,y0,x1,y1,...] */
export function boundsFromPolygon(points: ArrayLike<number>): Rect {
	let minX = Infinity,
		minY = Infinity,
		maxX = -Infinity,
		maxY = -Infinity;
	for (let i = 0; i < points.length; i += 2) {
		minX = Math.min(minX, points[i]!);
		minY = Math.min(minY, points[i + 1]!);
		maxX = Math.max(maxX, points[i]!);
		maxY = Math.max(maxY, points[i + 1]!);
	}
	return { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
}

/** Distance between two points */
export function distance(x1: number, y1: number, x2: number, y2: number): number {
	const dx = x2 - x1;
	const dy = y2 - y1;
	return Math.sqrt(dx * dx + dy * dy);
}

/** Check if cursor is close enough to snap to target point */
export function snapToPoint(
	cx: number,
	cy: number,
	tx: number,
	ty: number,
	threshold: number,
): boolean {
	return distance(cx, cy, tx, ty) < threshold;
}

/** Perpendicular distance from point p to the line through a→b. */
function perpDistance(
	px: number,
	py: number,
	ax: number,
	ay: number,
	bx: number,
	by: number,
): number {
	const dx = bx - ax;
	const dy = by - ay;
	const len = Math.sqrt(dx * dx + dy * dy);
	if (len === 0) return Math.sqrt((px - ax) ** 2 + (py - ay) ** 2);
	return Math.abs(dy * px - dx * py + bx * ay - by * ax) / len;
}

/**
 * Douglas–Peucker simplification of a flat path [x0,y0,x1,y1,...].
 * Higher `tolerance` → fewer vertices (simpler). Endpoints are always kept.
 * Used by the Pencil tool's "simple ↔ complex" knob.
 */
export function simplifyPath(flat: ArrayLike<number>, tolerance: number): number[] {
	const n = flat.length >> 1;
	if (n <= 2) return Array.from(flat);

	const keep = new Uint8Array(n);
	keep[0] = 1;
	keep[n - 1] = 1;

	// Iterative DP over an explicit stack of [startIdx, endIdx] segments.
	const stack: [number, number][] = [[0, n - 1]];
	while (stack.length > 0) {
		const [first, last] = stack.pop()!;
		let maxDist = 0;
		let maxIdx = -1;
		const ax = flat[first * 2]!,
			ay = flat[first * 2 + 1]!;
		const bx = flat[last * 2]!,
			by = flat[last * 2 + 1]!;
		for (let i = first + 1; i < last; i++) {
			const d = perpDistance(flat[i * 2]!, flat[i * 2 + 1]!, ax, ay, bx, by);
			if (d > maxDist) {
				maxDist = d;
				maxIdx = i;
			}
		}
		if (maxDist > tolerance && maxIdx !== -1) {
			keep[maxIdx] = 1;
			stack.push([first, maxIdx], [maxIdx, last]);
		}
	}

	const out: number[] = [];
	for (let i = 0; i < n; i++) {
		if (keep[i]) out.push(flat[i * 2]!, flat[i * 2 + 1]!);
	}
	return out;
}

/** The least a box's side is on the screen, in CSS pixels: a press whose hand slipped is less. */
const LEAST_SIDE_PX = 3;

/** The least a box's side may be, drawn or resized, in the picture's pixels, where `scale` CSS pixels show one of them:
 *  what a hand can draw and take hold of, and never less than one of the picture's own. */
export function leastSide(scale: number): number {
	return Math.max(1, LEAST_SIDE_PX / scale);
}

/**
 * One side of a box, its start and size, with the edge `moved` (or neither) dragged `by`, both within a picture `room`
 * long. Dragged past the other edge it turns over; within `least` of it (or within what it was, a box found thinner) it
 * keeps that size on the side the pointer is on, so a box never becomes one nobody can see or take hold of again.
 */
function dragged(
	start: number,
	size: number,
	moved: 'start' | 'end' | null,
	by: number,
	least: number,
	room: number | undefined,
): [start: number, size: number] {
	const held = (at: number) => (room ? Math.min(Math.max(at, 0), room) : at);
	const [low, high] = [held(start), held(start + size)];
	if (moved === null) return [low, high - low];
	const kept = moved === 'start' ? high : low;
	let to = held(moved === 'start' ? start + by : start + size + by);
	const smallest = Math.min(least, size);
	if (Math.abs(to - kept) < smallest) {
		const side = Math.sign(to - kept) || (moved === 'start' ? -1 : 1);
		to = kept + side * smallest;
		if (to !== held(to)) to = kept - side * smallest;
	}
	return [Math.min(to, kept), Math.abs(to - kept)];
}

/** A box resized by dragging a named handle: within `frame`, and no side under `least`. */
export function resizeByHandle(
	from: Rect,
	handle: HandlePosition,
	{ dx, dy }: { dx: number; dy: number },
	{ shift, least, frame }: { shift: boolean; least: number; frame: Frame | null },
): Rect {
	if (handle === 'body') return { ...from, x: from.x + dx, y: from.y + dy };
	const across = handle.includes('w') ? 'start' : handle.includes('e') ? 'end' : null;
	const down = handle.includes('n') ? 'start' : handle.includes('s') ? 'end' : null;
	const [x, w] = dragged(from.x, from.w, across, dx, least, frame?.width);
	const [y, h] = dragged(from.y, from.h, down, dy, least, frame?.height);
	// Shift: constrain aspect ratio
	return shift ? { x, y, w: Math.max(w, h), h: Math.max(w, h) } : { x, y, w, h };
}

/** Get the 8 handle positions for a rect */
export function rectHandles(
	x: number,
	y: number,
	w: number,
	h: number,
): { pos: HandlePosition; x: number; y: number }[] {
	return [
		{ pos: 'nw', x, y },
		{ pos: 'n', x: x + w / 2, y },
		{ pos: 'ne', x: x + w, y },
		{ pos: 'w', x, y: y + h / 2 },
		{ pos: 'e', x: x + w, y: y + h / 2 },
		{ pos: 'sw', x, y: y + h },
		{ pos: 's', x: x + w / 2, y: y + h },
		{ pos: 'se', x: x + w, y: y + h },
	];
}

/** CSS cursor for each handle position */
export function handleCursor(handle: HandlePosition): string {
	const cursors: Record<HandlePosition, string> = {
		nw: 'nwse-resize',
		n: 'ns-resize',
		ne: 'nesw-resize',
		w: 'ew-resize',
		e: 'ew-resize',
		sw: 'nesw-resize',
		s: 'ns-resize',
		se: 'nwse-resize',
		body: 'move',
	};
	return cursors[handle];
}

/** Hit test a point against handle positions. Returns handle name or null. */
export function hitTestHandles(
	px: number,
	py: number,
	handles: { pos: HandlePosition; x: number; y: number }[],
	threshold: number,
): HandlePosition | null {
	for (const h of handles) {
		if (distance(px, py, h.x, h.y) < threshold) {
			return h.pos;
		}
	}
	return null;
}

/**
 * Trace the outer boundary of the largest opaque blob in an RGBA pixel buffer
 * (Moore-neighbour boundary tracing). Returns a flat [x0,y0,x1,y1,...] contour
 * in buffer-local pixel coords, or [] if nothing is opaque. Pure — no DOM.
 * Used to vectorize a brush mask into a polygon (pair with simplifyPath).
 */
export function traceMaskContour(
	rgba: ArrayLike<number>,
	w: number,
	h: number,
	alphaThreshold = 128,
): number[] {
	const at = (x: number, y: number): boolean =>
		x >= 0 && y >= 0 && x < w && y < h && Number(rgba[(y * w + x) * 4 + 3]) >= alphaThreshold;

	// Top-most, then left-most opaque pixel = start of the outer boundary.
	let sx = -1,
		sy = -1;
	for (let y = 0; y < h && sy < 0; y++) {
		for (let x = 0; x < w; x++) {
			if (at(x, y)) {
				sx = x;
				sy = y;
				break;
			}
		}
	}
	if (sx < 0) return [];

	// 8-neighbour offsets, clockwise.
	const N8 = [
		[-1, 0],
		[-1, -1],
		[0, -1],
		[1, -1],
		[1, 0],
		[1, 1],
		[0, 1],
		[-1, 1],
	];

	const out: number[] = [];
	let cx = sx,
		cy = sy;
	let backtrack = 0; // entered from the left (W)
	const maxSteps = w * h * 4;
	let steps = 0;

	do {
		out.push(cx, cy);
		let found = false;
		for (let k = 0; k < 8; k++) {
			const dir = (backtrack + 1 + k) % 8;
			const nx = cx + N8[dir]![0]!;
			const ny = cy + N8[dir]![1]!;
			if (at(nx, ny)) {
				backtrack = (dir + 4) % 8; // point back from new pixel to current
				cx = nx;
				cy = ny;
				found = true;
				break;
			}
		}
		if (!found) break; // isolated pixel
		steps++;
	} while ((cx !== sx || cy !== sy) && steps < maxSteps);

	return out;
}

/** The picture's size, in image pixels: what a box is kept within. */
export interface Frame {
	width: number;
	height: number;
}

/**
 * A box kept within the picture. `cut` (drawing it, dragging an edge or a corner) keeps the part inside, so the edge
 * stops at the picture's; `shift` (moving it whole) keeps its size and slides it back in, shrinking it only where it is
 * larger than the picture. A picture of no size yet (a video before its first frame) keeps the box as it is.
 */
export function keepInFrame(r: Rect, frame: Frame, mode: 'cut' | 'shift'): Rect {
	if (!(frame.width > 0 && frame.height > 0)) return r;
	if (mode === 'shift') {
		const w = Math.min(r.w, frame.width);
		const h = Math.min(r.h, frame.height);
		return {
			x: Math.min(Math.max(0, r.x), frame.width - w),
			y: Math.min(Math.max(0, r.y), frame.height - h),
			w,
			h,
		};
	}
	const x0 = Math.min(Math.max(0, r.x), frame.width);
	const y0 = Math.min(Math.max(0, r.y), frame.height);
	const x1 = Math.min(Math.max(0, r.x + r.w), frame.width);
	const y1 = Math.min(Math.max(0, r.y + r.h), frame.height);
	return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}
