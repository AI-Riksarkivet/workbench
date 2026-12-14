import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type APIRequestContext, type Page } from '@playwright/test';
import type { PageReadings } from '../src/lib/gpu/perf.ts';
import {
	crowdedTurns,
	LONG_RECORDING,
	serveLongRecording,
	serveTurns,
} from '../e2e/long-recording';
import { copyReadings } from '../e2e/readings';

// The gestures behind the canvases' performance readings (#62): one case each, on the stress items of a running local
// stack (`scripts/stress_items.py`), each written as one JSON under `PERF_OUT/<commit>/`. A case opens its item with
// `perf=1`, does what it measures, and keeps what "Copy readings" copies, once per run. `docs/PERFORMANCE.md` says how
// to read them.
//
// A case that edits claims its item for the time it runs and releases it after, and its page's saves are refused
// before they leave the browser, so the stress items stay as the script made them.

const ROOT = join(import.meta.dirname, '..', '..', '..');
const git = (...args: string[]): string =>
	execFileSync('git', ['-C', ROOT, ...args], { encoding: 'utf8' }).trim();
const COMMIT = git('rev-parse', '--short=8', 'HEAD');
const DIRTY = git('status', '--porcelain', '--', 'frontend') !== '';
const OUT = join(
	process.env.PERF_OUT ?? join(ROOT, 'perf-readings'),
	COMMIT + (DIRTY ? '-dirty' : ''),
);
/** How many times an item is opened for an opening's reading. */
const RUNS = Number(process.env.PERF_RUNS ?? 5);
/** How many edits one editing case makes. */
const EDITS = Number(process.env.PERF_EDITS ?? 10);
/** How many steps a pan takes. */
const PANS = Number(process.env.PERF_PANS ?? 40);
/** How many steps the labeling canvas's pan takes, and how far apart: more than a reading's window of frames (240), so
 *  every frame the reading's distributions are over is one of the pan's, none of the opening's. */
const PAN_STEPS = Number(process.env.PERF_PAN_STEPS ?? 300);
const PAN_STEP_MS = 40;
/** How many wheel steps a zoom takes. */
const ZOOMS = Number(process.env.PERF_ZOOMS ?? 20);
/** The demo corpus `make local` seeds, which declares an atlas and a knowledge graph. */
const CORPUS = process.env.PERF_CORPUS ?? 'lake~demo%24corpus';
/** How many picks the pick case asks for. */
const PICKS = Number(process.env.PERF_PICKS ?? 1000);
/** The scale the pick benchmark's tolerance is taken at: CSS pixels to an image unit, about the item fitted to the
 *  readings' 1600 × 1000 window. */
const PICK_SCALE = Number(process.env.PERF_PICK_SCALE ?? 0.75);
/** The stress items the opening case opens, and those the pan case pans: by default the pictures `scripts/stress_items.py`
 *  makes. Another item of the stress project (a large page scan sent to it) is named here by its task's suffix. */
const OPENED = (process.env.PERF_OPEN ?? 'p500,p5000').split(',').filter(Boolean);
const PANNED = (process.env.PERF_PAN ?? 'p5000').split(',').filter(Boolean);
const ANNOTATOR = '/api/annotator';

interface Stress {
	project: string;
	task: (item: string) => string;
}

/** The stress project of the stack and its items' task ids, as `scripts/stress_items.py` names them. */
async function stress(request: APIRequestContext): Promise<Stress> {
	const listing = await request.get(`${ANNOTATOR}/projects?tenant=local`);
	const { projects } = (await listing.json()) as {
		projects: { project_id: string; slug: string }[];
	};
	const found = projects.find((project) => project.slug === 'perf-stress');
	if (!found)
		throw new Error(
			'the stack has no perf-stress project: run `uv run python scripts/stress_items.py` first',
		);
	return { project: found.project_id, task: (item) => `${found.project_id.slice(0, 12)}-${item}` };
}

const address = (at: Stress, item: string): string =>
	`/projects/${at.project}/tasks/${at.task(item)}?perf=1`;

function write(name: string, what: string, body: Record<string, unknown>): void {
	mkdirSync(OUT, { recursive: true });
	const reading = {
		case: name,
		what,
		commit: COMMIT,
		uncommittedChanges: DIRTY,
		base: test.info().project.use.baseURL,
		headed: test.info().project.use.headless === false,
		viewport: test.info().project.use.viewport,
		...body,
	};
	writeFileSync(join(OUT, `${name}.json`), `${JSON.stringify(reading, null, '\t')}\n`);
}

