import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type Page } from '@playwright/test';
import type { WorkbenchReadings } from '../src/lib/store-readings.ts';
import { copyReadings } from '../e2e/readings';

// The atlas of one large dataset in the browser (`make scale-readings`, `docs/PERFORMANCE.md` § The data path at scale):
// one case per name in `SCALE_CASES`, in order, each a new page opening `/datasets/<SCALE_DATASET>?max=atlas&perf=1`
// on the stack `scripts/scale_readings.py` started for it, so the first case meets a viewer that has answered nothing
// (`cold`) and the next one that has answered it once (`warm`). Each writes `SCALE_OUT/browser-atlas-<SCALE_SLUG>-<case>.json`
// (the slug names the dataset and the store it was read from; the reading wraps it with the machine, the load and the
// store, as every case of `scripts/scale_readings.py`):
// when the Atlas panel's footer first counts points and when it counts every one (the method of #79, a MutationObserver
// on its count, `<n> of <total> points`), each also from when the page asked for the space's manifest (the page's boot before it is the
// app's, not the atlas's), the answers the atlas's doors gave, what the page said if it gave up, the heap, the page's
// Arrow store against its budget, every long animation frame from the manifest's request on, and the atlas's frames over
// a zoom, a pan away and back, and a zoom out. A space past what a page reads whole is drawn from its sample: it never
// counts every point, so it is settled once its footer says it is drawn from a sample and its count has stood still
// for a while; the pan
// back records which chunks were asked again and whether the browser's cache answered them. A recording, never a gate.

const DATASET = process.env.SCALE_DATASET ?? 'scale~m1';
const OUT = process.env.SCALE_OUT ?? join(import.meta.dirname, '..', 'test-results', 'scale');
const CASES = (process.env.SCALE_CASES ?? 'cold,warm').split(',');
const SLUG = process.env.SCALE_SLUG ?? DATASET.replace(/[^a-z0-9]/gi, '_');
/** How long a case waits for every point before it records what the page shows. */
const WAIT_MS = Number(process.env.SCALE_WAIT_MS ?? 180_000);

interface Seen {
	points?: number;
	all?: number;
	/** When the count last changed, and what it said. */
	changed?: number;
	text?: string;
	/** When the page asked for the space's manifest, on the page's clock. */
	asked?: number;
	/** Every long animation frame: when it began, how long it took and how long it blocked input. */
	frames: { at: number; durationMs: number; blockingMs: number }[];
}

/** How long a sampled space's count must stand still to be settled. */
const STILL_MS = 2_000;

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
async function readings(page: Page): Promise<WorkbenchReadings | { error: string }> {
	try {
		return await copyReadings(page, 'store-readout');
	} catch (error) {
		return { error: String(error).slice(0, 300) };
	}
}

/** Ten wheel steps in, a pan of twenty steps (a drag with Shift held: the atlas's plain drag draws a lasso) and the
 *  same back, ten wheel steps out, as a person explores the map, each given time to come to rest; `mark` is called as
 *  each of them starts. */
