import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type APIRequestContext, type Page } from '@playwright/test';
import type { PageReadings } from '../src/lib/gpu/perf.ts';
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
			if (trace && run === 0) {
				mkdirSync(OUT, { recursive: true });
				await browser.startTracing(page, { path: join(OUT, `open-${item}.trace.json`) });
			}
			await page.goto('about:blank');
			await page.goto(address(at, item));
			await opened(page);
			if (trace && run === 0) await browser.stopTracing();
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
		await page.mouse.move(from.x, from.y);
		await page.mouse.down();
		// Steps a tenth of a second apart, out and back: each is one frame, asked for by its own pointer event.
		for (let step = 1; step <= PANS; step += 1) {
			const along = step <= PANS / 2 ? step : PANS - step;
			await page.mouse.move(from.x - along * 12, from.y - along * 8);
			await page.waitForTimeout(100);
		}
		await page.mouse.up();
		await page.waitForTimeout(1000);
		write(`pan-${item}`, `${PANS} pan steps 100 ms apart on the stress item ${item}`, {
			reading: await copyReadings(page),
		});
	});
}

test('video playing', async ({ page, request }) => {
	const at = await stress(request);
	await page.goto(address(at, 'video'));
	await opened(page);
	await page.getByRole('button', { name: 'Play', exact: true }).click();
	// The film is short: it is played from its start to its end, and the reading says how long that was.
	const film = page.locator('video').first();
	await film.evaluate(
		(video: HTMLVideoElement) =>
			new Promise<void>((done) => {
				if (video.ended) done();
				else video.addEventListener('ended', () => done(), { once: true });
			}),
	);
	const quality = await film.evaluate((video: HTMLVideoElement) => {
		const { totalVideoFrames, droppedVideoFrames } = video.getVideoPlaybackQuality();
		return { totalVideoFrames, droppedVideoFrames, ended: video.ended, seconds: video.duration };
	});
	write(
		'video-playing',
		'the stress video (20 tracks of 30 keyframes) played from its start to its end',
		{
			playbackQuality: quality,
			reading: await copyReadings(page),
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