/**
 * The item's opening reached `settled`. It is waited for in the page, on the span's own User Timing measure: a
 * locator polled while the item opens would run Playwright's own script on the main thread being measured (measured
 * 2026-12-05 on the item of 5,000 shapes: a role locator polled every 250 ms held it for 1.6 s of the opening).
 */
async function opened(page: Page): Promise<void> {
	await page.waitForFunction(
		() => performance.getEntriesByName('workbench.open: settled', 'measure').length > 0,
		undefined,
		{ timeout: 60_000, polling: 'raf' },
	);
}

/** The picture's box on the page. */
async function picture(
	page: Page,
): Promise<{ x: number; y: number; width: number; height: number }> {
	const box = await page.getByTestId('image-stage').first().boundingBox();
	if (!box) throw new Error('the canvas has no box');
	return box;
}

/** Hold the item for the case: claimed while it runs and released after, with every save refused in the browser. */
async function held(
	page: Page,
	request: APIRequestContext,
	task: string,
	work: () => Promise<void>,
): Promise<void> {
	const events = `${ANNOTATOR}/tasks/${task}/events`;
	const state = (
		(await (await request.get(`${ANNOTATOR}/tasks/${task}`)).json()) as { state: string }
	).state;
	if (state === 'unassigned') await request.post(events, { data: { event: 'claim' } });
	await page.route('**/api/annotations/**', (route) =>
		route.request().method() === 'GET' ? route.continue() : route.abort(),
	);
	try {
		await work();
	} finally {
		if (state === 'unassigned') await request.post(events, { data: { event: 'release' } });
	}
}

for (const item of OPENED) {
	test(`open ${item}`, async ({ page, request, browser }) => {
		const at = await stress(request);
		const runs: PageReadings[] = [];
		// One DevTools trace of the first opening, where asked for: the readout's spans are on its timeline.
		const trace = process.env.PERF_TRACE === '1';
		for (let run = 0; run < RUNS; run += 1) {
			// The first opening is cold (nothing of the item in the browser's caches), the second warm.
			const traced = trace && run < 2;
			if (traced) {
				mkdirSync(OUT, { recursive: true });
				const name = `open-${item}-${run === 0 ? 'cold' : 'warm'}.trace.json`;
				await browser.startTracing(page, { path: join(OUT, name) });
			}
			await page.goto('about:blank');
			await page.goto(address(at, item));
			await opened(page);
			if (traced) await browser.stopTracing();
			// The frames after the opening are done before the reading is taken.
			await page.waitForTimeout(1000);
			runs.push(await copyReadings(page));
		}
		write(`open-${item}`, `the stress item ${item} opened ${RUNS} times, each from a new page`, {
			runs,
		});
	});
}

test('edit drag-end p5000', async ({ page, request }) => {
	const at = await stress(request);
	await held(page, request, at.task('p5000'), async () => {
		await page.goto(address(at, 'p5000'));
		await opened(page);
		const box = await picture(page);
		// A press on the picture chooses the smallest shape under it, and a drag of that shape ends in its edit. Points
		// are tried across the picture until enough of them held a shape that moves.
		let edits = 0;
		for (let step = 0; step < 60 && edits < EDITS; step += 1) {
			const x = box.x + box.width * (0.3 + 0.4 * ((step * 7) % 10) * 0.1);
			const y = box.y + box.height * (0.25 + 0.5 * ((step * 3) % 10) * 0.1);
			await page.mouse.click(x, y);
			await page.mouse.move(x, y);
			await page.mouse.down();
			await page.mouse.move(x + 14, y + 10, { steps: 4 });
			await page.mouse.up();
			await page.waitForTimeout(300);
			edits = (await copyReadings(page)).spans.edit.length;
		}
		await page.waitForTimeout(500);
		write(
			'edit-drag-end-p5000',
			'shapes of the stress item p5000 chosen and dragged, each drag ending in one edit',
			{ reading: await copyReadings(page) },
		);
	});
});

