/**
 * The atlas's thumbnails, the pure part (#45): which picture a point is drawn with, which points get one, and which
 * pictures stay in the GPU's tiles. The renderer (`atlas-thumb-layer.ts`) and the loader (`atlas-thumb-loader.ts`)
 * act on what these answer; nothing here touches the DOM, the network or the GPU.
 *
 * NO OVERLAP BY CONSTRUCTION. The view is cut into square cells anchored in DATA space, their side a power of two
 * chosen so a cell is between {@link CELL_PX} and twice that on screen. Each cell draws at most one picture, centred in
 * it and smaller than it, so two pictures never overlap at any camera: a pan moves the cells with the points, and a
 * zoom changes which cells there are only when it crosses a power of two. The picture a cell draws is its
 * representative's, chosen by a rule that ignores the camera (the cell's point nearest its centre, a point that is
 * not dimmed before one that is), so it does not flicker as the camera moves a pixel; the cell says how many points
 * it stands for, and zooming in splits it into four.
 *
 * TWO PLACEMENTS, ONE LAYOUT. The reader chooses where a cell's picture is drawn ({@link ThumbPlacement}): on the
 * grid, at its cell's centre, as above; or at its points, at its representative's own position, so the pictures follow
 * the shape of the data, where one that would overlap another is taken into that one's count instead of drawn. Which
 * cells may draw a picture, and with which point's, is the same in both ({@link declutter}); only {@link placeCells}
 * reads the placement.
 */
import type { AtlasPoints } from '@workbench/explorer-api';
import type { MediaItem } from '#lib/api/media-links.svelte.ts';
import { asSentence } from '#lib/words.ts';
import type { SpatialGrid } from './atlas-grid.ts';

/** A cell's smallest side on screen, in css px: a picture this size still shows what a frame is of. */
export const CELL_PX = 72;
/** A picture's tile, in texels: a cell is drawn from `CELL_PX` to twice that in css px, so on a screen of two device px
 *  to a css px 128 texels are spread over 144 to 288, enough to tell a picture by while a tile stays 64 KiB. */
export const TILE_PX = 128;
/** How many pictures the GPU holds: WebGPU's guaranteed `maxTextureArrayLayers` (256), so one texture array holds
 *  them on any adapter. 256 × 128 × 128 × 4 bytes = 16 MiB, whatever the dataset's size. */
export const TILE_CAP = 256;
/** The GPU memory the pictures' tiles take while the switch is on, in bytes: {@link TILE_CAP} tiles of
 *  {@link TILE_PX}² RGBA texels, allocated whole when the switch goes on and released when it goes off. */
export const TILE_BYTES = TILE_CAP * TILE_PX * TILE_PX * 4;
/** The size threshold: a cell's points are large enough on screen for a picture when the cell holds at most this
 *  many. Past it one frame says little of what its cell holds, and the dots' density says more. */
const MAX_STANDS_FOR = 64;
/** Pictures downloading at once: enough to keep a connection busy, few enough that a camera moving on abandons
 *  little, and within the six connections an HTTP/1.1 origin gets. */
export const MAX_IN_FLIGHT = 6;
/** How long the camera must rest before pictures are laid out and asked for, in ms: past one wheel notch's gap, so a
 *  zoom gesture asks once, at its end. */
export const REST_MS = 150;
/** Pictures signed per signing request: few round trips for a view, and few links signed for a view the camera
 *  leaves; under the viewer's own batch cap (`MAX_BATCH`, 200). */
export const SIGN_CHUNK = 48;
/** The share of its cell a picture covers, so neighbouring pictures keep a gap between them. */
export const FILL = 0.88;
/** How much closer than the fitted view the camera must be before any picture is drawn: at the fit and near it the
 *  reader reads the cloud's shape, which pictures would cover, and a cell there stands for hundreds of points. Four
 *  times closer shows a sixteenth of the fitted area, so a layout reads at most the points under that. */
export const ZOOM_FLOOR = 4;

/** What a dataset's points are drawn with: a chunk's frame or that frame's thumbnail, a document's thumbnail, or nothing, and why. */
export type ThumbSource =
	| { role: 'frame' | 'frame_thumbnail' | 'thumbnail' }
	| { role: null; reason: string };

/** The parts of a dataset's view the choice reads. */
export interface ThumbView {
	readonly keyFields: string[];
	readonly docKeyField: string;
	readonly hasThumbnail: boolean;
	readonly frameTileRole: 'frame' | 'frame_thumbnail';
	hasCapability(name: string): boolean;
	/** Why a part of the description its tables do not hold is not used; null where it stands, or none is made. */
	whyWithout(role: string): string | null;
}

