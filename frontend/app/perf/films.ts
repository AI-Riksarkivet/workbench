import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import type { CopiedCanvas } from '../src/lib/gpu/perf.ts';
import {
	FILM_TASK,
	filmFrame,
	filmState,
	frameDrawn,
	leaveFilm,
	openFilm,
	serveTestFilm,
	setSpeed,
	settled,
	shownSeq,
	steady,
	step,
	watchPlaying,
	type FilmState,
	type Seen,
} from '../e2e/films';
import { ipc } from '../e2e/mock-annotations';
import { copyReadings } from '../e2e/readings';
import { person, signIn } from '../e2e/session';
import { caseBegan, OUT, write as writeReading } from './reading.ts';

// The readings of a video on the app's own decoder (ADR 0045; `films.config.ts`, `make perf-readings`): what the browser
// suite's films cost on this machine's GPU, and what a film outside git costs, each case written as one JSON under
// `PERF_OUT/<commit>/films/`. How near the clock the picture is, how long a step takes and how a refill is spread depend
// on the hardware and the host's load: recorded, never gated on (`e2e/film.spec.ts` holds what they guarantee).
//
// - `PERF_FILMS`: a folder of the long films `scripts/test_films.py --long <seconds> <dir>` writes (`long.mp4`,
//   `long.webm`) and the large ones of `--sized <dir>` (`1080p.mp4`, `2160p.mp4`); their cases are skipped without it.
// - `PERF_FILM`: a film's path outside git, and `PERF_FILM_BASE` its time base (1/25 by default), for the refill and the
//   far-jump cases; skipped without it. `PERF_LATENCIES` (`0,20,50` by default) are the delays in ms the far-jump case
//   gives each of the app's reads in turn, as a store across a network takes to its first byte.

const FILMS = process.env.PERF_FILMS;
const FILM = process.env.PERF_FILM;
const FILM_BASE = process.env.PERF_FILM_BASE ?? '1/25';
const LATENCIES = (process.env.PERF_LATENCIES ?? '0,20,50').split(',').map(Number);
/** The canvas the films task draws its film on, by the name its readout carries. */
const VIDEO_CANVAS = 'labeling canvas (video)';

const write = (name: string, what: string, body: Record<string, unknown>): void =>
	writeReading(name, what, body, join(OUT, 'films'));

const sorted = (values: number[]): number[] => [...values].sort((a, b) => a - b);
const quantile = (values: number[], q: number): number | null =>
	values.length === 0 ? null : (sorted(values)[Math.floor((values.length - 1) * q)] ?? null);
const spread = (values: number[]) => ({
	count: values.length,
	p5: quantile(values, 0.05),
	median: quantile(values, 0.5),
	p95: quantile(values, 0.95),
	max: values.length === 0 ? null : Math.max(...values),
});

/** How far the element's own time moves at once while playing, in seconds: the median of its changes between animation
 *  frames. Chromium moves it as it hands sound to the output, not every animation frame, so the moment heard lies
 *  anywhere from it to one such step on. */
function elementStep(seen: Seen): number {
	const steps: number[] = [];
	for (let i = 1; i < seen.length; i += 1) {
		const d = (seen[i]?.element ?? 0) - (seen[i - 1]?.element ?? 0);
		if (d > 0) steps.push(d);
	}
	return quantile(steps, 0.5) ?? 0;
}

/** The share of the steady animation frames at which the frame drawn is the one whose interval holds the moment heard
 *  (the element's time less the film's time the sound's latency covers), within the element's own step and 4 ms. */
function onTheClock(seen: Seen): number {
	const slack = elementStep(seen) + 0.004;
	const judged = steady(seen).filter((s) => s.start !== null && s.length !== null);
	const heard = judged.filter((s) => {
		const t = s.element - s.latency * s.rate;
		return t >= (s.start ?? 0) - slack && t < (s.start ?? 0) + (s.length ?? 0) + slack;
	});
	return heard.length / Math.max(1, judged.length);
}