test('drag moves p5000', async ({ page, request }) => {
	const at = await stress(request);
	await held(page, request, at.task('p5000'), async () => {
		await page.goto(address(at, 'p5000'));
		await opened(page);
		const box = await picture(page);
		const framesDrawn = async (): Promise<number> =>
			Number(
				await page
					.locator('[data-testid="perf-readout"][data-canvas="labeling canvas"]')
					.getAttribute('data-frames'),
			);
		// A shape chosen and held: then one drag of more pointer moves than a reading's window of frames holds, each move
		// one frame asked for by its own event, so the reading is of the drag's move frames alone; let go after it is read.
		const from = { x: box.x + box.width * 0.5, y: box.y + box.height * 0.5 };
		await page.mouse.click(from.x, from.y);
		await page.mouse.move(from.x, from.y);
		await page.mouse.down();
		const before = await framesDrawn();
		for (let step = 1; step <= PAN_STEPS; step += 1) {
			const along = step % 60;
			await page.mouse.move(from.x + along * 0.5, from.y + along * 0.3);
			await page.waitForTimeout(PAN_STEP_MS);
		}
		const reading = await copyReadings(page);
		const moveFrames = (await framesDrawn()) - before;
		await page.mouse.up();
		// The drag moved a shape (its release is an edit), not the view.
		await page.waitForTimeout(300);
		if ((await copyReadings(page)).spans.edit.length === 0)
			throw new Error('the press held no shape: the drag panned the view');
		if (moveFrames < reading.window)
			throw new Error(
				`the drag drew ${moveFrames} frames, fewer than the ${reading.window} a reading is over: it would hold the opening's`,
			);
		write(
			'drag-moves-p5000',
			`a shape of the stress item p5000 chosen and dragged ${PAN_STEPS} pointer moves ${PAN_STEP_MS} ms apart before it is let go, drawing ${moveFrames} frames, so its reading's ${reading.window} frames are the drag's moves alone`,
			{ moveFrames, reading },
		);
	});
});

test('new shape p5000', async ({ page, request }) => {
	const at = await stress(request);
	await held(page, request, at.task('p5000'), async () => {
		await page.goto(address(at, 'p5000'));
		await opened(page);
		const box = await picture(page);
		for (let step = 0; step < EDITS; step += 1) {
			await page.keyboard.press('b');
			const x = box.x + box.width * (0.3 + 0.04 * step);
			const y = box.y + box.height * 0.45;
			await page.mouse.move(x, y);
			await page.mouse.down();
			await page.mouse.move(x + 30, y + 40, { steps: 4 });
			await page.mouse.up();
			// The class picker opens on the drawn box; its first class.
			const picker = page.getByTestId('class-picker');
			if (await picker.isVisible().catch(() => false))
				await picker.getByRole('option').first().click();
			await page.waitForTimeout(300);
		}
		await page.waitForTimeout(500);
		write(
			'new-shape-p5000',
			`${EDITS} boxes drawn on the stress item p5000 (5,000 shapes, 748 of them masks), each classed`,
			{ reading: await copyReadings(page) },
		);
	});
});

test('picks p5000', async ({ page, request }) => {
	const at = await stress(request);
	await page.goto(address(at, 'p5000'));
	await opened(page);
	await page.waitForTimeout(1000);
	const box = await picture(page);
	// The pointer crosses the picture in a grid of PICKS points with the select tool, each move one pick (the hover's),
	// twice: the first sweep is the page's first picks, the second the same picks again.
	const side = Math.ceil(Math.sqrt(PICKS));
	const counted = async (): Promise<{ picks: number; ms: number }> => {
		const shapes = (await copyReadings(page)).canvases.find(
			(canvas) => canvas.name === 'labeling canvas',
		);
		return {
			picks: Number(shapes?.drawn['shapes: picks'] ?? 0),
			ms: Number(shapes?.drawn['shapes: picks ms'] ?? 0),
		};
	};
	const sweeps: { picks: number; ms: number }[] = [];
	let before = await counted();
	for (let sweep = 0; sweep < 2; sweep += 1) {
		for (let step = 0; step < PICKS; step += 1) {
			const x = box.x + box.width * (0.05 + (0.9 * (step % side)) / side);
			const y = box.y + box.height * (0.05 + (0.9 * Math.floor(step / side)) / side);
			await page.mouse.move(x, y);
		}
		const after = await counted();
		sweeps.push({ picks: after.picks - before.picks, ms: after.ms - before.ms });
		before = after;
	}
	write(
		'picks-p5000',
		`${PICKS} pointer moves across the item of 5,000 shapes, each one pick, swept twice`,
		{ sweeps, reading: await copyReadings(page) },
	);
});