/**
 * A point's picture is its own item's: a point that is a chunk is drawn with that chunk's frame where the dataset
 * declares frames (the frame's thumbnail where it declares those: a tile holds {@link TILE_PX} texels a side), and never with its document's thumbnail, which would repeat one picture for every chunk; a point
 * that is a document (its identity is the document key alone) is drawn with the document's thumbnail.
 */
export function thumbSource(view: ThumbView): ThumbSource {
	const pointIsDocument = view.keyFields.length === 1 && view.keyFields[0] === view.docKeyField;
	if (pointIsDocument ? view.hasThumbnail : view.hasCapability('frames'))
		return { role: pointIsDocument ? 'thumbnail' : view.frameTileRole };
	const lost = view.whyWithout(pointIsDocument ? 'document.thumbnail' : 'frames');
	if (lost !== null) return { role: null, reason: asSentence(lost) };
	if (pointIsDocument)
		return { role: null, reason: 'This dataset declares no thumbnails for its documents.' };
	return {
		role: null,
		reason: view.hasThumbnail
			? 'This dataset declares no frames for its chunks, and its documents’ thumbnails would show one picture for every chunk.'
			: 'This dataset declares no frames or thumbnails.',
	};
}

/** The signed-media item of point `i`, from what the points already carry (its document and the rest of its key), so no
 *  row is read to find it; null for a point that has not arrived, which carries neither. */
export function pointItem(
	source: ThumbSource,
	pts: Pick<AtlasPoints, 'docs' | 'doc' | 'keys'>,
	i: number,
	view: Pick<ThumbView, 'keyFields' | 'docKeyField'>,
): MediaItem | null {
	const code = pts.doc[i];
	const docId = code === undefined ? undefined : pts.docs[code];
	if (docId === undefined || source.role === null) return null;
	if (source.role === 'thumbnail') return { role: 'thumbnail', doc_id: docId };
	const keys: string[] = [];
	for (const field of view.keyFields) {
		if (field === view.docKeyField) continue;
		const value = pts.keys[field]?.[i];
		if (value === undefined || value === '' || Number.isNaN(value)) return null;
		keys.push(String(value));
	}
	return { role: source.role, doc_id: docId, keys, frame_idx: 0 };
}

/** A stable key for one item's picture, for the tiles and the loader. */
export function itemKey(item: MediaItem): string {
	return JSON.stringify(item);
}

/** A cell's side in data units: the power of two that is between `CELL_PX` and twice that on screen. `scale` is
 *  device px per data unit, `dpr` device px per css px. */
export function cellSide(scale: number, dpr: number): number {
	return 2 ** Math.ceil(Math.log2((CELL_PX * dpr) / scale));
}

export interface Rect {
	minX: number;
	minY: number;
	maxX: number;
	maxY: number;
}

/** The cells a view touches: the first cell's column and row (in units of `side` from the data origin), and how many
 *  columns and rows. A cell the view's edge cuts is one of them. */
export interface CellGrid {
	c0x: number;
	c0y: number;
	cols: number;
	rows: number;
}

export function cellGrid(view: Rect, side: number): CellGrid {
	const c0x = Math.floor(view.minX / side);
	const c0y = Math.floor(view.minY / side);
	return {
		c0x,
		c0y,
		cols: Math.floor(view.maxX / side) - c0x + 1,
		rows: Math.floor(view.maxY / side) - c0y + 1,
	};
}

/** One cell that draws a picture: its centre in data units, its representative point and how many it stands for. */
export interface ThumbCell {
	x: number;
	y: number;
	rep: number;
	count: number;
}

/** Membership state of a point, as the scatter's state buffer holds it. */
const DIMMED = 2;
const HIDDEN = 3;

/**
 * The cells of `view` (data units) whose points are large enough on screen for a picture, nearest the view's centre
 * first, at most `limit`. Only the points in the grid buckets under the view's cells are read: the scatter lays out
 * only once the camera is `ZOOM_FLOOR` times closer than the fitted view, so that is at most the points under a
 * sixteenth of the fitted area (all of them only if they all lie there). Every cell counts all its points, those just
 * outside the view too. A hidden point is in no cell.
 */
