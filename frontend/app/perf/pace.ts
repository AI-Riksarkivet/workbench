import type { Locator, Page } from '@playwright/test';

// The frames a canvas shows a second while a gesture is held, and the refreshes it missed: what a person calls its frame
// rate. The readout's own counts (`@workbench/gpu/frame`) are of the frames a canvas drew, and of two drawn between two
// refreshes the page shows one, so this counts the refreshes the browser gave the page (its animation frames) that a
// canvas had drawn for.

/** The refreshes a second headless Chromium paces itself at, having no display: the most frames it can show in one, so
 *  a canvas at this rate kept up, and how much more it could have shown is its frames' CPU and GPU time to say. */
const REFRESHES = 60;

/** What a canvas showed over a stretch of time. */
export interface Pace {
	seconds: number;
	framesShown: number;
	framesPerSecond: number;
	/** The refreshes of that time at which the canvas showed nothing new; of a film, the frames of it not shown. */
	framesMissed: number;
	/** The longest time between two frames shown: whether the missed ones came one by one or as a halt. */
	longestGapMs: number;
}

/** What the page counts (`countFrames`): when each canvas showed a frame, and when the page took a pointer's move or a
 *  wheel's turn. */
interface Counted {
	shown: WeakMap<object, number[]>;
	inputs: number[];
}

/** Count the frames every canvas of the page shows, from its next navigation on. */
export async function countFrames(page: Page): Promise<void> {
	await page.addInitScript(() => {
		// A page before the app's own (about:blank) is no secure context, which WebGPU needs.
		if (!('GPUCanvasContext' in window)) return;
		const counted: Counted = { shown: new WeakMap(), inputs: [] };
		Object.assign(window, { __pace: counted });
		const drawn = new Set<object>();
		const current = GPUCanvasContext.prototype.getCurrentTexture;
		GPUCanvasContext.prototype.getCurrentTexture = function (this: GPUCanvasContext) {
			drawn.add(this.canvas);
			return current.call(this);
		};
		const refresh = (): void => {
			const at = performance.now();
			for (const canvas of drawn) {
				const shown = counted.shown.get(canvas);
				if (shown) shown.push(at);
				else counted.shown.set(canvas, [at]);
			}
			drawn.clear();
			requestAnimationFrame(refresh);
		};
		requestAnimationFrame(refresh);
		for (const kind of ['pointermove', 'wheel'])
			window.addEventListener(kind, () => counted.inputs.push(performance.now()), {
				capture: true,
				passive: true,
			});
	});
}

/** When each of `canvas`'s frames was shown, on `performance.now()`'s clock. */
const framesShown = (canvas: Locator): Promise<number[]> =>
	canvas.evaluate(
		(element) => (window as unknown as { __pace: Counted }).__pace.shown.get(element) ?? [],
	);

/** What `canvas` showed from `from` to `until`, on `performance.now()`'s clock, of every refresh it could have. */
async function paceBetween(canvas: Locator, from: number, until: number): Promise<Pace> {
	const at = (await framesShown(canvas)).filter((time) => time > from && time <= until);
	const seconds = (until - from) / 1000;
	return {
		seconds,
		framesShown: at.length,
		framesPerSecond: at.length / seconds,
		framesMissed: Math.max(0, Math.round(seconds * REFRESHES) - at.length),
		longestGapMs: Math.max(...[...at, until].map((time, i) => time - (at[i - 1] ?? from))),
	};
}

/** What `canvas` showed of a film of `frames` frames, played from its start from `began` until its clock ended: each but
 *  the first, which stood there already. The time is the film's own, from the first new frame shown to the last, since a
 *  sound says it ended some 0.2 s after its film's last frame. */
export async function paceOfFilm(
	canvas: Locator,
	began: number,
	ended: number,
	frames: number,
): Promise<Pace> {
	const at = (await framesShown(canvas)).filter((time) => time >= began && time <= ended);
	const [first, last] = [at[0], at.at(-1)];
	if (first === undefined || last === undefined || last <= first)
		throw new Error('the canvas showed no frame of the film it played');
	const seconds = (last - first) / 1000;
	return {
		seconds,
		framesShown: at.length,
		framesPerSecond: (at.length - 1) / seconds,
		framesMissed: Math.max(0, frames - 1 - at.length),
		longestGapMs: Math.max(...at.slice(1).map((time, i) => time - (at[i] ?? first))),
	};
}

/** What `canvas` showed while `gesture` was held: from the first of its input the page took to the last. */
export async function paceOf(
	page: Page,
	canvas: Locator,
	gesture: () => Promise<void>,
): Promise<Pace> {
	const began = await page.evaluate(() => performance.now());
	await gesture();
	const inputs = await page.evaluate(
		(since) =>
			(window as unknown as { __pace: Counted }).__pace.inputs.filter((time) => time >= since),
		began,
	);
	const [from, until] = [inputs[0], inputs.at(-1)];
	if (from === undefined || until === undefined || until <= from)
		throw new Error('the page took no input from the gesture');
	return paceBetween(canvas, from, until);
}

/** Hold a gesture for `ms`: one `step` for each refresh of the page, told how far into the gesture it is and how long
 *  after the step before. A browser hands a page a hand's moves so, at most once a refresh; sent faster under a
 *  debugger, as here, each arrives on its own and the canvas draws for each (measured: 2.2 times a refresh). */
export async function hold(
	page: Page,
	ms: number,
	step: (at: number, since: number) => Promise<void>,
): Promise<void> {
	const taken: Promise<void>[] = [];
	const began = performance.now();
	for (let last = 0; last < ms;) {
		await page.evaluate(() => new Promise(requestAnimationFrame));
		const at = Math.min(ms, performance.now() - began);
		taken.push(step(at, at - last));
		last = at;
	}
	await Promise.all(taken);
}

/** Where a hand sweeping `reach` pixels to either side at 600 a second is, `at` milliseconds in. */
export function sweep(at: number, reach: number): number {
	const along = (at * 0.6) % (4 * reach);
	if (along < reach) return along;
	return along < 3 * reach ? 2 * reach - along : along - 4 * reach;
}