test('pick benchmark p5000', async ({ page, request }) => {
	const at = await stress(request);
	const task = at.task('p5000');
	const { source } = (await (await request.get(`${ANNOTATOR}/tasks/${task}`)).json()) as {
		source: { keys: string[]; where: string };
	};
	const query = new URLSearchParams({ project: at.project, task, dataset: source.where });
	const answer = await request.get(`${ANNOTATOR}/api/annotations/${source.keys[0]}?${query}`);
	const bytes = [...(await answer.body())];
	// The canvas's own column reader and index, bundled as they are in git, in a page of their own.
	mkdirSync(OUT, { recursive: true });
	const bundle = join(OUT, 'pick-bench.js');
	execFileSync('bun', [
		'build',
		join(import.meta.dirname, 'pick-bench.entry.ts'),
		'--outfile',
		bundle,
		'--minify',
	]);
	await page.goto('about:blank');
	await page.addScriptTag({ content: readFileSync(bundle, 'utf8') });
	const bench = await page.evaluate(
		([body, picks, scale]) =>
			(
				globalThis as unknown as {
					pickBenchmark: (b: Uint8Array, p: number, r: number, s: number) => unknown;
				}
			).pickBenchmark(new Uint8Array(body), picks, 5, scale),
		[bytes, PICKS, PICK_SCALE] as const,
	);
	write(
		'pick-benchmark-p5000',
		`${PICKS} picks back to back, five times, over the label table of the item of 5,000 shapes, at a scale of ${PICK_SCALE} CSS pixels to an image unit`,
		{ benchmark: bench },
	);
});

for (const item of PANNED) {
	test(`pan ${item}`, async ({ page, request }) => {
		const at = await stress(request);
		await page.goto(address(at, item));
		await opened(page);
		await page.waitForTimeout(1000);
		await page.getByRole('button', { name: 'Pan', exact: true }).click();
		const box = await picture(page);
		const from = { x: box.x + box.width * 0.5, y: box.y + box.height * 0.5 };
		const framesDrawn = async (): Promise<number> =>
			Number(
				await page
					.locator('[data-testid="perf-readout"][data-canvas="labeling canvas"]')
					.getAttribute('data-frames'),
			);
		await page.mouse.move(from.x, from.y);
		await page.mouse.down();
		const before = await framesDrawn();
		// Steps out and back, each one frame asked for by its own pointer event, more of them than a reading's window
		// holds, so the reading is of the pan's frames alone.
		for (let step = 1; step <= PAN_STEPS; step += 1) {
			const half = PAN_STEPS / 2;
			const along = (step <= half ? step : PAN_STEPS - step) % 60;
			await page.mouse.move(from.x - along * 6, from.y - along * 4);
			await page.waitForTimeout(PAN_STEP_MS);
		}
		await page.mouse.up();
		await page.waitForTimeout(1000);
		const reading = await copyReadings(page);
		const panFrames = (await framesDrawn()) - before;
		if (panFrames < reading.window)
			throw new Error(
				`the pan drew ${panFrames} frames, fewer than the ${reading.window} a reading is over: it would hold the opening's`,
			);
		write(
			`pan-${item}`,
			`${PAN_STEPS} pan steps ${PAN_STEP_MS} ms apart on the stress item ${item}, drawing ${panFrames} frames, so its reading's ${reading.window} frames are the pan's alone`,
			{ panFrames, reading },
		);
	});
}

