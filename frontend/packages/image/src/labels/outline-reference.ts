/**
 * A reference for what the shape renderer's outlines cover (`shapes.vertex.wgsl`, `shapes.fragment.wgsl`), computed
 * on the CPU from the same geometry, for the browser suite's pixel tests under deterministic coverage: a pixel is the
 * stroke's where its centre is within half the stroke width of an outline. A box's outline is its edges with square
 * corners; a line's and a polygon's are segments with round caps and round joins. Outlines are translucent, so a pixel
 * drawn twice reads darker than one drawn once (`strokeLayers`), and the comparison counts it (`strokeMismatch`).
 *
 * Everything here is in the canvas's own pixels, the outlines already placed on it.
 */
import type { ProposalLook } from './proposal-look.ts';

export { PROPOSAL } from './proposal-look.ts';

/** An outline on the canvas: a box (its corners' turn about its centre), or a path open or closed. */
export type ReferenceOutline =
	| { kind: 'box'; cx: number; cy: number; hw: number; hh: number; turn?: number }
	| { kind: 'path'; points: readonly number[]; closed: boolean };

/** A pixel's verdict: outside every stroke, inside one, or too near a stroke's edge for a renderer's rounding to be
 *  held to (`EDGE_SLACK`). */
export const OUTSIDE = 0;
export const INSIDE = 1;
export const EDGE = 2;

/** The verdicts of what edges the strokes: `outer`, the strokes' reference as wide as their casing reaches, less
 *  `strokes`, the strokes' own. */
export const referenceCasing = (outer: Uint8Array, strokes: Uint8Array): Uint8Array =>
	outer.map((v, i) =>
		v === EDGE || strokes[i] === EDGE ? EDGE : strokes[i] === INSIDE ? OUTSIDE : v,
	);

/** How near a stroke's edge, in pixels, a pixel centre may lie and be counted either way: the GPU computes in 32-bit
 *  floats through a view transform, so a centre exactly on the edge may land on either side of it. */
const EDGE_SLACK = 0.02;

/** Distance from `(px, py)` to the segment `(ax, ay)`–`(bx, by)`. */
function toSegment(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
	const dx = bx - ax;
	const dy = by - ay;
	const length2 = dx * dx + dy * dy;
	const t = length2 > 0 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / length2)) : 0;
	return Math.hypot(px - (ax + dx * t), py - (ay + dy * t));
}

/** Distance from `(px, py)` to `outline`'s line (not its stroke): for a box, to its edges, inside or out. */
function outlineDistance(outline: ReferenceOutline, px: number, py: number): number {
	if (outline.kind === 'box') {
		const turn = outline.turn ?? 0;
		const c = Math.cos(turn);
		const s = Math.sin(turn);
		const dx = px - outline.cx;
		const dy = py - outline.cy;
		const u = Math.abs(dx * c + dy * s) - outline.hw;
		const v = Math.abs(-dx * s + dy * c) - outline.hh;
		const outside = Math.hypot(Math.max(u, 0), Math.max(v, 0));
		return Math.abs(outside + Math.min(Math.max(u, v), 0));
	}
	const { points, closed } = outline;
	const n = points.length >> 1;
	let best = Number.POSITIVE_INFINITY;
	const last = closed ? n : n - 1;
	for (let k = 0; k < last; k += 1) {
		const j = (k + 1) % n;
		best = Math.min(
			best,
			toSegment(px, py, points[2 * k]!, points[2 * k + 1]!, points[2 * j]!, points[2 * j + 1]!),
		);
	}
	return best;
}

/**
 * The verdict for each pixel of a `width` × `height` region whose top left pixel is `(left, top)` on the canvas, row
 * by row: inside the stroke of any of `outlines` when its centre is within `halfWidth` of one, outside past it, and an
 * edge within `EDGE_SLACK` of it.
 */
export function referenceStrokes(
	outlines: readonly ReferenceOutline[],
	halfWidth: number,
	region: { left: number; top: number; width: number; height: number },
): Uint8Array {
	const out = new Uint8Array(region.width * region.height);
	for (let y = 0; y < region.height; y += 1)
		for (let x = 0; x < region.width; x += 1) {
			const px = region.left + x + 0.5;
			const py = region.top + y + 0.5;
			let nearest = Number.POSITIVE_INFINITY;
			for (const outline of outlines) nearest = Math.min(nearest, outlineDistance(outline, px, py));
			const margin = halfWidth - nearest;
			out[y * region.width + x] =
				Math.abs(margin) <= EDGE_SLACK ? EDGE : margin > 0 ? INSIDE : OUTSIDE;
		}
	return out;
}