export function declutter(
	grid: SpatialGrid,
	xs: Float32Array,
	ys: Float32Array,
	state: Uint8Array,
	view: Rect,
	side: number,
	limit: number,
	maxStandsFor: number = MAX_STANDS_FOR,
): ThumbCell[] {
	if (!(side > 0) || limit <= 0) return [];
	const { c0x, c0y, cols, rows } = cellGrid(view, side);
	if (cols <= 0 || rows <= 0) return [];
	// The cells' own extent: a cell the view's edge cuts is counted whole.
	const minX = c0x * side;
	const minY = c0y * side;
	const maxX = (c0x + cols) * side;
	const maxY = (c0y + rows) * side;
	const counts = new Uint32Array(cols * rows);
	const reps = new Int32Array(cols * rows).fill(-1);
	const repRank = new Float64Array(cols * rows);
	const b0x = Math.max(0, Math.floor((minX - grid.minX) * grid.invW));
	const b1x = Math.min(grid.cols - 1, Math.floor((maxX - grid.minX) * grid.invW));
	const b0y = Math.max(0, Math.floor((minY - grid.minY) * grid.invH));
	const b1y = Math.min(grid.rows - 1, Math.floor((maxY - grid.minY) * grid.invH));
	for (let by = b0y; by <= b1y; by++) {
		for (let bx = b0x; bx <= b1x; bx++) {
			for (const i of grid.cells[by * grid.cols + bx]!) {
				const st = state[i] ?? 0;
				if (st === HIDDEN) continue;
				const px = xs[i]!;
				const py = ys[i]!;
				if (!(px >= minX && px < maxX && py >= minY && py < maxY)) continue;
				const lx = Math.floor(px / side) - c0x;
				const ly = Math.floor(py / side) - c0y;
				if (lx < 0 || ly < 0 || lx >= cols || ly >= rows) continue;
				const cell = ly * cols + lx;
				counts[cell]! += 1;
				const dx = px - (lx + c0x + 0.5) * side;
				const dy = py - (ly + c0y + 0.5) * side;
				// A point not dimmed outranks every dimmed one; then the nearest the centre, then the lowest index.
				const rank = (st === DIMMED ? 4 * side * side : 0) + dx * dx + dy * dy;
				const held = reps[cell]!;
				if (held < 0 || rank < repRank[cell]! || (rank === repRank[cell]! && i < held)) {
					reps[cell] = i;
					repRank[cell] = rank;
				}
			}
		}
	}
	const cx = (view.minX + view.maxX) / 2;
	const cy = (view.minY + view.maxY) / 2;
	const out: (ThumbCell & { d: number })[] = [];
	for (let ly = 0; ly < rows; ly++) {
		for (let lx = 0; lx < cols; lx++) {
			const cell = ly * cols + lx;
			const count = counts[cell]!;
			if (count === 0 || count > maxStandsFor) continue;
			const x = (lx + c0x + 0.5) * side;
			const y = (ly + c0y + 0.5) * side;
			out.push({ x, y, rep: reps[cell]!, count, d: (x - cx) ** 2 + (y - cy) ** 2 });
		}
	}
	out.sort((a, b) => a.d - b.d || a.rep - b.rep);
	return out.slice(0, limit).map(({ x, y, rep, count }) => ({ x, y, rep, count }));
}

/** Where a cell's picture is drawn: at its cell's centre, or at its representative point's own position. */
export type ThumbPlacement = 'grid' | 'points';

/** The placement a link or a saved view names: anything but `points` is the grid. */
export function readPlacement(value: unknown): ThumbPlacement {
	return value === 'points' ? 'points' : 'grid';
}

/** A picture to draw: the cell whose representative it shows, the centre it is drawn at and its half side (data
 *  units), how many points it stands for, and the centres of every cell those points lie in, its own first. */
export interface PlacedCell extends ThumbCell {
	drawX: number;
	drawY: number;
	half: number;
	cells: { x: number; y: number }[];
}

/**
 * The pictures `cells` (of `side` data units) draw, in the order they are drawn. Every picture fills {@link FILL} of
 * a cell. On the grid each is at its cell's centre, so none overlap. At its points each is at its representative's own
 * position, and one that would come within a cell's side of a picture already placed draws nothing of its own: that
 * picture takes its count and its cell, so where several pictures would overlap one is drawn with the count of all the
 * points they stand for, keeping the gap the grid keeps between neighbours. Zoomed in past the next power of two the
 * cells and the pictures halve, and pictures that were taken in draw apart again.
 *
 * The pictures are placed by a rule that reads only data: a cell whose representative is not dimmed first, then the
 * larger count, then the lower point index. So the same camera always draws the same pictures, and a pan changes which
 * picture takes which only where a cell enters or leaves the view. `fits` says whether a picture placed there can be
 * drawn (on the canvas and under no overlay); one that cannot draws nothing and takes no other in.
 *
 * The order they are drawn in is by the picture's centre from the top down, then by point index.
 */