/** In the first half second after a press, the share of the animation frames at which the frame drawn is within a frame
 *  of the moment heard, never before where playing began: as the sound starts the element's own time is uneven
 *  (measured in the suite's Chromium at 1×: it moved 7 ms, stood still, moved 12 ms, stood still for 50 ms, then went
 *  on in even steps of 16.5 ms), and the clock, which never steps back, may lead it by up to a frame then. */
function startingOnTheClock(seen: Seen): number {
	const slack = elementStep(seen) + 0.004;
	const judged = seen.filter((s) => s.wall < 500 && s.start !== null && s.length !== null);
	const held = judged.filter((s) => {
		const t = Math.max(s.from, s.element - s.latency * s.rate);
		const length = s.length ?? 0;
		return t >= (s.start ?? 0) - length - slack && t < (s.start ?? 0) + 2 * length + slack;
	});
	return held.length / Math.max(1, judged.length);
}

/** How far the moment the clock named is from the moment heard, in milliseconds of the film, over the steady animation
 *  frames. Each reading of the element is late by anything up to its own step, and by more on a loaded host. */
const clockLessHeard = (seen: Seen) =>
	spread(steady(seen).flatMap((s) => (s.clock === null ? [] : [s.clock * 1000])));

/** The steps' times, inside the ring and decoded (cold), against the budgets of `docs/design/renderer.md` §6.2. */
function stepTimes(state: FilmState) {
	const warm = state.steps.filter((s) => s.inRing).map((s) => s.ms);
	const cold = state.steps.filter((s) => !s.inRing).map((s) => s.ms);
	return {
		insideTheRingMs: { ...spread(warm), budgetP95: 50 },
		coldMs: { ...spread(cold), budgetP95: 250 },
	};
}

test.beforeEach(async ({ context }) => {
	caseBegan();
	await signIn(context, person('Annotator'));
});

/** The film the page has open, of `fps` frames a second, played 3 s at 0.5, 1 and 2×. Its frame rate is over the time its
 *  clock moved, not the moment from the press to the first of its sound. */
async function playedAtEachSpeed(page: Page, fps: number): Promise<Record<string, unknown>> {
	const rates: Record<string, unknown> = {};
	for (const rate of [0.5, 1, 2]) {
		await setSpeed(page, rate);
		const start = await filmState(page);
		await page.keyboard.press(' ');
		const seen = await watchPlaying(page, 3000);
		await page.keyboard.press(' ');
		const end = await filmState(page);
		const drawn = end.drawnPlaying - start.drawnPlaying;
		const moved = ((seen.at(-1)?.element ?? 0) - (seen[0]?.from ?? 0)) / rate;
		rates[`${rate}×`] = {
			filmFramesPerSecond: fps * rate,
			framesPerSecond: drawn / moved,
			animationFrames: seen.length,
			framesDrawn: drawn,
			framesSkipped: end.skipped - start.skipped,
			namedBeforeDecoded: end.missed - start.missed,
			steadyOnTheClock: onTheClock(seen),
			startingWithinAFrame: startingOnTheClock(seen),
			clockLessHeardMs: clockLessHeard(seen),
			elementStepMs: elementStep(seen) * 1000,
		};
		await settled(page);
	}
	return rates;
}

test('playing', async ({ page }) => {
	await openFilm(page, 'bframes.mp4', '1/30');
	write(
		'playing',
		'bframes.mp4 played 3 s at 0.5, 1 and 2×: the frames drawn a second, drawn, skipped and named before they were decoded; the share of the animation frames from half a second on whose frame drawn is the one heard; the share as the sound started within a frame of it; and the clock less the moment heard',
		{ rates: await playedAtEachSpeed(page, 30) },
	);
});

test('starts', async ({ page }) => {
	const films: Record<string, unknown> = {};
	for (const [name, base] of [
		['bframes.mp4', '1/30'],
		['trimmed.mp4', '1/30'],
		['delayed.mp4', '1/30'],
		['uneven.webm', '1/1000'],
	] as const) {
		await openFilm(page, name, base);
		const shares: number[] = [];
		for (let place = 0; place < 20; place += 1) {
			await setSpeed(page, [0.5, 1, 2][place % 3] ?? 1);
			await page.keyboard.press(' ');
			shares.push(startingOnTheClock(await watchPlaying(page, 150 + ((place * 37) % 200))));
			await page.keyboard.press(' ');
			await settled(page);
		}
		films[name] = spread(shares);
		await leaveFilm(page);
	}
	write(
		'starts',
		'each film started 20 times at 0.5, 1 and 2× in turn, played 150 to 350 ms: the share of the animation frames, as each start began, within a frame of the moment heard',
		{ films },
	);
});

