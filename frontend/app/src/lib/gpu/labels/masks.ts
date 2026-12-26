/**
 * A label table's brush masks as the mask atlas draws them (`docs/design/renderer.md` §2.4, Masks; the GPU side is
 * `#lib/gpu/draw/shape-layer.ts`): which masks are on the atlas's pages and where (`mask-pages.ts`), the 32-byte record
 * each is drawn from, and the texels still to be uploaded.
 *
 * - **Decoded off the main thread.** The masks within reach of the view (the view and a quarter of its size beyond each
 *   edge; everything before a view is known) that are not on a page are placed on pages at once, and a worker paints
 *   their run lengths into the rectangles that upload them (`mask-paint.ts`). When it answers, the next frame uploads
 *   each rectangle with one `writeTexture` and draws every mask with one draw call.
 * - **A pan costs nothing** while every mask is on a page: what is waiting is a set of its own, and only that set is
 *   walked when the view moves, never the table.
 * - **Kept by shape**: another table read keeps each mask of a row holding the same shape (its id) with the same run
 *   lengths and size, wherever the row is now; a table that grew keeps every one.
 * - **Released by page.** Past the memory budget, a new page is made by releasing a whole page that holds no mask within
 *   the keep band (the view and its size beyond each edge) and none being painted, the least recently within it first
 *   (`pageToRelease`): its masks wait to be painted again when they come back within reach. A page whose masks are all
 *   gone is given back at once. Where every page holds a mask within the band the atlas grows past the budget, so
 *   nothing within view is ever left out.
 * - **A lost device** takes every page with it: every mask waits to be painted again, on the next device.
 */
import {
	MASK_BYTES_BUDGET,
	MaskPages,
	maskScale,
	PAGE_BYTES,
	pageToRelease,
	type PageUse,
	type Slot,
} from './mask-pages.ts';
import { MaskPainter, type PaintedRect } from './mask-paint.ts';
import { textAt, textBytes, type LabelColumns, type TextColumn } from './columns.ts';
import { perfWorkBegan, perfWorked } from '@workbench/gpu/perf';
import { rowsRead } from '#lib/rows-read.ts';

/** One mask record: its box in image units (four f32), its row, its page, its slot's origin and size in texels (two
 *  16-bit halves each). */
export const MASK_WORDS = 8;

/** The reach beyond each edge of the view, as a share of its width and height, within which masks are painted. */
const REACH_MARGIN = 0.25;
/** The keep band beyond each edge of the view: a page holding a mask within it is not released. */
const BAND_MARGIN = 1;

let budgetBytes = MASK_BYTES_BUDGET;

/** Lower the memory the mask pages may hold before one is released (the browser suite's hook, `test-hooks.ts`). */
export function lowerMaskBudget(bytes: number): void {
	budgetBytes = Math.min(budgetBytes, bytes);
}

/** A rectangle of image units. */
export interface Region {
	x: number;
	y: number;
	width: number;
	height: number;
}

/** A row's box as it is drawn now. */
export interface MaskBox {
	x: number;
	y: number;
	w: number;
	h: number;
}

/** A rectangle of texels to write into layer `page` of the atlas. */
export interface MaskUpload {
	page: number;
	x: number;
	y: number;
	width: number;
	height: number;
	pixels: Uint8Array<ArrayBuffer>;
}

/** What a frame takes of the masks. */
export interface MaskFrame {
	/** The layers the atlas holds. */
	layers: number;
	/** The texels painted since the frame before, to upload before the masks are drawn. */
	uploads: MaskUpload[];
	/** `MASK_WORDS` words a mask, for its first `count`. */
	records: Uint32Array;
	count: number;
	/** The words `[from, to)` of `records` written since the frame before took them, or all of them after `lost`. */
	from: number;
	to: number;
}

/** A mask on a page, or being painted onto one. */
interface Held {
	row: number;
	slot: Slot;
	/** Its record's place, or -1 while it is not drawn. */
	record: number;
	/** Being painted: its page is kept until the paint answers. */
	painting: boolean;
	/** No row holds it any more: it leaves its page once it is not being painted. */
	dropped: boolean;
}

/** The view grown by `margin` of its size beyond each edge; null reaches everything. */
function grown(view: Region | null, margin: number): Region | null {
	if (view === null) return null;
	const dx = view.width * margin;
	const dy = view.height * margin;
	return {
		x: view.x - dx,
		y: view.y - dy,
		width: view.width + 2 * dx,
		height: view.height + 2 * dy,
	};
}