export function placeCells(
	cells: readonly ThumbCell[],
	xs: Float32Array,
	ys: Float32Array,
	state: Uint8Array,
	placement: ThumbPlacement,
	side: number,
	fits: (x: number, y: number, half: number) => boolean = () => true,
): PlacedCell[] {
	const half = (side * FILL) / 2;
	const own = (cell: ThumbCell, drawX: number, drawY: number): PlacedCell => ({
		...cell,
		drawX,
		drawY,
		half,
		cells: [{ x: cell.x, y: cell.y }],
	});
	const byDrawOrder = (a: PlacedCell, b: PlacedCell): number => a.drawY - b.drawY || a.rep - b.rep;
	if (placement === 'grid') {
		return cells
			.map((cell) => own(cell, cell.x, cell.y))
			.filter((cell) => fits(cell.drawX, cell.drawY, half))
			.sort(byDrawOrder);
	}
	const dimmed = (cell: ThumbCell): number => (state[cell.rep] === DIMMED ? 1 : 0);
	const order = [...cells].sort(
		(a, b) => dimmed(a) - dimmed(b) || b.count - a.count || a.rep - b.rep,
	);
	const placed: PlacedCell[] = [];
	for (const cell of order) {
		const drawX = xs[cell.rep] ?? cell.x;
		const drawY = ys[cell.rep] ?? cell.y;
		const into = placed.find(
			(p) => Math.abs(p.drawX - drawX) < side && Math.abs(p.drawY - drawY) < side,
		);
		if (into) {
			into.count += cell.count;
			into.cells.push({ x: cell.x, y: cell.y });
		} else if (fits(drawX, drawY, half)) {
			placed.push(own(cell, drawX, drawY));
		}
	}
	return placed.sort(byDrawOrder);
}

/** A picture as drawn: its centre and half extent in data units. */
export interface PictureBox {
	drawX: number;
	drawY: number;
	halfX: number;
	halfY: number;
}

/** The picture of `drawn` (in draw order) over data `(x, y)`: the one drawn last where several are, as it is the
 *  one seen; null when none is. */
export function pictureAt<T extends PictureBox>(
	drawn: readonly T[],
	x: number,
	y: number,
): T | null {
	for (let i = drawn.length - 1; i >= 0; i--) {
		const t = drawn[i]!;
		if (Math.abs(x - t.drawX) <= t.halfX && Math.abs(y - t.drawY) <= t.halfY) return t;
	}
	return null;
}

/**
 * Which picture each GPU tile holds, least recently used first out. A key that is held is in a tile; claiming one
 * for a new key takes a free tile, else the least recently used tile no `pinned` key holds (the pictures on screen
 * are never evicted for others).
 */
export class TileLru {
	readonly capacity: number;
	/** Key → tile, in order of use: the first is the least recently used. */
	readonly #held = new Map<string, number>();
	readonly #free: number[];

	constructor(capacity: number) {
		this.capacity = capacity;
		this.#free = Array.from({ length: capacity }, (_, i) => capacity - 1 - i);
	}

	get size(): number {
		return this.#held.size;
	}

	/** The tile holding `key`, marked used now; undefined when none does. */
	use(key: string): number | undefined {
		const tile = this.#held.get(key);
		if (tile === undefined) return undefined;
		this.#held.delete(key);
		this.#held.set(key, tile);
		return tile;
	}

	/** A tile for `key` and the key it was taken from, or null when every tile holds a pinned key. */
	claim(key: string, pinned: ReadonlySet<string>): { tile: number; evicted: string | null } | null {
		const held = this.use(key);
		if (held !== undefined) return { tile: held, evicted: null };
		const free = this.#free.pop();
		if (free !== undefined) {
			this.#held.set(key, free);
			return { tile: free, evicted: null };
		}
		for (const [old, tile] of this.#held) {
			if (pinned.has(old)) continue;
			this.#held.delete(old);
			this.#held.set(key, tile);
			return { tile, evicted: old };
		}
		return null;
	}

	/** Give `key`'s tile back (its picture did not land). */
	release(key: string): void {
		const tile = this.#held.get(key);
		if (tile === undefined) return;
		this.#held.delete(key);
		this.#free.push(tile);
	}
}

/** The points (of `xs`, `ys`) that lie in any of `cells`, each given by its centre, `side` data units across. */
export function indicesInCells(
	xs: Float32Array,
	ys: Float32Array,
	cells: readonly { x: number; y: number }[],
	side: number,
): number[] {
	const keys = new Set(cells.map((c) => `${Math.floor(c.x / side)},${Math.floor(c.y / side)}`));
	const out: number[] = [];
	if (keys.size === 0) return out;
	for (let i = 0; i < xs.length; i++) {
		if (keys.has(`${Math.floor(xs[i]! / side)},${Math.floor(ys[i]! / side)}`)) out.push(i);
	}
	return out;
}
