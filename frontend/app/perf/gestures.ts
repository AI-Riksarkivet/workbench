import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import type { PageReadings } from '../src/lib/gpu/perf.ts';
import {
	crowdedTurns,
	LONG_RECORDING,
	serveLongRecording,
	serveTurns,
} from '../e2e/long-recording';
import { answerBytes, tablesOf } from '../e2e/arrow-answer';
import { copyReadings } from '../e2e/readings';
import { serveSpectrogram } from '../e2e/spectrogram';
import { BANDS } from '../src/lib/media/time/spectrogram/spectrogram.ts';
import { memoryHeld } from './memory.ts';
import { countFrames, hold, paceOf, paceOfFilm, sweep, type Pace } from './pace.ts';
import { caseBegan, OUT, write } from './reading.ts';

// The gestures behind the canvases' performance readings (#62): one case each, on the stress items of a running local
// stack (`scripts/stress_items.py`), each written as one JSON under `PERF_OUT/<commit>/`. A case opens its item with
// `perf=1`, does what it measures, and keeps what "Copy readings" copies, once per run. A pan, a zoom and a film are
// then held for some seconds without a stop, and the frames the canvas showed a second are written beside it (`pace`).
// `docs/PERFORMANCE.md` says how to read them.
//
// A case that edits claims its item for the time it runs and releases it after, and its page's saves are refused
// before they leave the browser, so the stress items stay as the script made them.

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
const pickScale = (item: string): number =>
	Number(process.env.PERF_PICK_SCALE ?? (item === 'sheet' ? 0.05 : 0.75));
/** How long a pan is held, and one way of a zoom: at 60 frames a second, a pan fills the readout's window (240 frames)
 *  with its own. */
const HELD_MS = Number(process.env.PERF_HELD_MS ?? 5000);
const ZOOM_MS = HELD_MS / 2;
/** The stress items each kind of case takes, each by its task's suffix: by default the pictures
 *  `scripts/stress_items.py` makes, `sheet` the 20000 × 14000 one with 10,000 labels, `sheet-bare` that same item with
 *  its labels left out of what the canvas reads (`withoutLabels`), and `sheet-claimed` that item claimed by the reader, as
 *  it is by whoever labels it: the strip of their claimed items, each by its picture, then stands beside the canvas, as it
 *  does in every case that edits. Another item of the stress project is named here. */
const items = (named: string | undefined, standing: string): string[] =>
	(named ?? standing).split(',').filter(Boolean);
const OPENED = items(process.env.PERF_OPEN, 'p500,p5000,sheet,sheet-bare,sheet-claimed');
const EDITED = items(process.env.PERF_EDIT, 'p5000,sheet');
const PANNED = items(process.env.PERF_PAN, 'p5000,sheet,sheet-bare');
const ZOOMED = items(process.env.PERF_ZOOM, 'sheet,sheet-bare,sheet-claimed');
const BARE = '-bare';
const CLAIMED = '-claimed';
/** The draft's cap (`annotator.state.store.MAX_DRAFT_SHAPES`), which the canvas holds a new shape to. */
const MAX_SHAPES = 10_000;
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
	return {
		project: found.project_id,
		task: (item) =>
			`${found.project_id.slice(0, 12)}-${item.replace(BARE, '').replace(CLAIMED, '')}`,
	};
}

const address = (at: Stress, item: string): string =>
	`/projects/${at.project}/tasks/${at.task(item)}?perf=1`;

test.beforeEach(async ({ page }) => {
	caseBegan();
	await countFrames(page);
});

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

/** Leave the labels out of what the canvas reads of its item, the rest of the answer the annotator's own: the same
 *  picture on the same canvas with nothing over it. (A project holds one item of a row, so no second one can be bare.) */
async function withoutLabels(page: Page): Promise<void> {
	await page.route('**/api/annotations/**', async (route) => {
		const answer = await route.fetch();
		if (!(answer.headers()['content-type'] ?? '').includes('arrow'))
			return route.fulfill({ response: answer });
		const none = tablesOf(await answer.body()).map((table) => table.slice(0, 0));
		await route.fulfill({ response: answer, body: Buffer.from(answerBytes(...none)) });
	});
}

/** Open the stress item `item` on the labeling canvas and wait until it has settled. */
async function openItem(page: Page, at: Stress, item: string): Promise<void> {
	if (item.endsWith(BARE)) await withoutLabels(page);
	await page.goto(address(at, item));
	await opened(page);
}

