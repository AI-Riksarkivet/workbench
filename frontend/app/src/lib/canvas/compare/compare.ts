/**
 * Two versions of one item's annotations, side by side: which shape of one is which shape of the other, and how they
 * differ. A version is the rows of one annotator's task (a consensus item's replicas), or a model's proposals beside a
 * person's shapes on the same item. Pure, so the matching rules are pinned without a canvas.
 *
 * Shapes are matched within their kind: boxes by how much they overlap, polygons by the area they share, masks by the
 * pixels they share, keypoints by how near they are against the picture's size, a recording's regions by how much
 * their stretches of time overlap, text spans by how much their characters overlap within the same text, whole-item
 * choices by their class. Each shape is matched at most once, best overlap first, and only at an overlap
 * of at least {@link MATCH}: below it they are two shapes, one in each version.
 */
import { Bands, crossingLevels, edgesOf, levelsOf, type Edge } from '#lib/gpu/labels/even-odd.ts';

/** A mask's pixels: `covered[row * cols + col]` is 1 where the mask covers. */
export interface MaskBits {
	cols: number;
	rows: number;
	covered: Uint8Array;
}

/** The picture's size, in the units of the shapes. */
export interface Frame {
	width: number;
	height: number;
}

/** What the comparison reads of a shape. */
export interface CompareShape {
	/** The row's index in its own version's table. */
	index: number;
	id: string;
	shape: string;
	label: string;
	/** A region of the picture: its bounding box. */
	box: { x: number; y: number; w: number; h: number } | null;
	/** A polygon's outline, flat `x, y` pairs in the picture's units. */
	outline: readonly number[] | null;
	/** A mask's decoded pixels, laid over its box; null until its picture is decoded. */
	mask: MaskBits | null;
	/** A region of time, in seconds. */
	time: { start: number; end: number } | null;
	/** A text span: the text it ranges into and its characters. */
	span: { text: string; start: number; end: number } | null;
}

/** How a pair stands: alike, the same shape differing (place or class), or a shape only one version has. */
export type DiffKind = 'same' | 'changed' | 'mine' | 'theirs';

export interface DiffEntry {
	kind: DiffKind;
	mine: CompareShape | null;
	theirs: CompareShape | null;
	/** How much the pair overlaps, 0 to 1; 0 for a shape with no partner. */
	overlap: number;
}

/** The overlap at which two shapes are one shape placed differently. */
const MATCH = 0.5;
/** The overlap at which a matched pair with one class is alike. */
const SAME = 0.9;

/** How far apart two keypoints score 0, as a share of the picture's longer side: they pair within half of it (1 %,
 *  30 px of a 3000 px scan) and are alike within a tenth (0.2 %, 6 px, about the marker a keypoint is drawn with). */
const POINT_REACH = 0.02;
/** The most cells a side of the grid two masks are compared on has. */
const MASK_GRID = 512;

type Family = 'box' | 'polygon' | 'mask' | 'point' | 'time' | 'span' | 'tag';

function familyOf(s: CompareShape): Family | null {
	if (s.shape === 'tag') return 'tag';
	if (s.span) return 'span';
	if (s.shape === 'segment' && s.time) return 'time';
	if (s.shape === 'keypoint' && s.box) return 'point';
	if (s.shape === 'polygon' && s.box && s.outline && s.outline.length >= 6) return 'polygon';
	if (s.shape === 'mask' && s.box) return 'mask';
	if (s.box) return 'box';
	return null;
}

function ranges(a0: number, a1: number, b0: number, b1: number): number {
	const inter = Math.max(0, Math.min(a1, b1) - Math.max(a0, b0));
	const union = Math.max(a1, b1) - Math.min(a0, b0);
	return union > 0 ? inter / union : a0 === b0 && a1 === b1 ? 1 : 0;
}

type Box = NonNullable<CompareShape['box']>;

function boxes(a: Box, b: Box): number {
	const ix = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x));
	const iy = Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
	const inter = ix * iy;
	const union = a.w * a.h + b.w * b.h - inter;
	return union > 0 ? inter / union : 0;
}

/** The length of the outline's inside across a band, at the band's middle: from its first edge to its second, from its
 *  third to its fourth, and so on. */
function lengthOf({ at, count }: Bands): number {
	let total = 0;
	for (let i = 0; i < count; i += 2) total += at[i + 1]! - at[i]!;
	return total;
}

/** The length the insides of two outlines share across a band. */
function shared(a: Bands, b: Bands): number {
	let total = 0;
	for (let i = 0, j = 0; i < a.count && j < b.count;) {
		const endA = a.at[i + 1]!;
		const endB = b.at[j + 1]!;
		total += Math.max(0, Math.min(endA, endB) - Math.max(a.at[i]!, b.at[j]!));
		if (endA < endB) i += 2;
		else j += 2;
	}
	return total;
}