test('lead', async ({ page }) => {
	await openFilm(page, 'bframes.mp4', '1/30');
	// A click first, so the page may make the sound's context, which reads the output latency.
	await page.getByTestId('clock-frame').click();
	await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
	await page.keyboard.press(' ');
	const seen = await watchPlaying(page, 3000);
	await page.keyboard.press(' ');
	const { latency } = await filmState(page);
	write(
		'lead',
		'bframes.mp4 played 3 s at 1×: how far after the element’s time less the sound’s latency the frame drawn starts, and the clock less the element’s time less the latency, in ms',
		{
			outputLatencyS: latency,
			pictureLeadMs: spread(seen.flatMap((s) => (s.lead === null ? [] : [s.lead * 1000]))),
			clockLessHeardMs: spread(seen.flatMap((s) => (s.clock === null ? [] : [s.clock * 1000]))),
		},
	);
});

test('steps', async ({ page }) => {
	const films: Record<string, unknown> = {};
	for (const [name, base] of [
		['bframes.mp4', '1/30'],
		['uneven.webm', '1/1000'],
	] as const) {
		await openFilm(page, name, base);
		await step(page, 20);
		await step(page, 100);
		await step(page, -100);
		films[name] = stepTimes(await filmState(page));
		await leaveFilm(page);
	}
	write(
		'steps',
		'20 steps on, then 100 on and 100 back: each step’s time inside the ring and decoded, against the budgets of docs/design/renderer.md §6.2 (≤ 50 ms p95 inside the ring, ≤ 250 ms p95 cold)',
		{ films },
	);
});

for (const name of ['long.mp4', 'long.webm']) {
	test(`long film ${name}`, async ({ page, context }) => {
		test.skip(FILMS === undefined, 'PERF_FILMS names no folder of long films');
		test.skip(!existsSync(`${FILMS}/${name}`), `PERF_FILMS holds no ${name}`);
		const cdp = await context.newCDPSession(page);
		await cdp.send('Performance.enable');
		const heapMiB = async () => {
			const { metrics } = await cdp.send('Performance.getMetrics');
			return Math.round((metrics.find((m) => m.name === 'JSHeapUsedSize')?.value ?? 0) / 2 ** 20);
		};
		await serveTestFilm(page, `${FILMS}/${name}`, '1/25', { chunk: 8 * 2 ** 20 });
		const asked = Date.now();
		await page.goto(FILM_TASK);
		await expect(filmFrame(page)).toHaveAttribute('data-path', 'decoded', { timeout: 120_000 });
		await frameDrawn(page, 120_000);
		const first = { ms: Date.now() - asked, heapMiB: await heapMiB() };
		const length = await page
			.getByTestId('film-clock')
			.evaluate((el: HTMLMediaElement) => el.duration);
		// Ten seconds before the end: the frame there, reached from the first frame. The element's clock is put a second
		// past it, and one key a second back makes the app seek its frame.
		const target = Math.floor((length - 10) * 25) / 25;
		const before = Date.now();
		await page.getByTestId('film-clock').evaluate((el: HTMLMediaElement, at) => {
			el.currentTime = at;
		}, target + 1);
		await page.keyboard.press('Shift+ArrowLeft');
		await expect
			.poll(async () => (await filmState(page)).shown?.seconds ?? -1, { timeout: 300_000 })
			.toBeCloseTo(target, 3);
		const end = { ms: Date.now() - before, heapMiB: await heapMiB() };
		const state = await filmState(page);
		write(
			`long-${name.replace('.', '-')}`,
			`${name}: the time and the JS heap to its first frame and to the exact frame ten seconds before its end`,
			{
				lengthS: length,
				firstFrame: first,
				frameNearTheEnd: { atS: target, ...end },
				ring: state.ring,
				decoder: state.shape,
			},
		);
	});
}

