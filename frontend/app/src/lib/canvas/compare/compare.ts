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

/** An outline's edges as `[x0, y0, x1, y1]` with `y0 < y1`; a level edge bounds no area and is left out. */
function edgesOf(outline: readonly number[]): Edge[] {
	const edges: Edge[] = [];
	const n = outline.length >> 1;
	for (let i = 0; i < n; i += 1) {
		const j = (i + 1) % n;
		const x0 = outline[2 * i]!;
		const y0 = outline[2 * i + 1]!;
		const x1 = outline[2 * j]!;
		const y1 = outline[2 * j + 1]!;
		if (y0 < y1) edges.push([x0, y0, x1, y1]);
		else if (y1 < y0) edges.push([x1, y1, x0, y0]);
	}
	return edges;
}

/** Where a level line at `y` enters and leaves the outline (even-odd, as it is drawn), in order. */
function crossings(edges: readonly Edge[], y: number): number[] {
	const xs: number[] = [];
	for (const [x0, y0, x1, y1] of edges)
		if (y0 < y && y < y1) xs.push(x0 + ((y - y0) / (y1 - y0)) * (x1 - x0));
	return xs.sort((p, q) => p - q);
}

/** The length two sets of stretches (`[in, out, in, out, ...]`) share. */
function shared(a: readonly number[], b: readonly number[]): number {
	let total = 0;
	for (let i = 0; i + 1 < a.length; i += 2)
		for (let j = 0; j + 1 < b.length; j += 2)
			total += Math.max(0, Math.min(a[i + 1]!, b[j + 1]!) - Math.max(a[i]!, b[j]!));
	return total;
}

const lengthOf = (xs: readonly number[]): number => {
	let total = 0;
	for (let i = 0; i + 1 < xs.length; i += 2) total += xs[i + 1]! - xs[i]!;
	return total;
};

type Edge = [number, number, number, number];

/** The heights at which an edge of `p` crosses an edge of `q` (each pair once where the two are one outline). */
function crossingLevels(p: readonly Edge[], q: readonly Edge[]): number[] {
	const levels: number[] = [];
	const own = p === q;
	for (let i = 0; i < p.length; i += 1) {
		const e = p[i]!;
		const ax = e[0];
		const ay = e[1];
		const bx = e[2];
		const by = e[3];
		for (let j = own ? i + 1 : 0; j < q.length; j += 1) {
			const f = q[j]!;
			const cx = f[0];
			const cy = f[1];
			const dx = f[2];
			const dy = f[3];
			// Edges run upward (`edgesOf`), so two that share no height, or no width, cannot cross.
			if (by <= cy || dy <= ay) continue;
			if (Math.max(ax, bx) <= Math.min(cx, dx) || Math.max(cx, dx) <= Math.min(ax, bx)) continue;
			const den = (bx - ax) * (dy - cy) - (by - ay) * (dx - cx);
			if (den === 0) continue;
			const t = ((cx - ax) * (dy - cy) - (cy - ay) * (dx - cx)) / den;
			const u = ((cx - ax) * (by - ay) - (cy - ay) * (bx - ax)) / den;
			if (t > 0 && t < 1 && u > 0 && u < 1) levels.push(ay + t * (by - ay));
		}
	}
	return levels;
}

/**
 * The area inside one outline, or shared by two, over level bands: exact for any outline (concave or crossing itself,
 * filled even-odd) when `levels` holds every corner and every height at which two edges cross, since within a band no
 * edge then crosses another and each area is a sum of trapezoids, the band's height times the width at its middle. No
 * clipping library: the comparison needs the areas, never the intersection's outline.
 */
function bandArea(
	a: readonly Edge[],
	b: readonly Edge[] | null,
	levels: readonly number[],
): number {
	// The bands are walked upward with the edges each one meets: an edge joins at its lower end and leaves at its upper.
	const walk = (edges: readonly Edge[]) => {
		const waiting = edges.toSorted((p, q) => p[1] - q[1]);
		let next = 0;
		let meeting: Edge[] = [];
		return (from: number): Edge[] => {
			meeting = meeting.filter((e) => e[3] > from);
			while (next < waiting.length && waiting[next]![1] <= from) {
				if (waiting[next]![3] > from) meeting.push(waiting[next]!);
				next += 1;
			}
			return meeting;
		};
	};
	const walkA = walk(a);
	const walkB = b === null ? null : walk(b);
	let area = 0;
	for (let k = 0; k + 1 < levels.length; k += 1) {
		const from = levels[k]!;
		const height = levels[k + 1]! - from;
		if (height <= 0) continue;
		const middle = from + height / 2;
		const xa = crossings(walkA(from), middle);
		area += height * (walkB === null ? lengthOf(xa) : shared(xa, crossings(walkB(from), middle)));
	}
	return area;
}

/** What is worked out of an outline once, for as long as it lives: its edges, the heights of its corners and of the
 *  points it crosses itself, in order, and its own area. */
interface Outline {
	edges: Edge[];
	levels: number[];
	area: number;
}

const outlines = new WeakMap<readonly number[], Outline>();

function outlineOf(outline: readonly number[]): Outline {
	let known = outlines.get(outline);
	if (!known) {
		const edges = edgesOf(outline);
		const levels = [...edges.flatMap((e) => [e[1], e[3]]), ...crossingLevels(edges, edges)].sort(
			(p, q) => p - q,
		);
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
