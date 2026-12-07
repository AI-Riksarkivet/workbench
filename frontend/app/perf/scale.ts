import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type Page } from '@playwright/test';
import type { PageReadings } from '../src/lib/gpu/perf.ts';
import { copyReadings } from '../e2e/readings';

// The atlas of one large dataset in the browser (`make scale-readings`, `docs/PERFORMANCE.md` § The data path at scale):
// one case per name in `SCALE_CASES`, in order, each a new page opening `/datasets/<SCALE_DATASET>?max=atlas&perf=1`
// on the stack `scripts/scale_readings.py` started for it, so the first case meets a viewer that has answered nothing
// (`cold`) and the next one that has answered it once (`warm`). Each writes `SCALE_OUT/browser-atlas-<SCALE_SLUG>-<case>.json`
// (the slug names the dataset and the store it was read from; the reading wraps it with the machine, the load and the
// store, as every case of `scripts/scale_readings.py`):
// when the status bar first counts points and when it counts every one (the method of #79, a MutationObserver on its
// `<n> of <total> pts`), the answers the atlas's door gave, what the page said if it gave up, the heap, the page's
// Arrow store against its budget and the atlas's frames over a zoom and a pan. A recording, never a gate.

const DATASET = process.env.SCALE_DATASET ?? 'scale~m1';
const OUT = process.env.SCALE_OUT ?? join(import.meta.dirname, '..', 'test-results', 'scale');
const CASES = (process.env.SCALE_CASES ?? 'cold,warm').split(',');
const SLUG = process.env.SCALE_SLUG ?? DATASET.replace(/[^a-z0-9]/gi, '_');
/** How long a case waits for every point before it records what the page shows. */
const WAIT_MS = Number(process.env.SCALE_WAIT_MS ?? 180_000);

interface Seen {
	points?: number;
	all?: number;
}

interface Answer {
	at: number;
	status: number;
	bytes: number;
}

const heapMB = (page: Page): Promise<number | null> =>
	page.evaluate(() => {
		const memory = (performance as unknown as { memory?: { usedJSHeapSize: number } }).memory;
		return memory ? Math.round(memory.usedJSHeapSize / 1e6) : null;
	});

/** The page's readings, copied from the store's chip, which every page shows with `perf=1` whether its atlas drew or
 *  not; `{ error }` with the reason when the page could not answer. */
async function readings(page: Page): Promise<PageReadings | { error: string }> {
	try {
		return await copyReadings(page, 'store-readout');
	} catch (error) {
		return { error: String(error).slice(0, 300) };
	}
}

/** Ten wheel steps in, a pan of twenty steps (a drag with Shift held: the atlas's plain drag draws a lasso), ten wheel
 *  steps out, as a person explores the map. */
async function explore(page: Page): Promise<boolean> {
	const readout = page.locator('[data-testid="perf-readout"][data-canvas="atlas"]');
	if ((await readout.count()) === 0) return false;
	// The canvas the readout is drawn over: the first beside it in the nearest box holding one.
	const box = await readout
		.locator('xpath=ancestor::*[.//canvas][1]//canvas')
		.first()
		.boundingBox();
	if (!box) return false;
	const x = box.x + box.width / 2;
	const y = box.y + box.height / 2;
	await page.mouse.move(x, y);
	for (let step = 0; step < 10; step += 1) {
		await page.mouse.wheel(0, -240);
		await page.waitForTimeout(150);
	}
	await page.keyboard.down('Shift');
	await page.mouse.down();
	for (let step = 1; step <= 20; step += 1) {
		await page.mouse.move(x + step * 15, y + step * 8);
		await page.waitForTimeout(100);
	}
	await page.mouse.up();
	await page.keyboard.up('Shift');
	for (let step = 0; step < 10; step += 1) {
		await page.mouse.wheel(0, 240);
		await page.waitForTimeout(150);
	}
	await page.waitForTimeout(3000);
	return true;
}