for (const name of ['1080p.mp4', '2160p.mp4']) {
	test(`large film ${name}`, async ({ page }) => {
		test.skip(FILMS === undefined, 'PERF_FILMS names no folder of the large films');
		test.skip(!existsSync(`${FILMS}/${name}`), `PERF_FILMS holds no ${name}`);
		await serveTestFilm(page, `${FILMS}/${name}`, '1/30', { chunk: 8 * 2 ** 20 });
		await page.goto(FILM_TASK);
		await frameDrawn(page, 120_000);
		// A cold step at 4K decodes as many as a group's frames, in software on a machine with no decoder for it.
		await step(page, 100, 30_000);
		await step(page, -100, 30_000);
		const state = await filmState(page);
		await settled(page);
		write(
			`large-${name.replace('.', '-')}`,
			`${name}: 100 steps on and 100 back: the ring, the decoder's queue and each step's time; then played 3 s at 0.5, 1 and 2× (rates)`,
			{
				size: `${state.width}×${state.height}`,
				ring: state.ring,
				queueMax: state.stats.maxQueue,
				...stepTimes(state),
				rates: await playedAtEachSpeed(page, 30),
			},
		);
	});
}

/** The window of frames a canvas's readings are over (`perf-stats.ts`'s `WINDOW`). */
const WINDOW = 240;

/** That many frames drawn by the video's stage, each its view moved half a CSS pixel and back, which copy nothing: the
 *  readout's window then holds no frame from before, so what follows is read on its own. */
async function emptyWindow(page: Page): Promise<void> {
	await page.evaluate(async (frames) => {
		const view = (globalThis as unknown as { __workbenchStageView: (v: unknown) => number })
			.__workbenchStageView;
		for (let i = 0; i < frames; i += 1) {
			await new Promise((done) => requestAnimationFrame(done));
			view({ zoom: 1, panX: 64 + (i % 2) * 0.5, panY: 72 });
		}
	}, WINDOW);
}

/** The video canvas's costliest frame of the readout's window, and its totals since it started. */
async function videoCanvas(page: Page) {
	const reading = (await copyReadings(page)).canvases.find((c) => c.name === VIDEO_CANVAS);
	if (!reading) throw new Error(`the page's readings hold no canvas named ${VIDEO_CANVAS}`);
	return reading;
}

/** What the video canvas drew since `before` (its readings then, none for the open) and from `since` on
 *  (`performance.now()`): the costliest frame of its window, its totals, and its slowest stall. */
const costliest = (now: CopiedCanvas, before: CopiedCanvas | null, since: number) => ({
	frames: now.frames - (before?.frames ?? 0),
	uploadCallsMax: now.phases.upload.calls?.max ?? null,
	uploadBytesMax: now.phases.upload.bytes?.max ?? null,
	uploadMsMax: now.phases.upload.ms?.max ?? null,
	cpuMsMax: now.cpuMs?.max ?? null,
	doneMsMax: now.phases.done.ms?.max ?? null,
	uploadCalls: now.phases.upload.totalCalls - (before?.phases.upload.totalCalls ?? 0),
	uploadBytes: now.phases.upload.totalBytes - (before?.phases.upload.totalBytes ?? 0),
	stalls: now.stalls.count - (before?.stalls.count ?? 0),
	slowestStall:
		[...now.stalls.recent].filter((s) => s.at >= since).sort((a, b) => b.cpuMs - a.cpuMs)[0] ??
		null,
});

/** At each animation frame the decoder was fed in, from the `from`th on: the frames it gave out, and the megabytes of
 *  frames fed. */
function pacedSince(state: FilmState, from: number) {
	const outputs = state.outputsPerFrame.slice(from);
	const fed = state.fedBytesPerFrame.slice(from).map((b) => Math.round((b / 2 ** 20) * 10) / 10);
	return {
		maxOutputsPerFrame: Math.max(0, ...outputs),
		outputsPerFrame: outputs,
		fedMiBPerFrame: fed,
	};
}

