import { expect, type Locator, type Page } from '@playwright/test';

/** How many pixels in the middle of a canvas carry colour: the points and nodes are coloured, the
 *  cleared background and its dot grid are grey, and the overlays sit at the edges. Read from a screenshot,
 *  since a WebGPU canvas's frame is not the page's to read back. */
export async function drawnPixels(
	page: Page,
	canvas: Locator,
	{ whole = false }: { whole?: boolean } = {},
): Promise<number> {
	await expect(canvas).toBeVisible();
	const png = await canvas.screenshot();
	return page.evaluate(
		async ([bytes, all]) => {
			const bitmap = await createImageBitmap(
				new Blob([new Uint8Array(bytes)], { type: 'image/png' }),
			);
			// The middle half, or (`whole`, for a few nodes the layout spreads to the edges) all of it.
			const share = all ? 1 : 0.5;
			const [w, h] = [Math.floor(bitmap.width * share), Math.floor(bitmap.height * share)];
			const scratch = new OffscreenCanvas(w, h);
			const context = scratch.getContext('2d');
			if (!context) return 0;
			context.drawImage(
				bitmap,
				(-bitmap.width * (1 - share)) / 2,
				(-bitmap.height * (1 - share)) / 2,
			);
			const { data } = context.getImageData(0, 0, w, h);
			let drawn = 0;
			for (let i = 0; i < data.length; i += 4) {
				const rgb = [data[i] ?? 0, data[i + 1] ?? 0, data[i + 2] ?? 0];
				if (Math.max(...rgb) - Math.min(...rgb) > 60) drawn += 1;
			}
			return drawn;
		},
		[[...png], whole] as const,
	);
}

/** A box on a canvas, in its own CSS pixels. */
interface Box {
	x: number;
	y: number;
	w: number;
	h: number;
}

/**
 * How many pixels of the WHOLE canvas carry colour where nothing of the page is laid over it: every element of
 * `panel` that paints (a background, a border, an SVG or a line of text) and overlaps the canvas is cut out, a few
 * pixels wider, so a legend's swatches or a toolbar's accent cannot be counted. What is left is the canvas's own
 * frame, which only the GPU draws: for a map whose points the layout spreads to its edges, where the middle holds none.
 */
export async function drawnPixelsClearOf(
	page: Page,
	canvas: Locator,
	panel: Locator,
): Promise<number> {
	await expect(canvas).toBeVisible();
	const root = await panel.elementHandle();
	const cut = await canvas.evaluate((target, within): Box[] => {
		const frame = target.getBoundingClientRect();
		const boxes: Box[] = [];
		for (const el of (within ?? document.body).querySelectorAll('*')) {
			if (el === target || el.contains(target) || el.tagName === 'CANVAS') continue;
			const style = getComputedStyle(el);
			if (style.visibility === 'hidden' || style.display === 'none') continue;
			// A gradient alone is the map's grey dot grid, which never reads as colour; a picture is cut out.
			const background =
				style.backgroundColor !== 'rgba(0, 0, 0, 0)' || style.backgroundImage.includes('url(');
			const border = ['Top', 'Right', 'Bottom', 'Left'].some(
				(side) => parseFloat(style.getPropertyValue(`border-${side.toLowerCase()}-width`)) > 0,
			);
			const text = [...el.childNodes].some(
				(n) => n.nodeType === 3 && (n.textContent ?? '').trim() !== '',
			);
			if (!(background || border || text || el.tagName === 'svg')) continue;
			const r = el.getBoundingClientRect();
			const [x, y] = [Math.max(r.left, frame.left), Math.max(r.top, frame.top)];
			const [right, bottom] = [Math.min(r.right, frame.right), Math.min(r.bottom, frame.bottom)];
			if (right > x && bottom > y)
				boxes.push({ x: x - frame.left, y: y - frame.top, w: right - x, h: bottom - y });
		}
		return boxes;
	}, root);
	const png = await canvas.screenshot();
	return page.evaluate(
		async ([bytes, boxes]) => {
			const bitmap = await createImageBitmap(
				new Blob([new Uint8Array(bytes)], { type: 'image/png' }),
			);
			const scratch = new OffscreenCanvas(bitmap.width, bitmap.height);
			const context = scratch.getContext('2d');
			if (!context) return 0;
			context.drawImage(bitmap, 0, 0);
			const { data } = context.getImageData(0, 0, bitmap.width, bitmap.height);
			const PAD = 3;
			const covered = (px: number, py: number): boolean =>
				boxes.some(
					(b) => px >= b.x - PAD && px < b.x + b.w + PAD && py >= b.y - PAD && py < b.y + b.h + PAD,
				);
			let drawn = 0;
			for (let py = 0; py < bitmap.height; py += 1) {
				for (let px = 0; px < bitmap.width; px += 1) {
					const i = (py * bitmap.width + px) * 4;
					const rgb = [data[i] ?? 0, data[i + 1] ?? 0, data[i + 2] ?? 0];
					if (Math.max(...rgb) - Math.min(...rgb) > 60 && !covered(px, py)) drawn += 1;
				}
			}
			return drawn;
		},
		[[...png], cut] as const,
	);
}

/** The colour the page shows at `(x, y)`, in its css px: a WebGPU canvas's frame read from a screenshot. */
export async function pixelAt(page: Page, x: number, y: number): Promise<[number, number, number]> {
	const png = await page.screenshot({
		clip: { x: Math.round(x), y: Math.round(y), width: 1, height: 1 },
	});
	return page.evaluate(
		async (bytes) => {
			const bitmap = await createImageBitmap(
				new Blob([new Uint8Array(bytes)], { type: 'image/png' }),
			);
			const context = new OffscreenCanvas(1, 1).getContext('2d');
			if (!context) return [0, 0, 0] as [number, number, number];
			context.drawImage(bitmap, 0, 0);
			const [r, g, b] = context.getImageData(0, 0, 1, 1).data;
			return [r ?? 0, g ?? 0, b ?? 0] as [number, number, number];
		},
		[...png],
	);
}

/** The RGB of every pixel in a box of the page, row by row from its top left, as the page is composited (a WebGPU
 *  canvas's frame is read from a screenshot). */
export async function pixelsIn(
	page: Page,
	clip: { x: number; y: number; width: number; height: number },
): Promise<[number, number, number][]> {
	const png = await page.screenshot({ clip });
	return page.evaluate(
		async (bytes) => {
			const bitmap = await createImageBitmap(
				new Blob([new Uint8Array(bytes)], { type: 'image/png' }),
			);
			const context = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d');
			if (!context) return [];
			context.drawImage(bitmap, 0, 0);
			const { data } = context.getImageData(0, 0, bitmap.width, bitmap.height);
			const out: [number, number, number][] = [];
			for (let i = 0; i < data.length; i += 4)
				out.push([data[i] ?? 0, data[i + 1] ?? 0, data[i + 2] ?? 0]);
			return out;
		},
		[...png],
	);
}