for (const name of CASES) {
	test(`atlas of ${DATASET}, ${name}`, async ({ page }) => {
		await page.addInitScript(() => {
			const held = window as unknown as { __seen: Seen };
			held.__seen = {};
			const mark = (): void => {
				const now = performance.now();
				for (const span of document.querySelectorAll('span')) {
					const counted = /^\s*(?:([\d,]+) of )?([\d,]+) pts\s*$/.exec(span.textContent ?? '');
					if (!counted) continue;
					const arrived = Number((counted[1] ?? counted[2] ?? '0').replace(/,/g, ''));
					if (arrived > 0 && held.__seen.points === undefined) held.__seen.points = now;
					if (!counted[1] && arrived > 0 && held.__seen.all === undefined) held.__seen.all = now;
				}
			};
			new MutationObserver(mark).observe(document, {
				childList: true,
				subtree: true,
				characterData: true,
			});
		});
		let started = 0;
		let list: Answer | null = null;
		const chunks: Answer[] = [];
		const errors: string[] = [];
		// Each answer once its body has arrived, by the bytes of its body (a chunk's answer names no length).
		page.on('requestfinished', async (request) => {
			const url = request.url();
			if (!url.includes('/atlas/points')) return;
			const at = Date.now() - started;
			const [sizes, response] = await Promise.all([request.sizes(), request.response()]);
			const answer = { at, status: response?.status() ?? 0, bytes: sizes.responseBodySize };
			if (url.includes('/atlas/points?')) list = answer;
			else chunks.push(answer);
		});
		page.on('requestfailed', (request) => {
			if (request.url().includes('/atlas/')) errors.push(`failed: ${request.failure()?.errorText}`);
		});
		page.on('pageerror', (error) => errors.push(String(error).slice(0, 300)));

		started = Date.now();
		await page.goto(`/datasets/${encodeURIComponent(DATASET)}?max=atlas&perf=1`);
		const settled = await page
			.waitForFunction(
				() => {
					const seen = (window as unknown as { __seen: Seen }).__seen;
					const refused = /could not be loaded/i.test(document.body.textContent ?? '');
					return seen.all !== undefined || refused;
				},
				null,
				{ timeout: WAIT_MS, polling: 250 },
			)
			.then(() => true)
			.catch(() => false);
		const seen = await page.evaluate(() => (window as unknown as { __seen: Seen }).__seen);
		const said = await page.evaluate(() => {
			const text = document.body.textContent ?? '';
			return /[^.]*could not be loaded[^.]*/i.exec(text)?.[0]?.trim() ?? null;
		});
		const heapAfterLoad = await heapMB(page);
		const loaded = await readings(page);
		const explored = seen.all !== undefined && (await explore(page));
		const afterExplore = explored ? await readings(page) : null;
		const heapAfterExplore = explored ? await heapMB(page) : null;

		const reading = {
			case: `browser-atlas-${SLUG}-${name}`,
			dataset: DATASET,
			server: name,
			base: test.info().project.use.baseURL,
			viewport: test.info().project.use.viewport,
			waitedMs: WAIT_MS,
			settled,
			firstPointsMs: seen.points === undefined ? null : Math.round(seen.points),
			allPointsMs: seen.all === undefined ? null : Math.round(seen.all),
			pageSaid: said,
			chunkList: list,
			chunks: {
				count: chunks.length,
				bytes: chunks.reduce((sum, chunk) => sum + chunk.bytes, 0),
				firstAtMs: chunks[0]?.at ?? null,
				lastAtMs: chunks.at(-1)?.at ?? null,
				statuses: [...new Set(chunks.map((chunk) => chunk.status))],
			},
			errors: errors.slice(0, 8),
			heapAfterLoadMB: heapAfterLoad,
			heapAfterExploreMB: heapAfterExplore,
			pageStore: 'store' in loaded ? loaded.store : null,
			loaded,
			afterExplore,
		};
		mkdirSync(OUT, { recursive: true });
		writeFileSync(
			join(OUT, `browser-atlas-${SLUG}-${name}.json`),
			`${JSON.stringify(reading, null, '\t')}\n`,
		);
	});
}
