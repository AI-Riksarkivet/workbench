/**
 * Where a canvas's names go (the graph's entities, the atlas's clusters), the pure part: names are asked for in the
 * order they matter, each takes the first side of its mark that is free of the names before it and of every mark, and
 * one that finds none is not drawn, so names never overlap and the more important one always wins. Everything is in CSS
 * pixels from the canvas's top left; the cost is each ask's own neighbourhood, by buckets.
 */

/** The room a name's size holds on each side of its letters, for the border drawn round them, CSS px. */
export const BORDER_ROOM = 3;

/** Which side of its mark a name stands on; `centre` is over it. */
export type LabelSide = 'centre' | 'below' | 'above' | 'right' | 'left';

/** A name asked for: its mark's middle, its own size, and how far from the middle it must keep. */
export interface LabelAsk {
	x: number;
	y: number;
	width: number;
	height: number;
	gap: number;
	/** The direction it reads in, a line's own; level where none is given. */
	turn?: readonly [x: number, y: number];
	/** Other places its middle may stand, tried in this order after its own. */
	others?: readonly (readonly [x: number, y: number])[];
	/** Drawn over a mark or cut by the canvas's edge where it finds no better side (the selection's, the hovered one's
	 *  and their neighbours'), never over another name. */
	pinned?: boolean;
}

/** A mark no free name covers. */
export interface LabelMark {
	x: number;
	y: number;
	radius: number;
}

/** A name as it is placed: the upright box it lies in. */
export interface PlacedLabel {
	/** Which ask it is, by its index. */
	ask: number;
	left: number;
	top: number;
	width: number;
	height: number;
}

export interface PlaceOptions {
	/** The sides a name tries, in order. */
	sides: readonly LabelSide[];
	/** The most names drawn. */
	budget: number;
}

interface Box {
	left: number;
	top: number;
	right: number;
	bottom: number;
}

const BUCKET = 64;
/** The space kept between two names. */
const APART = 3;

const overlap = (a: Box, b: Box): boolean =>
	a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;

/** Boxes by the buckets they lie in, so a name is held against its neighbourhood alone. */
class Boxes<T extends Box> {
	readonly #buckets = new Map<string, T[]>();

	#each(box: Box, visit: (key: string) => boolean): boolean {
		for (let cy = Math.floor(box.top / BUCKET); cy <= Math.floor(box.bottom / BUCKET); cy++)
			for (let cx = Math.floor(box.left / BUCKET); cx <= Math.floor(box.right / BUCKET); cx++)
				if (visit(`${cx},${cy}`)) return true;
		return false;
	}

	add(box: T): void {
		this.#each(box, (key) => {
			const held = this.#buckets.get(key);
			if (held) held.push(box);
			else this.#buckets.set(key, [box]);
			return false;
		});
	}

	/** Whether any box that may meet `box` does. */
	hits(box: Box, meets: (other: T) => boolean): boolean {
		return this.#each(box, (key) => (this.#buckets.get(key) ?? []).some(meets));
	}

	/** How many of them do. */
	count(box: Box, meets: (other: T) => boolean): number {
		const found = new Set<T>();
		this.#each(box, (key) => {
			for (const other of this.#buckets.get(key) ?? []) if (meets(other)) found.add(other);
			return false;
		});
		return found.size;
	}
}

const LEVEL = [1, 0] as const;

function boxOn(ask: LabelAsk, side: LabelSide): Box {
	const { x, y, gap, turn = LEVEL } = ask;
	const [c, s] = [Math.abs(turn[0]), Math.abs(turn[1])];
	const width = ask.width * c + ask.height * s;
	const height = ask.width * s + ask.height * c;
	const left = side === 'right' ? x + gap : side === 'left' ? x - gap - width : x - width / 2;
	const top = side === 'below' ? y + gap : side === 'above' ? y - gap - height : y - height / 2;
	return { left, top, right: left + width, bottom: top + height };
}

/** Whether the name laid in `box` covers any of `mark`, which is round, as the name lies along its line. */
function covers({ width, height, turn = LEVEL }: LabelAsk, box: Box, mark: LabelMark): boolean {
	const [c, s] = turn;
	const [dx, dy] = [mark.x - (box.left + box.right) / 2, mark.y - (box.top + box.bottom) / 2];
	const along = Math.max(Math.abs(dx * c + dy * s) - width / 2, 0);
	const across = Math.max(Math.abs(dy * c - dx * s) - height / 2, 0);
	return along ** 2 + across ** 2 < mark.radius ** 2;
}

/** A canvas's names as they are laid out: each call places more, clear of the ones before. */
export class LabelPlacer {
	readonly #view: { width: number; height: number };
	readonly #names = new Boxes<Box>();
	readonly #marks = new Boxes<Box & LabelMark>();

	/** A canvas `view` large, with the marks no free name covers. */
	constructor(view: { width: number; height: number }, marks: readonly LabelMark[] = []) {
		this.#view = view;
		for (const { x, y, radius } of marks) {
			const box = { left: x - radius, top: y - radius, right: x + radius, bottom: y + radius };
			if (this.#inView(box)) this.#marks.add({ ...box, x, y, radius });
		}
	}

	/** Keep a box clear of names: an overlay drawn over the canvas. */
	hold({
		left,
		top,
		width,
		height,
	}: {
		left: number;
		top: number;
		width: number;
		height: number;
	}): void {
		this.#names.add({ left, top, right: left + width, bottom: top + height });
	}

	#inView(b: Box): boolean {
		return b.right > 0 && b.bottom > 0 && b.left < this.#view.width && b.top < this.#view.height;
	}

	/** Whether the canvas's edge cuts nothing of `b`. */
	#whole(b: Box): boolean {
		return (
			b.left >= 0 && b.top >= 0 && b.right <= this.#view.width && b.bottom <= this.#view.height
		);
	}

	/** Where a pinned name goes when no side is clear: on one the canvas's edge leaves whole before one it cuts, and of
	 *  those the first that covers the fewest marks. */
	#leastOver(ask: LabelAsk, open: readonly Box[]): Box | undefined {
		const whole = open.filter((b) => this.#whole(b));
		const from = whole.length > 0 ? whole : open;
		const covered = from.map((b) => this.#marks.count(b, (mark) => covers(ask, b, mark)));
		return from[covered.indexOf(Math.min(...covered))];
	}

	/** The names of `asks` that are drawn, and where: at most `budget`, in the order asked. */
	place(asks: readonly LabelAsk[], { sides, budget }: PlaceOptions): PlacedLabel[] {
		const placed: PlacedLabel[] = [];
		for (const [index, ask] of asks.entries()) {
			if (placed.length >= budget) break;
			const open = [ask, ...(ask.others ?? []).map(([x, y]) => ({ ...ask, x, y }))]
				.flatMap((at) => sides.map((side) => boxOn(at, side)))
				.filter((b) => this.#inView(b) && !this.#names.hits(b, (other) => overlap(b, other)));
			const box =
				open.find((b) => this.#whole(b) && !this.#marks.hits(b, (mark) => covers(ask, b, mark))) ??
				(ask.pinned ? this.#leastOver(ask, open) : undefined);
			if (!box) continue;
			this.#names.add({
				left: box.left - APART,
				top: box.top - APART,
				right: box.right + APART,
				bottom: box.bottom + APART,
			});
			placed.push({
				ask: index,
				left: box.left,
				top: box.top,
				width: box.right - box.left,
				height: box.bottom - box.top,
			});
		}
		return placed;
	}
}
