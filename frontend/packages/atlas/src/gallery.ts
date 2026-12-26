/** The tiles of a gallery in view, the pure part: how many stand in a row, and which rows are drawn,
 *  and the links of their pictures. */
import type { Picture, PictureLink } from './atlas-thumb-loader.ts';

/** A tile's least width, the space between tiles and round them, CSS px. */
export const TILE = { width: 132, gap: 8 } as const;

/** The most a scrolled element is high, CSS px: Chromium draws nothing past 33,554,428. */
const MOST_HIGH = 30_000_000;

export interface Layout {
	across: number;
	/** How many of the items are laid out: all, but for more than a scrolled element can be high enough for. */
	count: number;
	/** The height of a row, the space under it counted, and of them all. */
	row: number;
	height: number;
}

export function layoutOf(items: number, width: number, tileHeight: number): Layout {
	const across = Math.max(1, Math.floor((width - TILE.gap) / (TILE.width + TILE.gap)));
	const row = tileHeight + TILE.gap;
	const count = Math.min(items, Math.floor(MOST_HIGH / row) * across);
	return { across, count, row, height: Math.ceil(count / across) * row + TILE.gap };
}

/** The items to draw, `[from, to)`: the rows in view and one more each way. */
export function shownOf(layout: Layout, top: number, height: number): [number, number] {
	const first = Math.max(0, Math.floor(top / layout.row) - 1);
	const last = Math.ceil((top + height) / layout.row) + 1;
	return [
		Math.min(layout.count, first * layout.across),
		Math.min(layout.count, last * layout.across),
	];
}

/** Where a key takes the item `at`; null for a key that moves nothing. */
export function moved(key: string, at: number, layout: Layout, page: number): number | null {
	const rows = Math.max(1, Math.floor(page / layout.row)) * layout.across;
	const by: Record<string, number> = {
		ArrowRight: 1,
		ArrowLeft: -1,
		ArrowDown: layout.across,
		ArrowUp: -layout.across,
		PageDown: rows,
		PageUp: -rows,
		Home: -layout.count,
		End: layout.count,
	};
	const step = by[key];
	return step === undefined ? null : Math.max(0, Math.min(layout.count - 1, at + step));
}

/** The links of the pictures in view, one ask a picture however many tiles show it. One that left the view is asked for
 *  again when it comes back, so what is worth holding is the app's to hold, and a picture that failed has another try. */
export class Links {
	readonly #held = new Map<string, Promise<PictureLink>>();

	of(picture: Picture): Promise<PictureLink> {
		let link = this.#held.get(picture.key);
		if (link === undefined) {
			link = picture.sign().catch((error: unknown) => ({ url: null, detail: String(error) }));
			this.#held.set(picture.key, link);
		}
		return link;
	}

	/** Let go of every link but those of `keys`, the pictures in view. */
	keep(keys: readonly (string | undefined)[]): void {
		const shown = new Set(keys);
		for (const key of this.#held.keys()) if (!shown.has(key)) this.#held.delete(key);
	}
}