/** `tracks` tracks of `keyframes` keyframes each over the 150 frames of `hd.mp4` (1920 × 1080, 1/30), wandering over
 *  the picture: the rows the annotator would answer, built here. */
function trackRows(tracks: number, keyframes: number) {
	const rows = [];
	for (let t = 0; t < tracks; t += 1)
		for (let k = 0; k < keyframes; k += 1) {
			const frame = Math.floor((149 * k) / Math.max(1, keyframes - 1));
			rows.push({
				id: `t${t}k${k}`,
				shape_type: 'bbox',
				x: ((t * 97 + k * 13) % 1700) + 10,
				y: ((t * 53 + k * 7) % 900) + 10,
				width: 40 + (t % 7) * 10,
				height: 30 + (t % 5) * 10,
				rotation: 0,
				polygon: [],
				time_start: frame,
				time_end: frame,
				time_base_num: 1,
				time_base_den: 30,
				text: '',
				parent_id: '',
				char_start: null,
				char_end: null,
				label: 'cart',
				status: 'accepted',
				source: 'human',
				reviewer: '',
				confidence: null,
				uncertainty: null,
				model_version: '',
				group: `trk-${t}`,
				metadata: '',
				links: '',
			});
		}
	return rows;
}

test('tracks', async ({ page }) => {
	// Every write into a storage buffer (records, style tables), and the long animation frames with their scripts.
	await page.addInitScript(() => {
		const seen = { storageCalls: 0, storageBytes: 0, longFrames: [] as unknown[] };
		Object.assign(window, { __tracks: seen });
		const write = GPUQueue.prototype.writeBuffer;
		GPUQueue.prototype.writeBuffer = function (this: GPUQueue, ...args: Parameters<typeof write>) {
			const [buffer, , data, dataOffset, size] = args;
			if (buffer.usage & GPUBufferUsage.STORAGE) {
				seen.storageCalls += 1;
				seen.storageBytes += size ?? data.byteLength - (dataOffset ?? 0);
			}
			return write.apply(this, args);
		} as typeof write;
		new PerformanceObserver((list) => {
			for (const entry of list.getEntries()) {
				const frame = entry as PerformanceEntry & {
					blockingDuration: number;
					renderStart: number;
					styleAndLayoutStart: number;
					scripts: { sourceURL: string; duration: number; invoker: string }[];
				};
				seen.longFrames.push({
					at: frame.startTime,
					ms: frame.duration,
					blockingMs: frame.blockingDuration,
					renderStartMs: frame.renderStart - frame.startTime,
					styleAndLayoutMs:
						frame.styleAndLayoutStart > 0
							? frame.startTime + frame.duration - frame.styleAndLayoutStart
							: 0,
					scripts: frame.scripts.map((x) => ({
						url: x.sourceURL,
						ms: x.duration,
						invoker: x.invoker,
					})),
				});
			}
		}).observe({ type: 'long-animation-frame', buffered: false });
	});
	type Seen = { storageCalls: number; storageBytes: number; longFrames: { at: number }[] };
	const seen = () => page.evaluate(() => (window as unknown as { __tracks: Seen }).__tracks);
	const cases: Record<string, unknown> = {};
	for (const [tracks, keyframes] of [
		[20, 30],
		[1000, 100],
	] as const) {
		await serveTestFilm(page, 'hd.mp4', '1/30');
		const labels = Buffer.from(ipc(trackRows(tracks, keyframes), [], { time_base: '1/30' }));
		await page.route('**/api/annotations/**', async (route) => {
			if (route.request().method() !== 'GET' || route.request().url().includes('/versions'))
				return route.fallback();
			await route.fulfill({
				body: labels,
				headers: {
					'content-type': 'application/vnd.apache.arrow.stream',
					'x-annotations-version': '0',
				},
			});
		});
		await page.goto(`${FILM_TASK}&perf=1`);
		await expect(filmFrame(page)).toHaveAttribute('data-path', 'decoded', { timeout: 120_000 });
		await expect(page.getByTestId('temporal-canvas')).toHaveAttribute('data-ready', 'true', {
			timeout: 120_000,
		});
		await frameDrawn(page, 120_000);
		await settled(page);
		await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
		// The readout's window emptied by frames that copy nothing, then the film played once from its start to its end
		// (149 frames): the window's distributions are of the playing frames and those empty ones alone, none of the
		// opening's.
		await emptyWindow(page);
		const before = await seen();
		const since = await page.evaluate(() => performance.now());
		const start = await filmState(page);
		await page.keyboard.press(' ');
		await page.getByTestId('film-clock').evaluate(
			(el: HTMLMediaElement) =>
				new Promise<void>((done) => {
					if (el.ended) done();
					else el.addEventListener('ended', () => done(), { once: true });
				}),
		);
		const after = await seen();
		const end = await filmState(page);
		const canvas = await videoCanvas(page);
		cases[`${tracks} tracks of ${keyframes} keyframes`] = {
			rows: tracks * keyframes,
			framesDrawn: end.drawnPlaying - start.drawnPlaying,
			framesSkipped: end.skipped - start.skipped,
			cpuMs: canvas.cpuMs,
			budgetCpuP99Ms: 1,
			prepareMs: canvas.phases.prepare.ms,
			uploadMs: canvas.phases.upload.ms,
			encodeMs: canvas.phases.encode.ms,
			uploadCallsPerFrame: canvas.phases.upload.calls,
			uploadBytesPerFrame: canvas.phases.upload.bytes,
			storageWrites: {
				calls: after.storageCalls - before.storageCalls,
				bytes: after.storageBytes - before.storageBytes,
			},
			drawn: canvas.drawn,
			longAnimationFrames: after.longFrames
				.slice(before.longFrames.length)
				.filter((f) => f.at >= since),
		};
		await leaveFilm(page);
		await page.unrouteAll({ behavior: 'ignoreErrors' });
	}
	write(
		'tracks',
		'hd.mp4 (1920 × 1080, 150 frames at 30 a second) played once from its start to its end, after frames that copy nothing emptied the readout’s window, with 20 tracks of 30 keyframes, then 1,000 of 100, the rows built in the test: the video canvas’s CPU a frame (prepare + upload + encode) over its window, its uploads a frame, the writes into storage buffers while it played (records and style tables; the playhead is a uniform), what it drew, and the long animation frames with their scripts',
		{ cases },
	);
});