/** The canvas the readout `name` is over: the first beside it in the nearest box holding one. */
const canvasOf = (page: Page, name: string): Locator =>
	page
		.locator(`[data-testid="perf-readout"][data-canvas="${name}"]`)
		.locator('xpath=ancestor::*[.//canvas][1]//canvas')
		.first();

/** The picture's sizes: its own, and on screen now, in CSS pixels. */
async function pictureSizes(page: Page): Promise<{ natural: number; shown: number }> {
	const stage = page.getByTestId('image-stage').first();
	const width = async (name: string): Promise<number> =>
		Number((await stage.getAttribute(name))?.split('x')[0]);
	return { natural: await width('data-natural'), shown: await width('data-picture') };
}

/** Drag the view about `from` for `HELD_MS` without a stop: what `canvas` showed of it. */
async function panHeld(page: Page, canvas: Locator, from: { x: number; y: number }): Promise<Pace> {
	await page.mouse.move(from.x, from.y);
	await page.mouse.down();
	const pace = await paceOf(page, canvas, () =>
		hold(page, HELD_MS, (at) => page.mouse.move(from.x + sweep(at, 180), from.y + sweep(at, 120))),
	);
	await page.mouse.up();
	return pace;
}

/** Turn the wheel for `ZOOM_MS` without a stop until the view is `times` as large, by the image stage's own measure (a
 *  turn of d zooms by d / 1000). */
const zoomHeld = (page: Page, times: number): Promise<void> =>
	hold(page, ZOOM_MS, (_, since) =>
		page.mouse.wheel(0, ((-Math.log(times) * 1000) / ZOOM_MS) * since),
	);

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

/** Do `work` on the stress item `item`, claimed for it where its name says so. */
const onItem = (
	page: Page,
	request: APIRequestContext,
	at: Stress,
	item: string,
	work: () => Promise<void>,
): Promise<void> => (item.endsWith(CLAIMED) ? held(page, request, at.task(item), work) : work());

/** Note how long the page took to answer each release of the pointer on the picture, by the browser's own measure (Event
 *  Timing): from the event to the frame that shows what it did, the page around the canvas drawn too. */
async function noteAnswers(page: Page): Promise<void> {
	await page.addInitScript(() => {
		const answers: { at: number; ms: number }[] = [];
		Object.assign(window, { __answers: answers });
		const releases: PerformanceObserverInit & { durationThreshold: number } = {
			type: 'event',
			durationThreshold: 16,
		};
		new PerformanceObserver((list) => {
			for (const entry of list.getEntries() as PerformanceEventTiming[])
				if (
					entry.name === 'pointerup' &&
					entry.target instanceof Element &&
					entry.target.closest('[data-testid="image-stage"]') !== null
				)
					answers.push({ at: entry.startTime, ms: entry.duration });
		}).observe(releases);
	});
}

/** What `noteAnswers` noted of the releases from `since` on (`performance.now()`'s clock), in milliseconds, in steps of 8;
 *  an answer under 16 is not told. */
const answersMs = (page: Page, since = 0): Promise<number[]> =>
	page.evaluate(
		(from) =>
			(window as unknown as { __answers: { at: number; ms: number }[] }).__answers
				.filter(({ at }) => at >= from)
				.map(({ ms }) => ms),
		since,
	);

/** When each part of an opening was done, in milliseconds from the navigation: the picture's bytes here; the picture
 *  decoded, on the GPU and drawn (`noteDrawn`); then the labels, which the canvas asks for only once it is. */
async function moments(page: Page, reading: PageReadings): Promise<Record<string, number | null>> {
	const span = reading.spans.open[0];
	const reached = (name: string): number | null => {
		const mark = span?.marks.find((one) => one.name === name);
		return span && mark ? span.at + mark.ms : null;
	};
	const picture = await page.evaluate(() => {
		const read = performance
			.getEntriesByType('resource')
			.filter((entry) => entry.name.includes('/api/signed-media/')) as PerformanceResourceTiming[];
		const largest = read.toSorted((a, b) => b.encodedBodySize - a.encodedBodySize)[0];
		return {
			arrived: largest?.responseEnd ?? null,
			drawn: (window as unknown as { __drawnAt?: number }).__drawnAt ?? null,
		};
	});
	return {
		pictureArrived: picture.arrived,
		pictureDrawn: picture.drawn,
		labelsArrived: reached('label table arrived'),
		labelsDrawn: reached('first frame submitted'),
		settled: reached('settled'),
	};
}