/**
 * The area inside one outline, or shared by two, over level bands: exact for any outline (concave or crossing itself)
 * when `levels` holds every corner and every height at which two edges cross, since within a band no edge then crosses
 * another and each area is a sum of trapezoids, the band's height times the width at its middle. No clipping library:
 * the comparison needs the areas, never the intersection's outline.
 */
function bandArea(
	a: readonly Edge[],
	b: readonly Edge[] | null,
	levels: ArrayLike<number>,
): number {
	const bandsA = new Bands(a);
	const bandsB = b === null ? null : new Bands(b);
	let area = 0;
	for (let k = 0; k + 1 < levels.length; k += 1) {
		const from = levels[k]!;
		const to = levels[k + 1]!;
		if (to <= from) continue;
		bandsA.enter(from, to);
		bandsB?.enter(from, to);
		area += (to - from) * (bandsB === null ? lengthOf(bandsA) : shared(bandsA, bandsB));
	}
	return area;
}

/** What is worked out of an outline once, for as long as it lives: its edges, the heights of its corners and of the
 *  points it crosses itself, in order, and its own area. */
interface Outline {
	edges: Edge[];
	levels: Float64Array;
	area: number;
}

const outlines = new WeakMap<readonly number[], Outline>();

function outlineOf(outline: readonly number[]): Outline {
	let known = outlines.get(outline);
	if (!known) {
		const edges = edgesOf(outline);
		const levels = levelsOf(edges);
		outlines.set(outline, (known = { edges, levels, area: bandArea(edges, null, levels) }));
	}
	return known;
}

/** Two polygons' intersection over union. What they share lies within the heights both boxes span, so only the edges
 *  reaching those heights are measured against each other. */
function polygons(a: readonly number[], boxA: Box, b: readonly number[], boxB: Box): number {
	const pa = outlineOf(a);
	const pb = outlineOf(b);
	const lo = Math.max(boxA.y, boxB.y);
	const hi = Math.min(boxA.y + boxA.h, boxB.y + boxB.h);
	let inter = 0;
	if (hi > lo) {
		const reaching = (edges: readonly Edge[]) => edges.filter((e) => e[3] > lo && e[1] < hi);
		const ea = reaching(pa.edges);
		const eb = reaching(pb.edges);
		const between = [...pa.levels, ...pb.levels, ...crossingLevels(ea, eb)].filter(
			(y) => y > lo && y < hi,
		);
		inter = bandArea(ea, eb, [lo, ...between.sort((p, q) => p - q), hi]);
	}
	const union = pa.area + pb.area - inter;
	return union > 0 ? inter / union : 0;
}

/** Whether the mask laid over `box` covers the point. */
function covers(bits: MaskBits, box: Box, x: number, y: number): boolean {
	if (box.w <= 0 || box.h <= 0) return false;
	const col = Math.floor(((x - box.x) / box.w) * bits.cols);
	const row = Math.floor(((y - box.y) / box.h) * bits.rows);
	if (col < 0 || row < 0 || col >= bits.cols || row >= bits.rows) return false;
	return bits.covered[row * bits.cols + col] === 1;
}

/**
 * Two masks' intersection over union, counted at the centres of a grid over the box that holds both. A cell is the
 * smaller of the two masks' pixels, so each pixel of either is counted, up to {@link MASK_GRID} cells a side.
 */
function masks(a: MaskBits, boxA: Box, b: MaskBits, boxB: Box): number {
	const x0 = Math.min(boxA.x, boxB.x);
	const y0 = Math.min(boxA.y, boxB.y);
	const w = Math.max(boxA.x + boxA.w, boxB.x + boxB.w) - x0;
	const h = Math.max(boxA.y + boxA.h, boxB.y + boxB.h) - y0;
	if (w <= 0 || h <= 0 || a.cols <= 0 || b.cols <= 0 || a.rows <= 0 || b.rows <= 0) return 0;
	const cellW = Math.min(boxA.w / a.cols, boxB.w / b.cols);
	const cellH = Math.min(boxA.h / a.rows, boxB.h / b.rows);
	const cols = Math.min(MASK_GRID, Math.max(1, Math.round(w / cellW)));
	const rows = Math.min(MASK_GRID, Math.max(1, Math.round(h / cellH)));
	let inter = 0;
	let union = 0;
	for (let r = 0; r < rows; r += 1) {
		const y = y0 + ((r + 0.5) / rows) * h;
		for (let c = 0; c < cols; c += 1) {
			const x = x0 + ((c + 0.5) / cols) * w;
			const inA = covers(a, boxA, x, y);
			const inB = covers(b, boxB, x, y);
			if (inA && inB) inter += 1;
			if (inA || inB) union += 1;
		}
	}
	return union > 0 ? inter / union : 0;
}