test('refill', async ({ page }) => {
	test.skip(FILM === undefined, 'PERF_FILM names no film');
	const film = FILM ?? '';
	const [num = 1, den = 25] = FILM_BASE.split('/').map(Number);
	const fps = den / num;
	await serveTestFilm(page, film, FILM_BASE, { chunk: 8 * 2 ** 20 });
	const asked = Date.now();
	await page.goto(`${FILM_TASK}&perf=1`);
	await expect(filmFrame(page)).toHaveAttribute('data-path', 'decoded', { timeout: 120_000 });
	await frameDrawn(page, 120_000);
	const openedMs = Date.now() - asked;
	let state = await settled(page);
	let canvas = await videoCanvas(page);
	const opened = {
		ms: openedMs,
		...pacedSince(state, 0),
		decoded: state.stats.outputs,
		canvas: costliest(canvas, null, 0),
	};
	await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
	// Five jumps far apart, by a second a press, each to a frame late in its group: the owner's film has a keyframe every
	// 10 s at 6.12 s past each ten, so a whole 15 s past a ten minutes is 8.88 s, 222 frames, into its group.
	const jumps: Record<string, unknown>[] = [];
	let at = 0;
	for (const target of [615, 1215, 1815, 2415, 3015]) {
		await emptyWindow(page);
		const before = await videoCanvas(page);
		const from = state.fedBytesPerFrame.length;
		const outputs = state.stats.outputs;
		const seq = await shownSeq(page);
		const since = await page.evaluate(() => performance.now());
		const began = Date.now();
		for (; at < target; at += 1) await page.keyboard.press('Shift+ArrowRight');
		await expect
			.poll(async () => (await filmState(page)).shown?.seconds ?? -1, { timeout: 120_000 })
			.toBeCloseTo(target, 1);
		const ms = Date.now() - began;
		state = await settled(page);
		canvas = await videoCanvas(page);
		jumps.push({
			toS: target,
			shownS: state.shown?.seconds ?? null,
			changedFrame: (await shownSeq(page)) !== seq,
			ms,
			...pacedSince(state, from),
			decoded: state.stats.outputs - outputs,
			canvas: costliest(canvas, before, since),
		});
	}
	write(
		'refill',
		'a film outside git (PERF_FILM) opened, then jumped by a second a press five times far apart, each to a frame late in its group: per refill, the frames copied into the ring at each animation frame, the frames decoded, and the video canvas’s costliest frame of its window (emptied before each jump by frames that copy nothing) with its upload calls and bytes since the jump began',
		{
			film,
			base: FILM_BASE,
			fps,
			shape: state.shape,
			ring: state.ring,
			adapter: canvas.adapter,
			opened,
			jumps,
		},
	);
});