/** Note when the stage first says its picture is drawn (`data-drawn`). */
async function noteDrawn(page: Page): Promise<void> {
	await page.addInitScript(() => {
		new MutationObserver((_, watch) => {
			if (document.querySelector('[data-testid="image-stage"][data-drawn]') === null) return;
			Object.assign(window, { __drawnAt: performance.now() });
			watch.disconnect();
		}).observe(document, { subtree: true, childList: true, attributeFilter: ['data-drawn'] });
	});
}

for (const item of OPENED) {
	test(`open ${item}`, async ({ page, request, browser }) => {
		const at = await stress(request);
		if (item.endsWith(BARE)) await withoutLabels(page);
		await noteDrawn(page);
		await onItem(page, request, at, item, async () => {
			const runs: (PageReadings & { moments: Record<string, number | null> })[] = [];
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
				const reading = await copyReadings(page);
				runs.push({ ...reading, moments: await moments(page, reading) });
			}
			write(`open-${item}`, `the stress item ${item} opened ${RUNS} times, each from a new page`, {
				runs,
				memoryMB: await memoryHeld(page),
			});
		});
	});
}

for (const item of EDITED)
	test(`edit drag-end ${item}`, async ({ page, request }) => {
		const at = await stress(request);
		await noteAnswers(page);
		await held(page, request, at.task(item), async () => {
			await openItem(page, at, item);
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
				`edit-drag-end-${item}`,
				`shapes of the stress item ${item} chosen and dragged, each drag ending in one edit`,
				{ answersMs: await answersMs(page), reading: await copyReadings(page) },
			);
		});
	});

for (const item of EDITED)
	test(`drag moves ${item}`, async ({ page, request }) => {
		const at = await stress(request);
		await held(page, request, at.task(item), async () => {
			await openItem(page, at, item);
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
				`drag-moves-${item}`,
				`a shape of the stress item ${item} chosen and dragged ${PAN_STEPS} pointer moves ${PAN_STEP_MS} ms apart before it is let go, drawing ${moveFrames} frames, so its reading's ${reading.window} frames are the drag's moves alone`,
				{ moveFrames, reading },
			);
		});
	});

/** Delete shapes until the item takes `count` more, one at a time as a person does, by a press and the Delete key, and
 *  answer how many: an item at the draft's cap takes a new shape only in another's place. */
async function makeRoom(
	page: Page,
	box: { x: number; y: number; width: number; height: number },
	count: number,
): Promise<number> {
	const held = async (): Promise<number> =>
		Number.parseInt(await page.getByTestId('annotate-count').innerText(), 10);
	const before = await held();
	let left = before;
	for (let step = 0; left > MAX_SHAPES - count; step += 1) {
		if (step === 100) throw new Error(`${before - left} of ${count} shapes were deleted`);
		await page.mouse.click(
			box.x + box.width * (0.3 + 0.04 * (step % 10)),
			box.y + box.height * (0.6 + 0.02 * Math.floor(step / 10)),
		);
		await page.keyboard.press('Delete');
		await page.waitForTimeout(100);
		left = await held();
	}
	return before - left;
}

for (const item of EDITED)
	test(`new shape ${item}`, async ({ page, request }) => {
		const at = await stress(request);
		await noteAnswers(page);
		await held(page, request, at.task(item), async () => {
			await openItem(page, at, item);
			const box = await picture(page);
			const deleted = item === 'sheet' ? await makeRoom(page, box, EDITS) : 0;
			const since = await page.evaluate(() => performance.now());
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
				`new-shape-${item}`,
				`${EDITS} boxes drawn on the stress item ${item}, each classed${deleted > 0 ? `, in the place of ${deleted} shapes deleted first: the item is at the draft's cap` : ''}; a box let go of is answered (answersMs) once its class picker is on screen`,
				{ answersMs: await answersMs(page, since), reading: await copyReadings(page) },
			);
		});
	});

for (const item of EDITED)
	test(`picks ${item}`, async ({ page, request }) => {
		const at = await stress(request);
		await openItem(page, at, item);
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
			`picks-${item}`,
			`${PICKS} pointer moves across the stress item ${item}, each one pick, swept twice`,
			{ sweeps, reading: await copyReadings(page) },
		);
	});

for (const item of EDITED)
	test(`pick benchmark ${item}`, async ({ page, request }) => {
		const at = await stress(request);
		const task = at.task(item);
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
			[bytes, PICKS, pickScale(item)] as const,
		);
		write(
			`pick-benchmark-${item}`,
			`${PICKS} picks back to back, five times, over the label table of the stress item ${item}, at a scale of ${pickScale(item)} CSS pixels to an image unit`,
			{ benchmark: bench },
		);
	});