/** Whether `box` touches `region` (null: everywhere), edges included. */
function touches(box: MaskBox, region: Region | null): boolean {
	if (region === null) return true;
	return !(
		box.x + box.w < region.x ||
		box.x > region.x + region.width ||
		box.y + box.h < region.y ||
		box.y > region.y + region.height
	);
}

export class LabelMasks {
	readonly #box: (i: number, out: MaskBox) => void;
	readonly #changed: () => void;
	#columns: LabelColumns | null = null;
	/** 1 where a row is a mask with run lengths and a size. */
	#isMask = new Uint8Array(0);
	readonly #held = new Map<number, Held>();
	/** The mask rows neither on a page nor being painted. */
	#waiting = new Set<number>();
	readonly #pages = new MaskPages();
	readonly #onPage = new Map<number, Set<Held>>();
	/** When a page was last found holding a mask within the keep band. */
	readonly #seen = new Map<number, number>();
	#tick = 0;
	#painting = 0;
	/** Raised by a lost device: a paint asked for before it is not uploaded. */
	#epoch = 0;
	#records = new Uint32Array(64 * MASK_WORDS);
	#floats = new Float32Array(this.#records.buffer);
	#count = 0;
	#heldAt: Held[] = [];
	#from = 0;
	#to = 0;
	#uploads: MaskUpload[] = [];
	#view: Region | null = null;
	/** Whether a pass may find a mask to paint: the view moved, masks joined the waiting set, or one waiting moved. */
	#due = false;
	readonly #painter = new MaskPainter();
	/** Closed with its layer: it reads, paints and draws nothing more. */
	#closed = false;
	readonly #out: MaskBox = { x: 0, y: 0, w: 0, h: 0 };
	/** For the performance readout: masks painted, and those painted again (by the shape's id) after a release. */
	#painted = 0;
	#paintedAgain = 0;
	readonly #everPainted = new Set<string>();

	constructor({
		box,
		changed,
		paintAhead,
	}: {
		box: (i: number, out: MaskBox) => void;
		changed: () => void;
		/** Start the painter now, before the table arrives, so the first masks are painted while the opening runs;
		 *  otherwise it starts with the first masks sent to it. */
		paintAhead: boolean;
	}) {
		this.#box = box;
		this.#changed = changed;
		if (paintAhead) this.#painter.start();
	}

	/** Whether a mask is being painted or waits for its upload: an opening's masks are not ready until neither. */
	get busy(): boolean {
		return this.#painting > 0 || this.#uploads.length > 0;
	}

	/** For the performance readout. */
	counts(): Record<string, number> {
		return {
			'masks drawn': this.#count,
			'masks waiting': this.#waiting.size,
			'masks being painted': this.#painting,
			'mask pages': this.#pages.inUse().length,
			'mask budget MiB': budgetBytes / 2 ** 20,
			'masks painted': this.#painted,
			'masks painted again': this.#paintedAgain,
		};
	}