test('far jumps', async ({ page }) => {
	test.skip(FILM === undefined, 'PERF_FILM names no film');
	const film = FILM ?? '';
	const [num = 1, den = 25] = FILM_BASE.split('/').map(Number);
	const fps = den / num;
	const latencies: Record<string, unknown> = {};
	for (const latency of LATENCIES) {
		const served = await serveTestFilm(page, film, FILM_BASE, { chunk: 8 * 2 ** 20 });
		served.readDelay = latency;
		const asked = Date.now();
		await page.goto(FILM_TASK);
		await expect(filmFrame(page)).toHaveAttribute('data-path', 'decoded', { timeout: 120_000 });
		await frameDrawn(page, 120_000);
		const opened = {
			ms: Date.now() - asked,
			requests: served.requests.filter((r) => !r.media).length,
			bytes: served.requests.filter((r) => !r.media).reduce((sum, r) => sum + r.bytes, 0),
		};
		await settled(page);
		await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
		const length = await page
			.getByTestId('film-clock')
			.evaluate((el: HTMLMediaElement) => el.duration);
		// Five jumps far apart, each one press: the element's clock put a second before the frame, then a second on by the
		// key, so the app seeks that frame alone and reads nothing on the way. Each lands 5.9 s past a whole ten seconds,
		// late in its group in a film keyed every 10 s (the long test film keys on the tens, the owner's 6.12 s past them).
		const jumps: Record<string, unknown>[] = [];
		for (const share of [0.55, 0.15, 0.85, 0.35, 0.7]) {
			const target = Math.round((Math.floor((length * share) / 10) * 10 + 5.9) * fps) / fps;
			await page.getByTestId('film-clock').evaluate((el: HTMLMediaElement, at) => {
				el.currentTime = at;
			}, target - 1);
			const from = served.requests.length;
			const began = Date.now();
			await page.keyboard.press('Shift+ArrowRight');
			await expect
				.poll(async () => (await filmState(page)).shown?.seconds ?? -1, {
					timeout: 120_000,
					intervals: [10],
				})
				.toBeCloseTo(target, 2);
			const ms = Date.now() - began;
			const shown = served.requests.slice(from).filter((r) => !r.media);
			await settled(page);
			const all = served.requests.slice(from).filter((r) => !r.media);
			jumps.push({
				toS: target,
				ms,
				requests: shown.length,
				bytes: shown.reduce((sum, r) => sum + r.bytes, 0),
				settledRequests: all.length,
				settledBytes: all.reduce((sum, r) => sum + r.bytes, 0),
				asked: all.map((r) => [r.from, r.bytes]),
			});
		}
		latencies[`${latency}ms`] = { opened, jumps };
		await leaveFilm(page);
		await page.unrouteAll({ behavior: 'ignoreErrors' });
	}
	write(
		`far-jumps-${(film.split('/').pop() ?? 'film').replace('.', '-')}`,
		'a film outside git (PERF_FILM) opened, then jumped far five times by one press each, every read of the app delayed by each of PERF_LATENCIES in turn: per jump, the time to its frame and the requests and bytes the app asked for by then and once the decoder settled ([first byte, bytes] each)',
		{ film, base: FILM_BASE, latencies },
	);
});