for (const item of PANNED) {
	test(`pan ${item}`, async ({ page, request }) => {
		await openItem(page, await stress(request), item);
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
			`${PAN_STEPS} pan steps ${PAN_STEP_MS} ms apart on the stress item ${item}, drawing ${panFrames} frames, so its reading's ${reading.window} frames are the pan's alone; then the view dragged ${HELD_MS} ms without a stop (held)`,
			{
				panFrames,
				reading,
				held: {
					pace: await panHeld(page, canvasOf(page, 'labeling canvas'), from),
					reading: await copyReadings(page),
				},
			},
		);
	});
}

for (const item of ZOOMED) {
	test(`zoom ${item}`, async ({ page, request }) => {
		const at = await stress(request);
		await onItem(page, request, at, item, async () => {
			await openItem(page, at, item);
			await page.waitForTimeout(1000);
			const box = await picture(page);
			const middle = { x: box.x + box.width * 0.5, y: box.y + box.height * 0.5 };
			await page.mouse.move(middle.x, middle.y);
			const canvas = canvasOf(page, 'labeling canvas');
			const fitted = await pictureSizes(page);
			// A tenth past the picture's own size, so the way in ends there whatever the wheel's steps round to.
			const times = (1.1 * fitted.natural) / fitted.shown;
			const ways: { way: string; pace: Pace; shownWidth: number }[] = [];
			for (const way of ['in', 'out', 'in', 'out']) {
				const pace = await paceOf(page, canvas, () =>
					zoomHeld(page, way === 'in' ? times : 1 / times),
				);
				ways.push({ way, pace, shownWidth: (await pictureSizes(page)).shown });
			}
			const reading = await copyReadings(page);
			await zoomHeld(page, times);
			// A page too slow for the held wheel has its turns cut (the stage takes 150 of one at most): the rest one by one.
			for (let turn = 0; (await pictureSizes(page)).shown < fitted.natural; turn += 1) {
				if (turn === 50) throw new Error('the zoom never reached the picture’s full size');
				await page.mouse.wheel(0, -100);
				await page.waitForTimeout(100);
			}
			await page.getByRole('button', { name: 'Pan', exact: true }).click();
			write(
				`zoom-${item}`,
				`the stress item ${item} zoomed by the wheel from the whole picture in view to its full size and back, twice, ${ZOOM_MS} ms each way without a stop (held); then dragged at full size for ${HELD_MS} ms (atFullSize)`,
				{
					widths: { natural: fitted.natural, fitted: fitted.shown },
					held: ways,
					reading,
					atFullSize: {
						pace: await panHeld(page, canvas, middle),
						reading: await copyReadings(page),
					},
					memoryMB: await memoryHeld(page),
				},
			);
		});
	});
}