	/**
	 * Read another table's masks: `appendedFrom` the first row appended when it is the table before with rows appended
	 * (every mask is where it was), else null, and each mask of the table before that a row of this one holds the same
	 * (`#adopt`) is kept.
	 */
	read(columns: LabelColumns, appendedFrom: number | null): void {
		if (this.#closed) return;
		this.#due = true;
		const previous = this.#columns;
		this.#columns = columns;
		const from = appendedFrom ?? 0;
		const isMask = new Uint8Array(columns.numRows);
		if (appendedFrom !== null) isMask.set(this.#isMask.subarray(0, from));
		const maskCode = columns.shapeType.names.indexOf('mask');
		const { offsets, nulls } = columns.mask;
		for (let i = from; i < columns.numRows; i++) {
			if (columns.shapeType.codes[i] !== maskCode || nulls[i] === 1) continue;
			if (
				offsets[i + 1] === offsets[i] ||
				columns.maskHeight[i]! <= 0 ||
				columns.maskWidth[i]! <= 0
			)
				continue;
			isMask[i] = 1;
		}
		rowsRead(columns.numRows - from);
		this.#isMask = isMask;
		if (appendedFrom !== null) {
			for (let i = from; i < columns.numRows; i++) if (isMask[i]) this.#waiting.add(i);
			return;
		}
		this.#adopt(previous, columns);
		this.#waiting = new Set();
		for (let i = 0; i < columns.numRows; i++)
			if (isMask[i] && !this.#held.has(i)) this.#waiting.add(i);
		rowsRead(columns.numRows);
		for (const held of this.#held.values()) if (held.record >= 0) this.#write(held);
	}

	/** Keep each mask a row of `next` holds the same: the same shape's id, at the same row or found by it, with the same
	 *  run lengths and size. Every other is let go. */
	#adopt(previous: LabelColumns | null, next: LabelColumns): void {
		if (this.#held.size === 0) return;
		const helds = [...this.#held.values()];
		this.#held.clear();
		let byId: Map<string, number> | null = null;
		for (const held of helds) {
			const old = held.row;
			let row = -1;
			if (previous !== null) {
				if (old < next.numRows && sameText(previous.id, old, next.id, old)) row = old;
				else {
					byId ??= this.#rowsById(next);
					const id = textAt(previous.id, old);
					row = id === null ? -1 : (byId.get(id) ?? -1);
				}
			}
			const same =
				previous !== null &&
				row >= 0 &&
				!this.#held.has(row) &&
				this.#isMask[row] === 1 &&
				sameText(previous.mask, old, next.mask, row) &&
				previous.maskHeight[old] === next.maskHeight[row] &&
				previous.maskWidth[old] === next.maskWidth[row];
			if (same) {
				held.row = row;
				this.#held.set(row, held);
			} else this.#drop(held);
		}
	}

	/** The rows of a table holding a mask, by their shape's id. */
	#rowsById(columns: LabelColumns): Map<string, number> {
		const byId = new Map<string, number>();
		for (let i = 0; i < columns.numRows; i++) {
			if (this.#isMask[i] !== 1) continue;
			const id = textAt(columns.id, i);
			if (id !== null && !byId.has(id)) byId.set(id, i);
		}
		rowsRead(columns.numRows);
		return byId;
	}

	/** The view moved: the next pass paints what came within reach. */
	view(region: Region): void {
		this.#view = region;
		this.#due = true;
	}

	/** Whether a pass may find a mask to paint, while one waits: the view moved since the last pass, masks joined the
	 *  waiting set (another table, a lost device) or a mask waiting was moved (`touch`). A pass is run only then. */
	get wanted(): boolean {
		return this.#due && this.#waiting.size > 0 && !this.#closed;
	}

	/** Rows whose box may have changed (an edit, a track, an edit let go): each one held is drawn at its box now, and
	 *  one waiting may have come within reach. */
	touch(rows: Iterable<number>): void {
		for (const i of rows) {
			if (this.#waiting.has(i)) this.#due = true;
			const held = this.#held.get(i);
			if (held !== undefined && held.record >= 0) this.#write(held);
		}
	}

	/** Paint the masks waiting within reach of the view: placed on pages now, painted by the worker, uploaded and drawn by
	 *  the frame after its answer. Walks the masks waiting alone. */
	pass(): void {
		this.#due = false;
		const columns = this.#columns;
		if (this.#waiting.size === 0 || columns === null || this.#closed) return;
		const reach = grown(this.#view, REACH_MARGIN);
		const rows: number[] = [];
		for (const i of this.#waiting) {
			this.#box(i, this.#out);
			if (touches(this.#out, reach)) rows.push(i);
		}
		rowsRead(this.#waiting.size);
		if (rows.length === 0) return;
		const sizes = rows.map((i) => {
			const height = columns.maskHeight[i]!;
			const width = columns.maskWidth[i]!;
			const scale = maskScale(width, height);
			return { width: Math.ceil(width / scale), height: Math.ceil(height / scale), scale };
		});
		const { slots, rects } = this.#pages.pack(sizes, (filling) => this.#newPage(filling));
		const helds = rows.map((row, k): Held => ({
			row,
			slot: slots[k]!,
			record: -1,
			painting: true,
			dropped: false,
		}));
		for (const held of helds) {
			this.#waiting.delete(held.row);
			this.#held.set(held.row, held);
			this.#pageOf(held.slot.page).add(held);
		}
		this.#painting += helds.length;
		// The run lengths of every mask in one buffer, which the worker is handed.
		let bytes = 0;
		for (const row of rows) bytes += columns.mask.offsets[row + 1]! - columns.mask.offsets[row]!;
		const counts = new Uint8Array(bytes);
		let at = 0;
		const painted: PaintedRect[] = rects.map((rect) => ({
			width: rect.width,
			height: rect.height,
			masks: rect.masks.map((k) => {
				const row = rows[k]!;
				const slot = slots[k]!;
				const text = textBytes(columns.mask, row);
				counts.set(text, at);
				at += text.length;
				return {
					x: slot.x - rect.x,
					y: slot.y - rect.y,
					height: columns.maskHeight[row]!,
					width: columns.maskWidth[row]!,
					scale: sizes[k]!.scale,
					from: at - text.length,
					to: at,
				};
			}),
		}));
		const epoch = this.#epoch;
		const began = perfWorkBegan();
		this.#painter.paint({ rects: painted, counts }).then(
			(pixels) => {
				perfWorked('workerJobs', began);
				if (epoch !== this.#epoch) return;
				rects.forEach((rect, k) => {
					const { page, x, y, width, height } = rect;
					this.#uploads.push({ page, x, y, width, height, pixels: pixels[k]! });
				});
				this.#arrived(helds, true);
			},
			(error: unknown) => {
				if (epoch !== this.#epoch) return;
				reportError(error);
				this.#arrived(helds, false);
			},
		);
	}

	/** A paint answered: each of its masks still held is drawn (or, when nothing was painted, waits to be asked for
	 *  again), and a page left with no mask is given back. */
	#arrived(helds: readonly Held[], painted: boolean): void {
		this.#painting -= helds.length;
		const columns = this.#columns;
		for (const held of helds) {
			held.painting = false;
			if (held.dropped) {
				this.#leavePage(held);
				continue;
			}
			if (!painted) {
				this.#dropHeld(held);
				continue;
			}
			this.#addRecord(held);
			if (columns === null) continue;
			this.#painted += 1;
			const id = textAt(columns.id, held.row) ?? `#${held.row}`;
			if (this.#everPainted.has(id)) this.#paintedAgain += 1;
			this.#everPainted.add(id);
		}
		this.#changed();
	}

	/** The page a new one is made at, for `pack`: a page never used or given back while under the budget; past it, a
	 *  page released (`pageToRelease`), else one more past the budget. */
	#newPage(filling: ReadonlySet<number>): number {
		const inUse = this.#pages.inUse();
		if (inUse.length < Math.max(1, Math.floor(budgetBytes / PAGE_BYTES)))
			return this.#pages.firstFree(filling);
		const band = grown(this.#view, BAND_MARGIN);
		const uses: PageUse[] = [];
		this.#tick += 1;
		for (const page of inUse) {
			if (filling.has(page)) continue;
			let inBand = false;
			let busy = false;
			for (const held of this.#onPage.get(page) ?? []) {
				busy ||= held.painting;
				if (held.dropped) continue;
				this.#box(held.row, this.#out);
				inBand ||= touches(this.#out, band);
			}
			if (inBand) this.#seen.set(page, this.#tick);
			uses.push({ page, inBand, busy, seen: this.#seen.get(page) ?? 0 });
		}
		const released = pageToRelease(uses);
		if (released === null) return this.#pages.firstFree(filling);
		// A Set iterated while its visited entries are deleted visits every other one still.
		for (const held of this.#onPage.get(released) ?? []) this.#dropHeld(held);
		this.#releasePage(released);
		return released;
	}

	#pageOf(page: number): Set<Held> {
		let helds = this.#onPage.get(page);
		if (helds === undefined) {
			helds = new Set();
			this.#onPage.set(page, helds);
		}
		return helds;
	}

	#releasePage(page: number): void {
		this.#pages.release(page);
		this.#onPage.delete(page);
		this.#seen.delete(page);
	}

	/** A mask no row holds the same any more: not drawn, and off its page unless it is being painted, in which case
	 *  its slot is kept until the paint answers (`#arrived`). */
	#drop(held: Held): void {
		held.dropped = true;
		this.#removeRecord(held);
		if (!held.painting) this.#leavePage(held);
	}

	/** A mask let go while its row still holds it: dropped, and its row waits to be painted again. */
	#dropHeld(held: Held): void {
		this.#held.delete(held.row);
		this.#drop(held);
		if (this.#isMask[held.row] === 1) this.#waiting.add(held.row);
	}

	/** A dropped mask leaves its page; a page left empty is given back. */
	#leavePage(held: Held): void {
		const helds = this.#onPage.get(held.slot.page);
		if (!helds?.delete(held)) return;
		if (helds.size === 0) this.#releasePage(held.slot.page);
	}

	#addRecord(held: Held): void {
		if (this.#count * MASK_WORDS >= this.#records.length) {
			const grownRecords = new Uint32Array(this.#records.length * 2);
			grownRecords.set(this.#records);
			this.#records = grownRecords;
			this.#floats = new Float32Array(grownRecords.buffer);
		}
		held.record = this.#count;
		this.#heldAt[this.#count] = held;
		this.#count += 1;
		this.#write(held);
	}

	/** Take a mask's record out: the last record is moved into its place. */
	#removeRecord(held: Held): void {
		const at = held.record;
		if (at < 0) return;
		held.record = -1;
		const last = this.#count - 1;
		this.#count = last;
		if (at === last) return;
		const moved = this.#heldAt[last]!;
		this.#records.copyWithin(at * MASK_WORDS, last * MASK_WORDS, last * MASK_WORDS + MASK_WORDS);
		this.#heldAt[at] = moved;
		moved.record = at;
		this.#dirty(at);
	}

	/** Write a held mask's record: its box as drawn now, its row, and its slot. */
	#write(held: Held): void {
		this.#box(held.row, this.#out);
		const w = held.record * MASK_WORDS;
		const { slot } = held;
		const floats = this.#floats;
		const words = this.#records;
		const box = this.#out;
		if (
			floats[w] === box.x &&
			floats[w + 1] === box.y &&
			floats[w + 2] === box.w &&
			floats[w + 3] === box.h &&
			words[w + 4] === held.row &&
			words[w + 5] === slot.page &&
			words[w + 6] === (slot.x | (slot.y << 16)) >>> 0 &&
			words[w + 7] === (slot.width | (slot.height << 16)) >>> 0
		)
			return;
		floats[w] = box.x;
		floats[w + 1] = box.y;
		floats[w + 2] = box.w;
		floats[w + 3] = box.h;
		words[w + 4] = held.row;
		words[w + 5] = slot.page;
		words[w + 6] = (slot.x | (slot.y << 16)) >>> 0;
		words[w + 7] = (slot.width | (slot.height << 16)) >>> 0;
		this.#dirty(held.record);
	}

	#dirty(record: number): void {
		const from = record * MASK_WORDS;
		if (this.#from >= this.#to) {
			this.#from = from;
			this.#to = from + MASK_WORDS;
			return;
		}
		this.#from = Math.min(this.#from, from);
		this.#to = Math.max(this.#to, from + MASK_WORDS);
	}

	/** What the frame draws: the pages' layers, the texels to upload and the records, and which of them changed. */
	frame(): MaskFrame {
		const frame: MaskFrame = {
			layers: this.#pages.layers,
			uploads: this.#uploads,
			records: this.#records,
			count: this.#count,
			from: this.#from,
			to: Math.min(this.#to, this.#count * MASK_WORDS),
		};
		this.#uploads = [];
		this.#from = 0;
		this.#to = 0;
		return frame;
	}

	/** The device is gone with every page: every mask waits to be painted onto the next one. */
	lost(): void {
		this.#epoch += 1;
		this.#painting = 0;
		for (const held of this.#held.values()) if (!held.dropped) this.#waiting.add(held.row);
		this.#held.clear();
		this.#onPage.clear();
		this.#seen.clear();
		this.#pages.clear();
		this.#count = 0;
		this.#uploads = [];
		this.#due = true;
		this.#changed();
	}

	close(): void {
		this.#closed = true;
		this.#epoch += 1;
		this.#painter.close();
	}
}

/** Whether row `i` of one text column and row `j` of another hold the same text (both null, or the same bytes). */
function sameText(a: TextColumn, i: number, b: TextColumn, j: number): boolean {
	if (a.nulls[i] === 1 || b.nulls[j] === 1) return a.nulls[i] === b.nulls[j];
	const left = textBytes(a, i);
	const right = textBytes(b, j);
	if (left.length !== right.length) return false;
	for (let k = 0; k < left.length; k++) if (left[k] !== right[k]) return false;
	return true;
}