async function explore(
	page: Page,
	mark: (step: 'in' | 'away' | 'back' | 'out') => void,
): Promise<boolean> {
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
	mark('in');
	for (let step = 0; step < 10; step += 1) {
		await page.mouse.wheel(0, -240);
		await page.waitForTimeout(150);
	}
	await page.waitForTimeout(1500);
	mark('away');
	await page.keyboard.down('Shift');
	await page.mouse.down();
	for (let step = 1; step <= 20; step += 1) {
		await page.mouse.move(x + step * 15, y + step * 8);
		await page.waitForTimeout(100);
	}
	await page.mouse.up();
	await page.waitForTimeout(1500);
	mark('back');
	await page.mouse.move(x + 300, y + 160);
	await page.mouse.down();
	for (let step = 1; step <= 20; step += 1) {
		await page.mouse.move(x + 300 - step * 15, y + 160 - step * 8);
		await page.waitForTimeout(100);
	}
	await page.mouse.up();
	await page.keyboard.up('Shift');
	await page.waitForTimeout(1500);
	mark('out');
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
			held.__seen = { frames: [] };
			const mark = (): void => {
				const now = performance.now();
				const count = document.querySelector(
					'[role="group"][aria-label="Atlas footer"] [role="status"]',
				);
				if (count) {
					const text = count.textContent ?? '';
					const counted = /^\s*(?:([\d,]+) of )?([\d,]+) points?\b/.exec(text);
					if (!counted) return;
					if (text !== held.__seen.text) {
						held.__seen.text = text;
						held.__seen.changed = now;
					}
					const arrived = Number((counted[1] ?? counted[2] ?? '0').replace(/,/g, ''));
					if (arrived > 0 && held.__seen.points === undefined) held.__seen.points = now;
					if (!counted[1] && arrived > 0 && held.__seen.all === undefined) held.__seen.all = now;
				}
			};
			new PerformanceObserver((list) => {
				for (const entry of list.getEntries())
					if (held.__seen.asked === undefined && /\/atlas\/points\?/.test(entry.name))
						held.__seen.asked = entry.startTime;
			}).observe({ type: 'resource', buffered: true });
			new PerformanceObserver((list) => {
				for (const entry of list.getEntries()) {
					const frame = entry as PerformanceEntry & { blockingDuration?: number };
					held.__seen.frames.push({
						at: Math.round(frame.startTime),
						durationMs: Math.round(frame.duration),
						blockingMs: Math.round(frame.blockingDuration ?? 0),
					});
				}
			}).observe({ type: 'long-animation-frame', buffered: true });
			new MutationObserver(mark).observe(document, {
				childList: true,
				subtree: true,
				characterData: true,
			});
		});
		let started = 0;
		let list: Answer | null = null;
		let sample: Answer | null = null;
		const chunks: (Answer & { url: string })[] = [];
		const errors: string[] = [];
		// Each answer once its body has arrived, by the bytes of its body (a chunk's answer names no length).
		page.on('requestfinished', async (request) => {
			const url = request.url();
			if (!url.includes('/atlas/points') && !url.includes('/atlas/sample')) return;
			const at = Date.now() - started;
			const [sizes, response] = await Promise.all([request.sizes(), request.response()]);
			const answer = { at, status: response?.status() ?? 0, bytes: sizes.responseBodySize };
			if (url.includes('/atlas/points?')) list = answer;
			else if (url.includes('/atlas/sample?')) sample = answer;
			else chunks.push({ ...answer, url });
		});
		// Which chunk requests the browser's own cache answered, by URL (`Network.requestServedFromCache`).
		const cdp = await page.context().newCDPSession(page);
		const requested = new Map<string, string>();
		const fromCache = new Set<string>();
		cdp.on('Network.requestWillBeSent', (event) =>
			requested.set(event.requestId, event.request.url),
		);
		cdp.on('Network.requestServedFromCache', (event) => {
			const url = requested.get(event.requestId);
			if (url) fromCache.add(url);
		});
		await cdp.send('Network.enable');
		const marks: Partial<Record<'in' | 'away' | 'back' | 'out', number>> = {};
		page.on('requestfailed', (request) => {
			if (request.url().includes('/atlas/')) errors.push(`failed: ${request.failure()?.errorText}`);
		});
		page.on('pageerror', (error) => errors.push(String(error).slice(0, 300)));

		started = Date.now();
		await page.goto(`/datasets/${encodeURIComponent(DATASET)}?max=atlas&perf=1`);
		const settled = await page
			.waitForFunction(
				(still_ms) => {
					const seen = (window as unknown as { __seen: Seen }).__seen;
					const refused = /could not be loaded/i.test(document.body.textContent ?? '');
					const sampled = /Drawn from a sample of/.test(
						document.querySelector('[role="group"][aria-label="Atlas footer"]')?.textContent ?? '',
					);
					const still =
						sampled &&
						seen.points !== undefined &&
						seen.changed !== undefined &&
						performance.now() - seen.changed > still_ms;
					return seen.all !== undefined || still || refused;
				},
				STILL_MS,
				{ timeout: WAIT_MS, polling: 250 },
			)
			.then(() => true)
			.catch(() => false);
		const seen = await page.evaluate(() => (window as unknown as { __seen: Seen }).__seen);
		const said = await page.evaluate(() => {
			const text = document.body.textContent ?? '';
			return /[^.]*could not be loaded[^.]*/i.exec(text)?.[0]?.trim() ?? null;
		});
		const sampledOf = await page
			.getByRole('group', { name: 'Atlas footer' })
			.textContent({ timeout: 1000 })
			.then(
				(text) =>
					/Drawn from a sample of ([\d,]+) points/.exec(text ?? '')?.[1]?.replace(/,/g, '') ?? null,
			)
			.catch(() => null);
		const heapAfterLoad = await heapMB(page);
		// The heap again once the garbage is collected: what the page holds, apart from what it has let go of.
		const heldMB = async (): Promise<number> => {
			await cdp.send('HeapProfiler.collectGarbage');
			return Math.round((await cdp.send('Runtime.getHeapUsage')).usedSize / 1e6);
		};
		const heapHeldAfterLoad = await heldMB();
		const loaded = await readings(page);
		const explored =
			(seen.all !== undefined || (sampledOf !== null && settled)) &&
			(await explore(page, (step) => (marks[step] = chunks.length)));
		const back = marks.back === undefined ? [] : chunks.slice(marks.back, marks.out);
		const before = new Set(chunks.slice(0, marks.back ?? 0).map((chunk) => chunk.url));
		const frames = (await page.evaluate(() => (window as unknown as { __seen: Seen }).__seen))
			.frames;
		const sinceAsked = frames.filter((frame) => seen.asked !== undefined && frame.at >= seen.asked);
		const afterExplore = explored ? await readings(page) : null;
		const heapAfterExplore = explored ? await heapMB(page) : null;
		const heapHeldAfterExplore = explored ? await heldMB() : null;
		// Opened again in the same tab once explored: the page's store starts empty, so every chunk the view wants is a
		// chunk the page let go, asked again, and answered by the browser's cache with nothing sent to the viewer.
		const [listBefore, sampleBefore] = [list, sample];
		const reopenedFrom = chunks.length;
		let reopenSettled = false;
		if (explored) {
			await page.reload();
			reopenSettled = await page
				.waitForFunction(
					(still_ms) => {
						const seen = (window as unknown as { __seen: Seen }).__seen;
						return (
							seen.points !== undefined &&
							seen.changed !== undefined &&
							performance.now() - seen.changed > still_ms
						);
					},
					STILL_MS,
					{ timeout: WAIT_MS, polling: 250 },
				)
				.then(() => true)
				.catch(() => false);
		}
		const reopenedChunks = chunks.slice(reopenedFrom);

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
			atlasAskedMs: seen.asked === undefined ? null : Math.round(seen.asked),
			firstPointsFromAskMs:
				seen.points === undefined || seen.asked === undefined
					? null
					: Math.round(seen.points - seen.asked),
			sampledOf: sampledOf === null ? null : Number(sampledOf),
			countSaid: seen.text?.trim() ?? null,
			settledAtMs: seen.changed === undefined ? null : Math.round(seen.changed),
			pageSaid: said,
			chunkList: listBefore,
			sample: sampleBefore,
			chunks: {
				count: chunks.length,
				bytes: chunks.reduce((sum, chunk) => sum + chunk.bytes, 0),
				firstAtMs: chunks[0]?.at ?? null,
				lastAtMs: chunks.at(-1)?.at ?? null,
				statuses: [...new Set(chunks.map((chunk) => chunk.status))],
			},
			chunksByStep: explored
				? {
						about:
							'the chunk answers that arrived from the start of each step of the exploring to the next',
						load: marks.in,
						in: (marks.away ?? 0) - (marks.in ?? 0),
						away: (marks.back ?? 0) - (marks.away ?? 0),
						back: (marks.out ?? 0) - (marks.back ?? 0),
						out: reopenedFrom - (marks.out ?? 0),
					}
				: null,
			panBack: explored
				? {
						about:
							'the chunk requests made while the view panned back over where it had been: asked before on this page, and answered by the browser’s cache with nothing sent to the viewer',
						requests: back.length,
						askedBefore: back.filter((chunk) => before.has(chunk.url)).length,
						fromBrowserCache: back.filter((chunk) => fromCache.has(chunk.url)).length,
					}
				: null,
			reopened: explored
				? {
						about:
							'the page opened again in the same tab after the exploring, its store empty: the chunk requests it made, how many the browser’s cache answered with nothing sent to the viewer, and the chunk list’s and sample’s statuses (304: revalidated, nothing built)',
						settled: reopenSettled,
						requests: reopenedChunks.length,
						fromBrowserCache: reopenedChunks.filter((chunk) => fromCache.has(chunk.url)).length,
						chunkList: list === listBefore ? null : ((list as Answer | null)?.status ?? null),
						sample: sample === sampleBefore ? null : ((sample as Answer | null)?.status ?? null),
					}
				: null,
			longFramesSinceAsked: {
				about:
					'every long animation frame (50 ms and over) from the page’s request for the manifest to the end of the case, load and exploring both',
				count: sinceAsked.length,
				maxMs: sinceAsked.reduce((most, frame) => Math.max(most, frame.durationMs), 0),
				over100: sinceAsked.filter((frame) => frame.durationMs > 100).length,
				frames: sinceAsked,
			},
			errors: errors.slice(0, 8),
			heapAfterLoadMB: heapAfterLoad,
			heapAfterExploreMB: heapAfterExplore,
			heapHeldAfterLoadMB: heapHeldAfterLoad,
			heapHeldAfterExploreMB: heapHeldAfterExplore,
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
