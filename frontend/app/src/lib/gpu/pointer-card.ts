/**
 * Where the card beside the pointer stands (`./PointerCard.svelte`): to its right, or to its left where there is no room;
 * for a line the pointer is on, beside that line, which the card would else lie over with what it joins; and for a mark
 * with a box, clear of the box. Pure.
 */
import type { Spot } from './map-pointer.svelte.ts';

interface Size {
	readonly width: number;
	readonly height: number;
}

/** A mark's box on the canvas, CSS px. */
export interface MarkBox {
	readonly left: number;
	readonly top: number;
	readonly right: number;
	readonly bottom: number;
}

/** The card's distance from the pointer and from a line, and from the canvas's edge, CSS px. */
const OFF = 18;
const EDGE = 8;

/** The top left of a card `card` large for a pointer at `at`, on a canvas `within` large; `along` is the way the line
 *  under the pointer runs, null where it is on none. */
export function cardPlace(
	at: Spot,
	card: Size,
	within: Size,
	along: readonly [x: number, y: number] | null,
): Spot {
	const most = { x: within.width - card.width - EDGE, y: within.height - card.height - EDGE };
	const inside = (x: number, y: number): Spot => ({
		x: Math.max(EDGE, Math.min(most.x, x)),
		y: Math.max(EDGE, Math.min(most.y, y)),
	});
	const right = at.x + OFF;
	if (along === null)
		return inside(right <= most.x ? right : at.x - OFF - card.width, at.y - card.height / 2);

	const length = Math.hypot(...along) || 1;
	const [run, rise] = [Math.abs(along[0]) / length, Math.abs(along[1]) / length];
	// The line leaves two of the four quarters around the pointer free: right above it and left below it where it falls to
	// the right, else the other two. In each the card's nearest corner stands OFF away both ways, and where the canvas ends
	// before the card does, as far along the line as keeps it OFF from it.
	const below = along[0] * along[1] >= 0 ? -1 : 1;
	const places = ([1, -1] as const).flatMap((side) => {
		const down = side * below;
		const roomX = side > 0 ? most.x - at.x : at.x - card.width - EDGE;
		const roomY = down > 0 ? most.y - at.y : at.y - card.height - EDGE;
		let [x, y] = [Math.min(OFF, roomX), Math.min(OFF, roomY)];
		const clear = (): boolean => rise * x + run * y >= OFF - 1e-6;
		if (!clear() && run > 0) y = Math.min(roomY, (OFF - rise * x) / run);
		if (!clear() && rise > 0) x = Math.min(roomX, (OFF - run * y) / rise);
		if (!clear()) return [];
		return {
			x: side > 0 ? at.x + x : at.x - x - card.width,
			y: down > 0 ? at.y + y : at.y - y - card.height,
			off: Math.max(Math.abs(x - OFF), Math.abs(y - OFF)),
		};
	});
	const [best] = places.sort((a, b) => a.off - b.off);
	return best ? inside(best.x, best.y) : inside(right, at.y - OFF - card.height);
}

/** The top left of a card that leaves `mark`, the box the pointer at `at` is in, to be seen: under it, else over it,
 *  else beside it, and beside the pointer where the mark leaves no room on the canvas. */
export function cardClear(at: Spot, card: Size, within: Size, mark: MarkBox): Spot {
	const most = { x: within.width - card.width - EDGE, y: within.height - card.height - EDGE };
	const over = (v: number, max: number): number => Math.max(EDGE, Math.min(max, v));
	const x = over(at.x - card.width / 2, most.x);
	const below = mark.bottom + EDGE;
	if (below <= most.y) return { x, y: below };
	const above = mark.top - EDGE - card.height;
	if (above >= EDGE) return { x, y: above };
	const y = over(at.y - card.height / 2, most.y);
	if (mark.right + EDGE <= most.x) return { x: mark.right + EDGE, y };
	const left = mark.left - EDGE - card.width;
	return left >= EDGE ? { x: left, y } : cardPlace(at, card, within, null);
}
