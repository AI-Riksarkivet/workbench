import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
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
	const box = await page.getByTestId('pixi-canvas').first().boundingBox();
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

for (const item of ['p500', 'p5000']) {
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

test('pan p5000', async ({ page, request }) => {
	const at = await stress(request);
	await page.goto(address(at, 'p5000'));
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
	write(
		'pan-p5000',
		`${PANS} pan steps 100 ms apart on the item of 5,000 shapes, 748 of them masks`,
		{
			reading: await copyReadings(page),
		},
	);
});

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
