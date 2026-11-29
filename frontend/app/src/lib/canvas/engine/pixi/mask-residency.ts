/**
 * Which brush masks the labeling canvas keeps decoded (#52). A mask is a picture of its own (a PNG in the row), decoded
 * into a texture before it is drawn; an item can hold hundreds.
 *
 * - A mask is decoded once it is within the LOAD reach: the view and {@link LOAD_MARGIN} of its size beyond each edge.
 * - What is bounded is memory, not a count: a decoded mask costs {@link maskBytes} (its texture and the bitmap pixi
 *   keeps to upload it again). Masks are kept until their total passes {@link MASK_BYTES_BUDGET}; only then are the least
 *   recently within reach of those outside the KEEP band (the view and {@link KEEP_MARGIN} of its size beyond each edge)
 *   released. An item whose masks fit the budget keeps every one it decoded, and none is decoded twice.
 *
 * The bound, exactly: the bytes kept are at most `max(MASK_BYTES_BUDGET, the bytes of the kept masks within the keep
 * band)`. A mask in the band is never released, so a view whose band alone holds more than the budget keeps all of it.
 */
import type { ViewportBounds } from './types.js';

/** The load reach beyond each edge of the view, as a share of the view's width and height. */
const LOAD_MARGIN = 0.25;

/** The keep band beyond each edge of the view, as a share of its width and height: a mask is released only past it. */
const KEEP_MARGIN = 1;

/**
 * The memory decoded masks may hold before any is released: 256 MiB, a few hundred large brush masks or thousands of
 * small ones. It sits within what a labeling tab holds beside its picture and its shapes on a desktop GPU, and far below
 * what a browser gives one tab, so masks are released only on items whose masks are unusually large or many.
 */
export const MASK_BYTES_BUDGET = 256 * 1024 * 1024;

/**
 * What a decoded mask holds, in bytes: its texture (pixi's default `bgra8unorm`, 4 bytes a pixel, one mip level, no
 * mipmaps generated: `TextureSource.defaultOptions`) and the decoded `ImageBitmap` the texture's source keeps, of the
 * same size, which pixi uploads from again when its texture collector freed the GPU copy (`ImageSource.autoGarbageCollect`).
 */
export function decodedBytes(width: number, height: number): number {
	return 2 * 4 * width * height;
}

/** The most decoded masks given their textures in one frame while the view moves, so a pan's frames carry few uploads;
 *  the rest wait for the next frames. */
export const UPLOADS_WHILE_MOVING = 8;

/** While the view rests (an item opening), every decoded mask waiting is given its texture in the next render: no
 *  gesture is waiting on that frame, and one render that uploads them all completes sooner than several that each
 *  draw the whole stage (measured on the 5,000-annotation stress item, software adapter: 128 a frame took 0.5 s longer
 *  to show its 748 masks than one render did). */
export const UPLOADS_AT_REST = Number.POSITIVE_INFINITY;

/** How long after the view last moved it still counts as moving, in milliseconds. */
export const MOVING_FOR_MS = 250;

/** A rectangle in image pixels. */
export interface Box {
	x: number;
	y: number;
	w: number;
	h: number;
}

/** The view grown by `margin` of its size on each side; null (no view known yet) reaches everything. */
export function reachOf(
	view: ViewportBounds | null,
	margin: number = LOAD_MARGIN,
): ViewportBounds | null {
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

/** The keep band of a view (`KEEP_MARGIN`): also the region the shapes are culled to. */
export function bandOf(view: ViewportBounds | null): ViewportBounds | null {
	return reachOf(view, KEEP_MARGIN);
}

/** Whether `box` touches `region` (null: everywhere), edges included, as the shapes' culling compares. */
export function touches(box: Box, region: ViewportBounds | null): boolean {
	if (region === null) return true;
	return !(
		box.x + box.w < region.x ||
		box.x > region.x + region.width ||
		box.y + box.h < region.y ||
		box.y > region.y + region.height
	);
}

/** Whether `view` lies wholly inside `region` (null: everywhere). */
export function within(view: ViewportBounds, region: ViewportBounds | null): boolean {
	if (region === null) return true;
	return (
		view.x >= region.x &&
		view.y >= region.y &&
		view.x + view.width <= region.x + region.width &&
		view.y + view.height <= region.y + region.height
	);
}

/** What to decode and what to release. */
export interface MaskPlan {
	/** The masks within the load reach that are not decoded or being decoded. */
	load: number[];
	/** The kept masks outside the keep band to release, least recently within reach first. */
	release: number[];
}

/**
 * Plan the masks for a view: `reach` are the rows within its load reach, `band` the rows within its keep band (the
 * reach's among them), `kept` the rows decoded or being decoded, least recently within reach first, and `bytes` what each
 * decoded one holds (one still decoding holds nothing yet). Every mask in reach is loaded; then, while the bytes kept
 * pass `budget`, the least recently within reach of those outside the band are released.
 */
export function planMasks(
	reach: readonly number[],
	band: readonly number[],
	kept: readonly number[],
	bytes: ReadonlyMap<number, number>,
	budget: number = MASK_BYTES_BUDGET,
): MaskPlan {
	const keptSet = new Set(kept);
	const inBand = new Set(band);
	const load = reach.filter((row) => !keptSet.has(row));
	let total = kept.reduce((sum, row) => sum + (bytes.get(row) ?? 0), 0);
	const release: number[] = [];
	for (const row of kept) {
		if (total <= budget) break;
		if (inBand.has(row)) continue;
		release.push(row);
		total -= bytes.get(row) ?? 0;
	}
	return { load, release };
}

/** A mask's PNG as bytes, from the row's base64 `data:` URL (what the brush writes, `canvas.toDataURL`): decoded here
 *  rather than fetched, since the app's CSP allows no `data:` in `connect-src`. Null for anything else. */
export function maskBytes(data: string): Uint8Array<ArrayBuffer> | null {
	const comma = data.indexOf(',');
	if (!data.startsWith('data:') || comma < 0 || !data.slice(0, comma).endsWith(';base64'))
		return null;
	let text: string;
	try {
		text = atob(data.slice(comma + 1));
	} catch {
		return null;
	}
	const bytes = new Uint8Array(text.length);
	for (let i = 0; i < text.length; i += 1) bytes[i] = text.charCodeAt(i);
	return bytes;
}