test('video playing', async ({ page, request }) => {
	const at = await stress(request);
	await page.goto(address(at, 'video'));
	await opened(page);
	// The app's own decoder draws the film (path A′, ADR 0045) and a hidden `<audio>` playing its file is the sound and
	// the clock; a film it does not take keeps the `<video>` element's path. The reading names which.
	const frame = page.locator('[data-testid="video-frame"]:not([data-path="opening"])');
	await frame.waitFor();
	const path = await frame.getAttribute('data-path');
	await page.getByRole('button', { name: 'Play', exact: true }).click();
	// The film is short: it is played from its start to its end, and the reading says how long that was.
	const clock = page.locator(
		path === 'decoded' ? '[data-testid="film-clock"]' : '[data-testid="video-frame"] video',
	);
	const played = await clock.evaluate(
		(el: HTMLMediaElement) =>
			new Promise<{ at: number; seconds: number }>((done) => {
				// Where the clock stands once it ended (on the decoder's path, inside the last frame drawn), and the
				// film's length.
				const answer = () => done({ at: el.currentTime, seconds: el.duration });
				if (el.ended) answer();
				else el.addEventListener('ended', answer, { once: true });
			}),
	);
	// On the decoder's path, what its probe saw (`#lib/media/video/test-hooks.ts`), where the build carries it (one for
	// the suite or for development): the frames drawn while playing, those the clock passed undrawn, and those it named
	// before they were decoded. The element's own count on its path.
	const frames = await page.evaluate(() => {
		const films = (globalThis as { __workbenchFilms?: () => Record<string, unknown>[] })
			.__workbenchFilms;
		const film = films?.()[0];
		if (film)
			return {
				drawnPlaying: film.drawnPlaying,
				skipped: film.skipped,
				missed: film.missed,
				plays: film.plays,
			};
		const video = document.querySelector('[data-testid="video-frame"] video');
		if (!(video instanceof HTMLVideoElement)) return null;
		const { totalVideoFrames, droppedVideoFrames } = video.getVideoPlaybackQuality();
		return { totalVideoFrames, droppedVideoFrames };
	});
	write(
		'video-playing',
		'the stress video (20 tracks of 30 keyframes) played from its start to its end',
		{
			path,
			played,
			frames,
			reading: await copyReadings(page),
		},
	);
});

/** The demo's recordings (`make local` seeds them), one of which the long recording is routed over. */
const RECORDINGS = process.env.PERF_RECORDINGS ?? 'lake~demo%24recordings';

test('recording 3h', async ({ page }) => {
	// Three hours of sound over the first demo recording (`e2e/long-recording.ts`): its waveform, the viewer's most
	// buckets, generated; its media a WAV of that length. Every main-thread task over 50 ms is kept (`longtask`), and
	// three moments: when the waveform's bytes had arrived (the response's end), when the strip first called itself
	// ready, and when the first frame that drew the waveform was submitted (the strip's own mark, `workbench.waveform
	// drawn`). The last less the first is what the page spends from the bytes to the picture: parsing the answer,
	// building the levels, their upload and one frame.
	await serveLongRecording(page);
	// Its speakers lane holds fifty thousand turns (`crowdedTurns`), so a view's blocks are part of what is timed.
	await serveTurns(page, crowdedTurns());
	await page.addInitScript(() => {
		const kept = { longTasks: [] as { start: number; ms: number }[], peaksAt: 0, readyAt: 0 };
		Object.assign(window, { __recording: kept });
		new PerformanceObserver((list) => {
			for (const entry of list.getEntries())
				kept.longTasks.push({ start: entry.startTime, ms: entry.duration });
		}).observe({ type: 'longtask', buffered: true });
		new PerformanceObserver((list) => {
			for (const entry of list.getEntries())
				if (entry.name.endsWith('/peaks'))
					kept.peaksAt = (entry as PerformanceResourceTiming).responseEnd;
		}).observe({ type: 'resource', buffered: true });
		new MutationObserver(() => {
			if (
				kept.readyAt === 0 &&
				document.querySelector('[data-testid="time-strip"][data-ready="true"]')
			)
				kept.readyAt = performance.now();
		}).observe(document, { subtree: true, attributes: true, childList: true });
	});
	await page.goto(`/datasets/${RECORDINGS}?perf=1`);
	await page.getByRole('list', { name: 'Documents' }).getByRole('button').first().click();
	const strip = page.getByTestId('time-strip');
	await strip.and(page.locator('[data-ready="true"]')).waitFor({ timeout: 60_000 });
	const pause = page.getByRole('button', { name: 'Pause' });
	if (await pause.isVisible().catch(() => false)) await pause.click();
	await page.waitForTimeout(1000);
	const opened = await copyReadings(page);
	const box = await strip.boundingBox();
	if (!box) throw new Error('the time strip has no box');
	const at = { x: box.x + box.width * 0.5, y: box.y + 40 };
	await page.mouse.move(at.x, at.y);
	const wheel = async (dx: number, dy: number, modifier: 'Shift' | 'Control'): Promise<void> => {
		await page.keyboard.down(modifier);
		await page.mouse.wheel(dx, dy);
		await page.keyboard.up(modifier);
		await page.waitForTimeout(100);
	};
	// Zoomed in from the whole recording and out again, then scrolled out and back, each step one frame.
	for (let step = 1; step <= ZOOMS; step += 1)
		await wheel(0, step <= ZOOMS / 2 ? -60 : 60, 'Control');
	for (let step = 0; step < ZOOMS / 2; step += 1) await wheel(0, -60, 'Control');
	for (let step = 1; step <= PANS; step += 1) await wheel(0, step <= PANS / 2 ? 37 : -37, 'Shift');
	await page.waitForTimeout(500);
	const moved = await copyReadings(page);
	// Played for five seconds with the view still: the whole recording shown, so the playhead never leaves it.
	await strip.focus();
	await page.keyboard.press('0');
	await page.waitForTimeout(500);
	const still = await copyReadings(page);
	await page.getByRole('button', { name: 'Play', exact: true }).click();
	await page.waitForTimeout(5000);
	await page.getByRole('button', { name: 'Pause' }).click();
	await page.waitForTimeout(500);
	const played = await copyReadings(page);
	const kept = await page.evaluate(() => ({
		...(
			window as unknown as {
				__recording: { longTasks: unknown[]; peaksAt: number; readyAt: number };
			}
		).__recording,
		drawnAt: performance.getEntriesByName('workbench.waveform drawn')[0]?.startTime ?? null,
	}));
	write(
		'recording-3h',
		`a recording of ${LONG_RECORDING.seconds} s (${LONG_RECORDING.buckets} waveform buckets, 50,001 speaker turns) in the dataset's player: opened, zoomed ${ZOOMS} steps in and out and ${ZOOMS / 2} in, scrolled ${PANS} steps of 37 pixels, then played 5 s with the whole recording shown`,
		{
			waveform: {
				bytesArrivedAt: kept.peaksAt,
				stripReadyAt: kept.readyAt,
				readyAfterBytesMs: kept.readyAt - kept.peaksAt,
				firstFrameDrawnAt: kept.drawnAt,
				drawnAfterBytesMs: kept.drawnAt === null ? null : kept.drawnAt - kept.peaksAt,
			},
			longTasks: kept.longTasks,
			opened,
			moved,
			still,
			played,
		},
	);
});