/** How near two keypoints are: 1 at one place, 0 from {@link POINT_REACH} of the picture's longer side apart. Where the
 *  picture's size is not known, only keypoints at one place are near. */
function points(a: Box, b: Box, frame: Frame | null): number {
	const distance = Math.hypot(a.x - b.x, a.y - b.y);
	const reach = frame ? POINT_REACH * Math.max(frame.width, frame.height) : 0;
	if (reach <= 0) return distance === 0 ? 1 : 0;
	return Math.max(0, 1 - distance / reach);
}

/**
 * What was measured already, by the two outlines (or the two masks' pixels, with where they lay) themselves: the
 * comparison is made again on every edit of the item, and an edit to one shape measures no other pair again. A caller
 * that hands the same array for an unchanged outline is what makes it hold. Measured 2026-12-07: 30 polygons of 400
 * points against 30 a little aside took about half a second each time without it.
 */
const measuredOutlines = new WeakMap<readonly number[], WeakMap<readonly number[], number>>();
const measuredMasks = new WeakMap<MaskBits, WeakMap<MaskBits, { at: string; overlap: number }>>();

/** How much two shapes of one kind overlap (intersection over union; nearness for keypoints), 0 to 1. */
function overlap(a: CompareShape, b: CompareShape, frame: Frame | null): number {
	const family = familyOf(a);
	if (family === null || family !== familyOf(b)) return 0;
	if (family === 'tag') return a.label === b.label ? 1 : 0;
	if (family === 'time' && a.time && b.time)
		return ranges(a.time.start, a.time.end, b.time.start, b.time.end);
	if (family === 'span' && a.span && b.span)
		return a.span.text === b.span.text
			? ranges(a.span.start, a.span.end, b.span.start, b.span.end)
			: 0;
	if (!a.box || !b.box) return 0;
	if (family === 'point') return points(a.box, b.box, frame);
	const boxed = boxes(a.box, b.box);
	// Shapes whose boxes share nothing share nothing: neither outline nor pixels are measured for them.
	if (boxed === 0) return 0;
	if (family === 'polygon' && a.outline && b.outline) {
		const known = measuredOutlines.get(a.outline)?.get(b.outline);
		if (known !== undefined) return known;
		const measured = polygons(a.outline, a.box, b.outline, b.box);
		let row = measuredOutlines.get(a.outline);
		if (!row) measuredOutlines.set(a.outline, (row = new WeakMap()));
		row.set(b.outline, measured);
		return measured;
	}
	// A mask whose picture is not decoded yet is compared by its box.
	if (family === 'mask' && a.mask && b.mask) {
		const at = `${a.box.x},${a.box.y},${a.box.w},${a.box.h},${b.box.x},${b.box.y},${b.box.w},${b.box.h}`;
		const known = measuredMasks.get(a.mask)?.get(b.mask);
		if (known?.at === at) return known.overlap;
		const measured = masks(a.mask, a.box, b.mask, b.box);
		let row = measuredMasks.get(a.mask);
		if (!row) measuredMasks.set(a.mask, (row = new WeakMap()));
		row.set(b.mask, { at, overlap: measured });
		return measured;
	}
	return boxed;
}

/** Every shape of both versions, paired where they match, in the order of `mine` then the shapes only `theirs` has.
 *  `frame` is the picture's size, which says how near two keypoints are. */
export function diffVersions(
	mine: readonly CompareShape[],
	theirs: readonly CompareShape[],
	frame: Frame | null = null,
): DiffEntry[] {
	const candidates: { m: number; t: number; o: number }[] = [];
	mine.forEach((a, m) =>
		theirs.forEach((b, t) => {
			const o = overlap(a, b, frame);
			if (o >= MATCH) candidates.push({ m, t, o });
		}),
	);
	candidates.sort((x, y) => y.o - x.o || x.m - y.m || x.t - y.t);
	const pairOfMine = new Map<number, { t: number; o: number }>();
	const takenTheirs = new Set<number>();
	for (const c of candidates) {
		if (pairOfMine.has(c.m) || takenTheirs.has(c.t)) continue;
		pairOfMine.set(c.m, { t: c.t, o: c.o });
		takenTheirs.add(c.t);
	}
	const out: DiffEntry[] = mine.map((a, m) => {
		const pair = pairOfMine.get(m);
		const b = pair ? (theirs[pair.t] ?? null) : null;
		if (!pair || !b) return { kind: 'mine', mine: a, theirs: null, overlap: 0 };
		const kind: DiffKind = a.label === b.label && pair.o >= SAME ? 'same' : 'changed';
		return { kind, mine: a, theirs: b, overlap: pair.o };
	});
	theirs.forEach((b, t) => {
		if (!takenTheirs.has(t)) out.push({ kind: 'theirs', mine: null, theirs: b, overlap: 0 });
	});
	return out;
}