/** A pixel of what edges a stroke (`strokeLayers`). */
export const CASING = -1;

/** An RGB colour, each channel 0 to 255. */
export type Rgb = readonly [number, number, number];

/**
 * How many layers of a translucent stroke of alpha `alpha` each pixel of `read` shows over `background`: 0, 1, or 2 for
 * two or more, whichever colour it is nearest. `single` is one layer's colour over the background, as read, from which
 * two layers' colour is made. A fill of a few percent under a stroke stays nearest its layer count. `casing` is what
 * edges the stroke over the background, as read: a pixel nearest to it is `CASING`.
 */
export function strokeLayers(
	read: readonly Rgb[],
	background: Rgb,
	single: Rgb,
	alpha: number,
	casing?: Rgb,
): number[] {
	const stroke = single.map((v, k) => (v - (1 - alpha) * background[k]!) / alpha);
	const twice = single.map((v, k) => alpha * stroke[k]! + (1 - alpha) * v);
	const away = (rgb: Rgb, to: readonly number[]) =>
		rgb.reduce((sum, v, k) => sum + Math.abs(v - to[k]!), 0);
	return read.map((rgb) => {
		const d = [away(rgb, background), away(rgb, single), away(rgb, twice)];
		if (casing !== undefined && away(rgb, casing) < Math.min(...d)) return CASING;
		return d.indexOf(Math.min(...d));
	});
}

/** Where a drawn region disagrees with the reference, from how many layers of stroke each pixel shows (`strokeLayers`):
 *  the pixels the reference puts in a stroke that were not drawn, those drawn that it puts outside, and those drawn
 *  more than once, each as `[x, y]` in the region. An edge pixel is never counted missing or extra. */
export function strokeMismatch(
	reference: Uint8Array,
	layers: ArrayLike<number>,
	width: number,
): { missing: [number, number][]; extra: [number, number][]; twice: [number, number][] } {
	if (layers.length !== reference.length)
		throw new TypeError(`${layers.length} pixels read for a reference of ${reference.length}`);
	const missing: [number, number][] = [];
	const extra: [number, number][] = [];
	const twice: [number, number][] = [];
	for (let i = 0; i < reference.length; i += 1) {
		const want = reference[i];
		const drawn = layers[i]!;
		const at: [number, number] = [i % width, Math.floor(i / width)];
		if (drawn > 1) twice.push(at);
		if (want === EDGE) continue;
		if (want === INSIDE && drawn === 0) missing.push(at);
		else if (want === OUTSIDE && drawn > 0) extra.push(at);
	}
	return { missing, extra, twice };
}

/**
 * The pixels across a proposal's outline as the shape renderer draws them feathered (`shapes.fragment.wgsl`, the
 * coverage of `shapes-coverage.wgsl`), its edge `offset` device pixels into the first, over `background`: each pixel
 * the outline's colour (alpha 1) over the halo over the background, blended as the canvas blends, in its encoded
 * values. `rgb` is the row's own colour; colours are 0 to 255.
 */
export function proposalCrossSection(
	look: ProposalLook,
	{ strokePx, dpr, offset }: { strokePx: number; dpr: number; offset: number },
	rgb: Rgb,
	background: Rgb,
): Rgb[] {
	const halfWidth = Math.max(strokePx * 0.5 * dpr * look.width, look.minDevicePx * 0.5);
	const halo = Math.max(look.haloPx * dpr, look.haloMinDevicePx);
	const colour = rgb.map((v) => v + (255 - v) * look.light);
	const coverage = (inside: number) => Math.min(1, Math.max(0, inside + 0.5));
	const reach = Math.ceil(halfWidth + halo) + 2;
	const out: Rgb[] = [];
	for (let i = -reach; i <= reach; i += 1) {
		const distance = Math.abs(i + 0.5 - offset);
		const stroke = coverage(halfWidth - distance);
		const ring = coverage(halfWidth + halo - distance);
		const h = Math.max(ring - stroke, 0) * look.halo[3];
		const edge = stroke + h;
		out.push(
			colour.map((c, k) => c * stroke + look.halo[k]! * 255 * h + background[k]! * (1 - edge)) as [
				number,
				number,
				number,
			],
		);
	}
	return out;
}

/** WCAG's contrast ratio between two colours of 0 to 255, sRGB-encoded. */
export function contrast(a: Rgb, b: Rgb): number {
	const luminance = (rgb: Rgb) => {
		const [r, g, bl] = rgb.map((v) => {
			const c = v / 255;
			return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
		});
		return 0.2126 * r! + 0.7152 * g! + 0.0722 * bl!;
	};
	const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
	return (hi! + 0.05) / (lo! + 0.05);
}
