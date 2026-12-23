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
	return (await drawnClearOf(page, canvas, panel)).drawn;
}

/**
 * How much of the canvas the pixels it draws itself span (`drawnPixelsClearOf`'s), as shares of its width and its
 * height: a map fitted to its canvas spans most of one of them, and one fitted to another size does not.
 */
export async function drawnSpanClearOf(
	page: Page,
	canvas: Locator,
	panel: Locator,
): Promise<{ across: number; down: number }> {
	const { box, width, height } = await drawnClearOf(page, canvas, panel);
	if (box === null || width === 0 || height === 0) return { across: 0, down: 0 };
	return { across: box.w / width, down: box.h / height };
}

async function drawnClearOf(
	page: Page,
	canvas: Locator,
	panel: Locator,
): Promise<{ drawn: number; box: Box | null; width: number; height: number }> {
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
			const { width, height } = bitmap;
			const scratch = new OffscreenCanvas(width, height);
			const context = scratch.getContext('2d');
			if (!context) return { drawn: 0, box: null, width, height };
			context.drawImage(bitmap, 0, 0);
			const { data } = context.getImageData(0, 0, width, height);
			const PAD = 3;
			const covered = (px: number, py: number): boolean =>
				boxes.some(
					(b) => px >= b.x - PAD && px < b.x + b.w + PAD && py >= b.y - PAD && py < b.y + b.h + PAD,
				);
			let drawn = 0;
			let [left, top, right, bottom] = [width, height, -1, -1];
			for (let py = 0; py < height; py += 1) {
				for (let px = 0; px < width; px += 1) {
					const i = (py * width + px) * 4;
					const rgb = [data[i] ?? 0, data[i + 1] ?? 0, data[i + 2] ?? 0];
					if (Math.max(...rgb) - Math.min(...rgb) <= 60 || covered(px, py)) continue;
					drawn += 1;
					[left, top] = [Math.min(left, px), Math.min(top, py)];
					[right, bottom] = [Math.max(right, px), Math.max(bottom, py)];
				}
			}
			const box =
				drawn === 0 ? null : { x: left, y: top, w: right - left + 1, h: bottom - top + 1 };
			return { drawn, box, width, height };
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

/** Device pixels to a CSS pixel in `canvas`'s drawing buffer: its width in the one over its drawn width in the other. */
export const backingRatio = (canvas: Locator): Promise<number> =>
	canvas.evaluate((c: HTMLCanvasElement) => c.width / c.getBoundingClientRect().width);

/** How many pixels wider and taller `canvas`'s drawing buffer is than the screen's own pixels its window lays it out on:
 *  none, or the browser stretches it onto them. */
export const offTheScreensPixels = (canvas: Locator): Promise<[number, number]> =>
	canvas.evaluate(
		(c: HTMLCanvasElement) =>
			new Promise<[number, number]>((resolve) => {
				const observer = new c.ownerDocument.defaultView!.ResizeObserver(([entry]) => {
					observer.disconnect();
					const box = entry!.devicePixelContentBoxSize[0]!;
					resolve([c.width - box.inlineSize, c.height - box.blockSize]);
				});
				observer.observe(c, { box: 'device-pixel-content-box' });
			}),
	);

/**
 * Set the device pixel ratio `page`'s window reports, at its size now (DevTools' `Emulation.setDeviceMetricsOverride`).
 * The window is told nothing (no media query or resize says it changed), so this stands for the ratio a window opened
 * with, never for a change while it runs: for that, `moveToScreenOfRatio`. A popout window is a page of its own: setting
 * the ratio of the page that opened it leaves the popout's as it was.
 */
export async function emulatePixelRatio(page: Page, ratio: number): Promise<void> {
	const size = await page.evaluate(() => [window.innerWidth, window.innerHeight] as const);
	const session = await page.context().newCDPSession(page);
	await session.send('Emulation.setDeviceMetricsOverride', {
		width: size[0],
		height: size[1],
		deviceScaleFactor: ratio,
		mobile: false,
	});
	// Kept attached: an override lasts as long as the session that set it.
}

/**
 * Move `page`'s browser window onto a screen of its own of device pixel ratio `ratio` (DevTools' `Emulation.addScreen`
 * and `Browser.setWindowBounds`), at `size` in CSS pixels, as a person drags a window to another monitor: the window's
 * ratio changes while it runs, and it is told so. Only for a context made with `viewport: null`, whose windows report
 * their screen's ratio; a context that emulates a viewport keeps its own. The screen's id, for `removeScreens`.
 */
export async function moveToScreenOfRatio(
	page: Page,
	ratio: number,
	size: { width: number; height: number },
): Promise<string> {
	const session = await page.context().newCDPSession(page);
	const { windowId } = await session.send('Browser.getWindowForTarget');
	// Each screen to the right of every other, its size in device pixels, with room around the window.
	const { screenInfos } = await session.send('Emulation.getScreenInfos');
	const right = Math.max(...screenInfos.map((info) => info.left + info.width));
	const { screenInfo } = await session.send('Emulation.addScreen', {
		left: right,
		top: 0,
		width: (size.width + 200) * ratio,
		height: (size.height + 200) * ratio,
		devicePixelRatio: ratio,
	});
	const bounds = { left: screenInfo.left + 20, top: screenInfo.top + 20, ...size };
	await session.send('Browser.setWindowBounds', { windowId, bounds });
	// Moved across screens of other ratios, the window keeps its size in device pixels, as a desktop's does: sized
	// again on its new screen, it is `size` there.
	await session.send('Browser.setWindowBounds', { windowId, bounds });
	await session.detach();
	return screenInfo.id;
}

/** Remove the screens `moveToScreenOfRatio` added, so no later test's window meets them. */
export async function removeScreens(page: Page, ids: readonly string[]): Promise<void> {
	const session = await page.context().newCDPSession(page);
	for (const screenId of ids) await session.send('Emulation.removeScreen', { screenId });
	await session.detach();
}

/**
 * The width across, in CSS pixels, of the dots a canvas draws on its own: of each patch of coloured pixels in the middle
 * half of it that stands alone and as wide as it is tall (a point no other overlaps), the median. Read from a
 * screenshot at the page's CSS scale, so a canvas drawing at another pixel ratio is measured in the same pixels; null
 * when it draws no such dot.
 */
export async function dotWidth(page: Page, canvas: Locator): Promise<number | null> {
	await expect(canvas).toBeVisible();
	const png = await canvas.screenshot({ scale: 'css' });
	return page.evaluate(
		async (bytes) => {
			const bitmap = await createImageBitmap(
				new Blob([new Uint8Array(bytes)], { type: 'image/png' }),
			);
			const [w, h] = [Math.floor(bitmap.width / 2), Math.floor(bitmap.height / 2)];
			const scratch = new OffscreenCanvas(w, h);
			const context = scratch.getContext('2d');
			if (!context) return null;
			context.drawImage(bitmap, -bitmap.width / 4, -bitmap.height / 4);
			const { data } = context.getImageData(0, 0, w, h);
			const coloured = (i: number): boolean => {
				const rgb = [data[i * 4] ?? 0, data[i * 4 + 1] ?? 0, data[i * 4 + 2] ?? 0];
				return Math.max(...rgb) - Math.min(...rgb) > 60;
			};
			const seen = new Uint8Array(w * h);
			const widths: number[] = [];
			for (let start = 0; start < w * h; start++) {
				if (seen[start] || !coloured(start)) continue;
				let [x0, x1, y0, y1] = [w, -1, h, -1];
				let edge = false;
				const stack = [start];
				seen[start] = 1;
				while (stack.length > 0) {
					const at = stack.pop()!;
					const [x, y] = [at % w, Math.floor(at / w)];
					[x0, x1, y0, y1] = [Math.min(x0, x), Math.max(x1, x), Math.min(y0, y), Math.max(y1, y)];
					if (x === 0 || y === 0 || x === w - 1 || y === h - 1) edge = true;
					for (const next of [at - 1, at + 1, at - w, at + w]) {
						if (next < 0 || next >= w * h || seen[next]) continue;
						if (Math.abs((next % w) - x) > 1 || !coloured(next)) continue;
						seen[next] = 1;
						stack.push(next);
					}
				}
				const [across, down] = [x1 - x0 + 1, y1 - y0 + 1];
				if (!edge && Math.abs(across - down) <= 1) widths.push(Math.max(across, down));
			}
			if (widths.length === 0) return null;
			widths.sort((a, b) => a - b);
			return widths[Math.floor(widths.length / 2)]!;
		},
		[...png],
	);
}
