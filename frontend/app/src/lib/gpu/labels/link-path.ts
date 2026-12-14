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

/** The records of `links`, each from its line (`linkPath`); `extent` answers a row's box where it is drawn now, or
 *  null where it is not drawn, and a link to a row not drawn is not drawn. */
export function packLinks(
	links: readonly LinkEdge[],
	extent: (row: number) => Extent | null,
): Packed {
	const lines: [number, number, number, number][] = [];
	for (const { from, to } of links) {
		const a = extent(from);
		const b = a && extent(to);
		const line = b && linkPath(a, b);
		if (line) lines.push(line);
	}
	const words = new Uint32Array(lines.length * PRIM_WORDS);
	const floats = new Float32Array(words.buffer);
	lines.forEach((line, k) => {
		floats.set(line, k * PRIM_WORDS);
		words[k * PRIM_WORDS + 6] = PRIM_LINK;
	});
	return { words, floats, count: lines.length, rows: new Uint32Array(0) };
}