/**
 * Pan the canvas the readout `name` is on, then zoom it: `PANS` drag steps out and back, then `ZOOMS` wheel steps in and
 * out, each 100 ms apart and each one frame asked for by its own event. Shift is held through the drag, with which the
 * atlas pans (its plain drag draws a lasso); the graph pans with or without it.
 */
async function panAndZoom(page: Page, name: string): Promise<void> {
	const readout = page.locator(`[data-testid="perf-readout"][data-canvas="${name}"]`);
	await readout.waitFor();
	// The canvas the readout is drawn over: the first beside it in the nearest box holding one.
	const canvas = readout.locator('xpath=ancestor::*[.//canvas][1]//canvas').first();
	const box = await canvas.boundingBox();
	if (!box) throw new Error('the canvas has no box');
	const from = { x: box.x + box.width * 0.5, y: box.y + box.height * 0.5 };
	await page.mouse.move(from.x, from.y);
	await page.keyboard.down('Shift');
	await page.mouse.down();
	for (let step = 1; step <= PANS; step += 1) {
		const along = step <= PANS / 2 ? step : PANS - step;
		await page.mouse.move(from.x - along * 12, from.y - along * 8);
		await page.waitForTimeout(100);
	}
	await page.mouse.up();
	await page.keyboard.up('Shift');
	for (let step = 1; step <= ZOOMS; step += 1) {
		await page.mouse.wheel(0, step <= ZOOMS / 2 ? -120 : 120);
		await page.waitForTimeout(100);
	}
	await page.waitForTimeout(1000);
}

for (const panel of ['atlas', 'graph']) {
	test(`${panel} pan and zoom`, async ({ page }) => {
		await page.goto(`/datasets/${CORPUS}?max=${panel}&perf=1`);
		// The map draws once its points arrive; the graph's layout settles over its first seconds.
		await page
			.locator(`[data-testid="perf-readout"][data-canvas="${panel}"]`)
			.waitFor({ timeout: 60_000 });
		await page.waitForTimeout(4000);
		await panAndZoom(page, panel);
		write(
			`${panel}-pan-zoom`,
			`the demo corpus's ${panel}, maximized: ${PANS} pan steps then ${ZOOMS} wheel steps, 100 ms apart`,
			{ reading: await copyReadings(page) },
		);
	});
}
