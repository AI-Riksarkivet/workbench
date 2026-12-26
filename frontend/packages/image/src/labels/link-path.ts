/**
 * Links between two shapes, a relation's canvas half (`docs/design/renderer.md` §2.4): a line from the centre of one
 * shape's box to the centre of the other's, with an arrowhead at the second, drawn by the shape renderer from one record
 * each (`PRIM_LINK`, `shapes.fragment.wgsl`). The arrowhead and the line's width are in screen pixels, so the head is
 * turned along the line as the screen shows it.
 */
import { PRIM_LINK, PRIM_WORDS, type Packed } from './scene.ts';

/** One link to draw, by row index: from the key's row to the value's. */
export interface LinkEdge {
	from: number;
	to: number;
}

/** A shape's box, in image units. */
interface Extent {
	x: number;
	y: number;
	w: number;
	h: number;
}

/**
 * The line a link is drawn along: from the centre of `from` to the centre of `to`, its arrowhead at `to`. Null for two
 * centres less than an image unit apart, which point nowhere: a link between shapes in one place is not drawn.
 */
export function linkPath(from: Extent, to: Extent): [number, number, number, number] | null {
	const ax = from.x + from.w / 2;
	const ay = from.y + from.h / 2;
	const bx = to.x + to.w / 2;
	const by = to.y + to.h / 2;
	return Math.hypot(bx - ax, by - ay) < 1 ? null : [ax, ay, bx, by];
}

/** The records of `links`, and where each link's record is among them (`slots`, -1 for a link not drawn). */
export interface PackedLinks extends Packed {
	readonly slots: Int32Array;
}

/** The records of `links`, each from its line (`linkPath`); `extent` answers a row's box where it is drawn now, or
 *  null where it is not drawn, and a link to a row not drawn is not drawn. */
export function packLinks(
	links: readonly LinkEdge[],
	extent: (row: number) => Extent | null,
): PackedLinks {
	const lines: [number, number, number, number][] = [];
	const slots = new Int32Array(links.length).fill(-1);
	links.forEach(({ from, to }, k) => {
		const a = extent(from);
		const b = a && extent(to);
		const line = b && linkPath(a, b);
		if (!line) return;
		slots[k] = lines.length;
		lines.push(line);
	});
	const words = new Uint32Array(lines.length * PRIM_WORDS);
	const floats = new Float32Array(words.buffer);
	lines.forEach((line, k) => {
		floats.set(line, k * PRIM_WORDS);
		words[k * PRIM_WORDS + 6] = PRIM_LINK;
	});
	return { words, floats, count: lines.length, rows: new Uint32Array(0), slots };
}

/**
 * The records of `packed` with the lines of the links at `moved` (indices into `links`) drawn anew, every other record
 * copied as it was: what a drag of one shape changes, without asking every other link's ends where they are. Null when
 * a moved link would join or leave the drawn ones (its ends not drawn, or brought within an image unit), which only a
 * whole `packLinks` places.
 */
export function movedLinks(
	packed: PackedLinks,
	links: readonly LinkEdge[],
	moved: readonly number[],
	extent: (row: number) => Extent | null,
): PackedLinks | null {
	const words = packed.words.slice();
	const floats = new Float32Array(words.buffer);
	for (const k of moved) {
		const link = links[k];
		const slot = packed.slots[k];
		if (link === undefined || slot === undefined || slot < 0) return null;
		const a = extent(link.from);
		const b = a && extent(link.to);
		const line = b && linkPath(a, b);
		if (!line) return null;
		floats.set(line, slot * PRIM_WORDS);
	}
	return { words, floats, count: packed.count, rows: packed.rows, slots: packed.slots };
}