test('video playing', async ({ page, request }) => {
	const at = await stress(request);
	await openItem(page, at, 'video');
	// The app's own decoder draws the film (path A′, ADR 0045) and a hidden `<audio>` playing its file is the sound and
	// the clock; a film it does not take keeps the `<video>` element's path. The reading names which.
	const { media } = (await (
		await request.get(`${ANNOTATOR}/tasks/${at.task('video')}`)
	).json()) as {
		media: { time_base: { num: number; den: number } };
	};
	const frame = page.locator('[data-testid="video-frame"]:not([data-path="opening"])');
	await frame.waitFor();
	const path = await frame.getAttribute('data-path');
	const began = await page.evaluate(() => performance.now());
	await page.getByRole('button', { name: 'Play', exact: true }).click();
	// The film is short: it is played from its start to its end, and the reading says how long that was.
	const clock = page.locator(
		path === 'decoded' ? '[data-testid="film-clock"]' : '[data-testid="video-frame"] video',
	);
	const played = await clock.evaluate(
		(el: HTMLMediaElement) =>
			new Promise<{ at: number; seconds: number; ended: number }>((done) => {
				// Where the clock stands once it ended (on the decoder's path, inside the last frame drawn), the film's
				// length, and when that was.
				const answer = () =>
					done({ at: el.currentTime, seconds: el.duration, ended: performance.now() });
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
	const stage = canvasOf(page, 'labeling canvas (video)');
	const rate = media.time_base.den / media.time_base.num;
	write(
		'video-playing',
		`the stress video (${rate} frames a second, 20 tracks of 30 keyframes) played from its start to its end`,
		{
			path,
			played,
			frames,
			pace: await paceOfFilm(stage, began, played.ended, Math.round(played.seconds * rate)),
			reading: await copyReadings(page),
		},
	);
});

/** The demo's recordings (`make local` seeds them), one of which the long recording is routed over. */
const RECORDINGS = process.env.PERF_RECORDINGS ?? 'lake~demo%24recordings';

/** How fast the strip is scrolled under its spectrogram, in pixels a second: a hard flick, at which a tile's 4,096
 *  columns pass in about a second. */
const SCROLL = 4000;
/** The wheel's steps from the whole of three hours to the spectrogram's base level, a column a hundredth of a second. */
const TO_BASE = 12;

/** What the strip wrote to the GPU and the tile textures it holds, noted from the page's next navigation on. */
interface Uploads {
	/** Each write: when, how long it held the main thread, its bytes, and whether it was of a spectrogram's tile, another
	 *  texture or a buffer (a uniform, instances). */
	writes: { at: number; ms: number; bytes: number; into: 'tile' | 'texture' | 'buffer' }[];
	textures: Set<GPUTexture>;
}

/** Note every write into a buffer or a texture and every texture made and not destroyed. */
async function noteUploads(page: Page): Promise<void> {
	await page.addInitScript((bands) => {
		if (!('GPUQueue' in window)) return;
		const noted: Uploads = { writes: [], textures: new Set() };
		Object.assign(window, { __uploads: noted });
		const timed = (into: Uploads['writes'][number]['into'], bytes: number, write: () => void) => {
			const at = performance.now();
			write();
			noted.writes.push({ at, ms: performance.now() - at, bytes, into });
		};
		const { writeBuffer, writeTexture } = GPUQueue.prototype;
		GPUQueue.prototype.writeBuffer = function (
			this: GPUQueue,
			...args: Parameters<typeof writeBuffer>
		) {
			const [, , data, offset, size] = args;
			timed('buffer', size ?? data.byteLength - (offset ?? 0), () => writeBuffer.apply(this, args));
		} as typeof writeBuffer;
		GPUQueue.prototype.writeTexture = function (
			this: GPUQueue,
			...args: Parameters<typeof writeTexture>
		) {
			const { format, width } = args[0].texture;
			const tile = format === 'r8unorm' && width === bands;
			timed(tile ? 'tile' : 'texture', args[1].byteLength, () => writeTexture.apply(this, args));
		} as typeof writeTexture;
		const { createTexture } = GPUDevice.prototype;
		GPUDevice.prototype.createTexture = function (this: GPUDevice, of: GPUTextureDescriptor) {
			const texture = createTexture.call(this, of);
			noted.textures.add(texture);
			return texture;
		};
		const { destroy } = GPUTexture.prototype;
		GPUTexture.prototype.destroy = function (this: GPUTexture) {
			noted.textures.delete(this);
			return destroy.call(this);
		};
	}, BANDS);
}

/** The strip scrolled `HELD_MS` without a stop, on (1) or back (-1): what it showed, what it wrote, and its reading. */
async function scrolled(
	page: Page,
	canvas: Locator,
	way: 1 | -1,
): Promise<Record<string, unknown>> {
	const drawn = async (): Promise<number> =>
		(await copyReadings(page)).canvases.find((c) => c.name === 'time strip')?.frames ?? 0;
	const before = await drawn();
	const since = await page.evaluate(() => performance.now());
	await page.keyboard.down('Shift');
	const pace = await paceOf(page, canvas, () =>
		hold(page, HELD_MS, (_, ms) => page.mouse.wheel(0, (way * SCROLL * ms) / 1000)),
	);
	await page.keyboard.up('Shift');
	await page.waitForTimeout(500);
	const written = await page.evaluate((from) => {
		const { writes } = (window as unknown as { __uploads: Uploads }).__uploads;
		const of = (into: string) => {
			const these = writes.filter((write) => write.at >= from && write.into === into);
			return {
				calls: these.length,
				bytes: these.reduce((sum, { bytes }) => sum + bytes, 0),
				longestMs: Math.max(0, ...these.map(({ ms }) => ms)),
			};
		};
		return { tiles: of('tile'), otherTextures: of('texture'), buffers: of('buffer') };
	}, since);
	const reading = await copyReadings(page);
	const frames = (reading.canvases.find((c) => c.name === 'time strip')?.frames ?? 0) - before;
	return { pace, frames, written, reading };
}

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
	// Its spectrogram's cells each their own, with quiet stretches between, as sound's are.
	const { seconds, sampleRate } = LONG_RECORDING;
	await serveSpectrogram(page, { seconds, sampleRate, audio: true }, (_, column, band) =>
		column % 500 < 120 ? 0 : (band * 37 + column * 11) % 240,
	);
	await noteUploads(page);
	await page.addInitScript(() => {
		const kept = { longTasks: [] as { start: number; ms: number }[], peaksAt: 0, readyAt: 0 };
		Object.assign(window, { __recording: kept });
		new PerformanceObserver((list) => {
			for (const entry of list.getEntries())
				kept.longTasks.push({ start: entry.startTime, ms: entry.duration });
		}).observe({ type: 'longtask', buffered: true });
		new PerformanceObserver((list) => {
			for (const entry of list.getEntries())
				if (new URL(entry.name).pathname.endsWith('/peaks'))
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
	// The player plays what it opens once the media says its length, which may be after the waveform is drawn: waited
	// for, then paused, so the case's own Play below starts it from rest.
	await page.getByRole('button', { name: 'Pause', exact: true }).click();
	await page.getByRole('button', { name: 'Play', exact: true }).waitFor();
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
	// The spectrogram's lane at its finest: zoomed in at the middle, then scrolled over a stretch not seen yet, whose
	// tiles arrive on the way, and back over it, every tile of it held.
	await page.mouse.move(at.x, at.y);
	for (let step = 0; step < TO_BASE; step += 1) await wheel(0, -60, 'Control');
	await strip.and(page.locator('[data-spectrogram="drawn"]')).waitFor({ timeout: 60_000 });
	const canvas = canvasOf(page, 'time strip');
	const spectrogram = {
		arriving: await scrolled(page, canvas, 1),
		held: await scrolled(page, canvas, -1),
		state: await strip.getAttribute('data-spectrogram'),
		tileTextures: await page.evaluate((bands) => {
			const { textures } = (window as unknown as { __uploads: Uploads }).__uploads;
			return [...textures]
				.filter(({ format, width }) => format === 'r8unorm' && width === bands)
				.map(({ width, height, depthOrArrayLayers }) => ({
					size: [width, height, depthOrArrayLayers],
					bytes: width * height * depthOrArrayLayers,
				}));
		}, BANDS),
	};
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
		`a recording of ${LONG_RECORDING.seconds} s (${LONG_RECORDING.buckets} waveform buckets, 50,001 speaker turns) in the dataset's player: opened, zoomed ${ZOOMS} steps in and out and ${ZOOMS / 2} in, scrolled ${PANS} steps of 37 pixels, then played 5 s with the whole recording shown; then zoomed in to the spectrogram's finest level and scrolled at ${SCROLL} pixels a second for ${HELD_MS} ms, on over a stretch not seen yet and back over it (spectrogram)`,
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
			spectrogram,
		},
	);
});

/** The middle of a canvas on the page. */
async function middleOf(canvas: Locator): Promise<{ x: number; y: number }> {
	const box = await canvas.boundingBox();
	if (!box) throw new Error('the canvas has no box');
	return { x: box.x + box.width * 0.5, y: box.y + box.height * 0.5 };
}

/**
 * Pan the canvas the readout `name` is on, then zoom it: `PANS` drag steps out and back, then `ZOOMS` wheel steps in and
 * out, each 100 ms apart and each one frame asked for by its own event. Shift is held through the drag, with which the
 * atlas pans (its plain drag draws a lasso); the graph pans with or without it.
 */
async function panAndZoom(page: Page, name: string): Promise<void> {
	const from = await middleOf(canvasOf(page, name));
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
		const reading = await copyReadings(page);
		const canvas = canvasOf(page, panel);
		const from = await middleOf(canvas);
		await page.keyboard.down('Shift');
		const pan = await panHeld(page, canvas, from);
		await page.keyboard.up('Shift');
		await page.mouse.move(from.x, from.y);
		const zoom = [
			await paceOf(page, canvas, () => zoomHeld(page, 4)),
			await paceOf(page, canvas, () => zoomHeld(page, 1 / 4)),
		];
		write(
			`${panel}-pan-zoom`,
			`the demo corpus's ${panel}, maximized: ${PANS} pan steps then ${ZOOMS} wheel steps, 100 ms apart; then dragged ${HELD_MS} ms, and zoomed in and out ${ZOOM_MS} ms each way, without a stop (held)`,
			{ reading, held: { pan, zoom, reading: await copyReadings(page) } },
		);
	});
}
