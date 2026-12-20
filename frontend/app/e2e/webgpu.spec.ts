import type { Locator, Page } from '@playwright/test';
import { drawnPixels, pixelAt } from './canvas-pixels';
import { EDGE } from './ports';
import { png } from './png';
import { asRecording, serveFilm } from './recording';
import { storeReading } from './readings';
import { animationFrames, expect, test, callsOf, person, signIn, watchCsp } from './session';

// The atlas and the graph drawn by their WebGPU renderers, on Chromium's software adapter
// (SwiftShader, `--enable-unsafe-webgpu`; the `webgpu` project in `playwright.config.ts`), under the
// app's real CSP header.

test('the atlas draws its points under the CSP, revalidates its manifest by ETag, keeps its chunks, and a cluster lists its rows', async ({
	page,
	context,
}) => {
	const who = person('Grace');
	await signIn(context, who);
	const violations = await watchCsp(page);
	await page.goto('/datasets/lake~acme%24letters?max=atlas');

	await expect(page.getByText('60 pts')).toBeVisible();
	const canvas = page.locator('canvas').first();
	await expect
		.poll(() => drawnPixels(page, canvas), {
			message: 'coloured pixels in the middle of the atlas canvas',
		})
		.toBeGreaterThan(100);
	// The suite's screenshots are taken with every edge drawn hard (`e2e/session.ts`): the map's view, read back from
	// the GPU buffer its shaders read, carries the switch.
	await expect
		.poll(async () =>
			(await views(page)).filter((v) => v.canvas === 'atlas-canvas').map((v) => v.deterministic),
		)
		.toEqual([1]);

	// A legend's cluster is a selection: its rows are listed, and one opens in the player.
	await page.getByRole('button', { name: 'Select cluster #0, 20 points' }).click();
	await expect(page.getByRole('status').filter({ hasText: '20 rows' })).toBeVisible();
	const body = page.getByRole('table').getByRole('rowgroup').nth(1);
	await expect(body.getByRole('row')).toHaveCount(20);
	// The keyboard opens a row as a click does.
	await body.getByRole('row').first().focus();
	await page.keyboard.press('Enter');
	await expect(
		page
			.getByRole('region', { name: 'Player' })
			.getByRole('img', { name: 'A letter from the harbour' }),
	).toBeVisible();

	// The points were found (the manifest), then fetched as the chunks it lists: four of sixteen points or fewer.
	const chunkCalls = async () =>
		(await callsOf(page, who)).filter((call) => call.path.startsWith('/api/atlas/points/'));
	expect((await chunkCalls()).map((call) => call.status)).toEqual([200, 200, 200, 200]);
	// A second visit revalidates the manifest the browser holds: the viewer runs the read again and answers 304, and no
	// bytes travel. A reload signs in again (the tokens were in memory) and asks. Its chunks are the browser's own: their
	// ids fix their bytes, so the second view asks no one for them.
	await page.reload();
	await expect(page.getByText('60 pts')).toBeVisible();
	await expect.poll(async () => (await atlasStats(page))?.pointsDrawn).toBe(60);
	await expect(page.getByText(/ of 60 pts/)).toHaveCount(0);
	await expect
		.poll(async () =>
			(await callsOf(page, who))
				.filter((call) => call.path === '/api/atlas/points')
				.map((call) => call.status),
		)
		.toEqual([200, 304]);
	expect(await chunkCalls()).toHaveLength(4);
	expect((await callsOf(page, who)).filter((call) => call.refused !== undefined)).toEqual([]);
	expect(await violations()).toEqual([]);
});

test('the performance readout is on the atlas only with perf=1, and counts the frames a pan draws', async ({
	page,
	context,
}) => {
	await signIn(context, person('Grace'));
	const readout = page.getByTestId('perf-readout');
	// What the readout leaves in a page, seen from outside it: the windows of samples it allocates (each a
	// Float64Array of the 240 a reading's `window` names), its observer of long animation frames, the features its
	// devices are asked for, and its stand-ins over a device's own upload methods.
	await page.addInitScript(() => {
		const seen = { windows: 0, longFrameObservers: 0, features: [] as string[], taps: 0 };
		(window as unknown as { __readout: typeof seen }).__readout = seen;
		const Samples = Float64Array;
		const counted: typeof Float64Array = new Proxy(Samples, {
			construct(target, args: unknown[], made) {
				if (args[0] === 240) seen.windows += 1;
				return Reflect.construct(target, args, made === counted ? target : made) as object;
			},
		});
		window.Float64Array = counted;
		const observe = PerformanceObserver.prototype.observe;
		PerformanceObserver.prototype.observe = function (this: PerformanceObserver, options) {
			if (options?.type === 'long-animation-frame') seen.longFrameObservers += 1;
			return observe.call(this, options);
		};
		const request = GPUAdapter.prototype.requestDevice;
		GPUAdapter.prototype.requestDevice = async function (this: GPUAdapter, descriptor) {
			seen.features.push(...(descriptor?.requiredFeatures ?? []));
			const device = await request.call(this, descriptor);
			const submit = device.queue.submit.bind(device.queue);
			device.queue.submit = (commands) => {
				if (Object.hasOwn(device.queue, 'writeBuffer') || Object.hasOwn(device, 'createBuffer'))
					seen.taps += 1;
				return submit(commands);
			};
			return device;
		};
	});
	const left = () =>
		page.evaluate(() => ({
			...(
				window as unknown as {
					__readout: {
						windows: number;
						longFrameObservers: number;
						features: string[];
						taps: number;
					};
				}
			).__readout,
			measures: performance
				.getEntriesByType('measure')
				.filter((m) => m.name.startsWith('workbench.')).length,
		}));

	// Without the switch nothing of it exists: no chip, and nothing made, observed, asked of the GPU or timed.
	await page.goto('/datasets/lake~acme%24letters?max=atlas');
	await expect(page.getByText('60 pts')).toBeVisible();
	const canvas = page.locator('canvas').first();
	await expect
		.poll(() => drawnPixels(page, canvas), {
			message: 'coloured pixels in the middle of the atlas canvas',
		})
		.toBeGreaterThan(100);
	await expect(readout).toHaveCount(0);
	const off = await left();
	expect({ ...off, features: off.features.filter((f) => f === 'timestamp-query') }).toEqual({
		windows: 0,
		longFrameObservers: 0,
		features: [],
		taps: 0,
		measures: 0,
	});

	// With it, the atlas carries one, and a pan's frames are counted (their timing is the GPU's and is not asserted).
	await page.goto('/datasets/lake~acme%24letters?max=atlas&perf=1');
	await expect(page.getByText('60 pts')).toBeVisible();
	await expect(readout).toHaveCount(1);
	await expect(readout).toHaveAttribute('data-canvas', 'atlas');
	await expect
		.poll(async () => Number(await readout.getAttribute('data-frames')))
		.toBeGreaterThan(0);
	// No page transition covers the map, which would take the drag.
	await expect(canvas).toHaveAttribute('data-ready', 'true');
	const before = Number(await readout.getAttribute('data-frames'));
	const box = (await canvas.boundingBox())!;
	await page.keyboard.down('Shift');
	await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
	await page.mouse.down();
	await page.mouse.move(box.x + box.width / 2 + 80, box.y + box.height / 2 + 40, { steps: 8 });
	await page.mouse.up();
	await page.keyboard.up('Shift');
	await expect
		.poll(async () => Number(await readout.getAttribute('data-frames')))
		.toBeGreaterThan(before);

	// The same probes see the readout once it is on.
	const on = await left();
	expect(on.windows).toBeGreaterThan(0);
	expect(on.longFrameObservers).toBe(1);
	expect(on.taps).toBeGreaterThan(0);

	// Its panel says what it measured.
	await readout.click();
	const panel = page.getByTestId('perf-panel');
	await expect(panel).toContainText('Prepare, ms');
	await expect(panel).toContainText('points: 60');
});

/** How many coloured pixels a page screenshot holds inside `clip`: the points are coloured, the background grey. */
async function colouredIn(
	page: Page,
	clip: { x: number; y: number; width: number; height: number },
): Promise<number> {
	const png = await page.screenshot({ clip });
	return page.evaluate(
		async (bytes) => {
			const bitmap = await createImageBitmap(
				new Blob([new Uint8Array(bytes)], { type: 'image/png' }),
			);
			const scratch = new OffscreenCanvas(bitmap.width, bitmap.height);
			const context = scratch.getContext('2d');
			if (!context) return -1;
			context.drawImage(bitmap, 0, 0);
			const { data } = context.getImageData(0, 0, bitmap.width, bitmap.height);
			let coloured = 0;
			for (let i = 0; i < data.length; i += 4) {
				const rgb = [data[i] ?? 0, data[i + 1] ?? 0, data[i + 2] ?? 0];
				if (Math.max(...rgb) - Math.min(...rgb) > 60) coloured += 1;
			}
			return coloured;
		},
		[...png],
	);
}

test('the atlas fits its points in the area its toolbar and status bar leave free', async ({
	page,
	context,
}) => {
	await signIn(context, person('Grace'));
	await page.goto('/datasets/lake~acme%24letters?max=atlas');
	await expect(page.getByText('60 pts')).toBeVisible();
	const canvas = page.locator('canvas').first();
	await expect
		.poll(() => drawnPixels(page, canvas), {
			message: 'coloured pixels in the middle of the atlas canvas',
		})
		.toBeGreaterThan(100);

	const map = (await canvas.boundingBox())!;
	const toolbar = page.getByText('60 pts').locator('..');
	const status = page.getByText('drag to lasso', { exact: false }).locator('..');
	const top = (await toolbar.boundingBox())!;
	const bottom = (await status.boundingBox())!;
	// The overlays hidden, the areas they covered show the map alone: no point was drawn there.
	await toolbar.evaluate((el) => (el.style.visibility = 'hidden'));
	await status.evaluate((el) => (el.style.visibility = 'hidden'));
	const above = { x: top.x, y: map.y, width: top.width, height: top.y + top.height - map.y };
	const below = {
		x: bottom.x,
		y: bottom.y,
		width: bottom.width,
		height: map.y + map.height - bottom.y,
	};
	expect([await colouredIn(page, above), await colouredIn(page, below)]).toEqual([0, 0]);
});

test('in the dock, a map selection becomes the results, and a search afterwards replaces it', async ({
	page,
	context,
}) => {
	await signIn(context, person('Ada'));
	await page.goto('/datasets/lake~acme%24letters');
	await expect(page.getByText('60 pts')).toBeVisible();
	await expect(page.getByText('Browsing 3 documents')).toBeVisible();

	// The panel is narrower than the map's toolbar and legend together, so the legend is a toggle.
	const legend = page.getByRole('button', { name: 'Legend' });
	await expect(legend).toHaveAttribute('aria-pressed', 'false');
	await legend.click();
	await page.getByRole('button', { name: 'Select cluster #1, 20 points' }).click();
	await page.getByRole('button', { name: 'Show as results' }).click();
	const results = page.getByRole('list', { name: 'Search results' }).getByRole('listitem');
	await expect(page.getByText('Atlas selection: 20 points')).toBeVisible();
	await expect(results).toHaveCount(20);

	await page.getByRole('button', { name: 'Clear atlas selection' }).click();
	await expect(page.getByText('Browsing 3 documents')).toBeVisible();

	await page.getByRole('searchbox').fill('harbour');
	await page.getByRole('button', { name: 'Search', exact: true }).click();
	await expect(results).toHaveCount(3);
	await expect(page.getByText('Atlas selection: 20 points')).toHaveCount(0);
});

test('the graph draws its entities under the CSP, and a node’s panel re-centres it', async ({
	page,
	context,
}) => {
	await signIn(context, person('Barbara'));
	const violations = await watchCsp(page);
	await page.goto('/datasets/lake~acme%24letters/graph');

	const canvas = page.locator('canvas').first();
	await expect
		.poll(() => drawnPixels(page, canvas), {
			message: 'coloured pixels in the middle of the graph canvas',
		})
		.toBeGreaterThan(100);

	await page.getByRole('combobox', { name: 'Search entities' }).fill('fleet');
	await page.getByRole('option', { name: /The fleet/ }).click();
	const panel = page.getByRole('complementary', { name: 'The fleet' });
	await panel.getByRole('button', { name: 'to The harbour', exact: true }).click();
	await expect(page.getByRole('complementary', { name: 'The harbour', exact: true })).toBeVisible();
	await expect(page.getByRole('navigation', { name: 'Graph trail' })).toContainText('The harbour');
	// At the panel's default width the entity's detail sits below the graph, once the canvas has taken the
	// height the detail leaves it, and the graph stays drawn above it: its nodes are coloured pixels anywhere on
	// the canvas above the legend (the canvas is short, so its middle alone may fall between nodes).
	const detail = page.getByRole('complementary', { name: 'The harbour', exact: true });
	await expect
		.poll(async () => {
			const [g, d] = [await canvas.boundingBox(), await detail.boundingBox()];
			return g !== null && d !== null && g.y + g.height <= d.y + 1;
		})
		.toBe(true);
	const graph = (await canvas.boundingBox())!;
	const nodes = {
		x: graph.x,
		y: graph.y,
		width: graph.width,
		height: Math.max(1, graph.height - 64),
	};
	await expect.poll(() => colouredIn(page, nodes)).toBeGreaterThan(100);
	expect(await violations()).toEqual([]);
});

test('a maximized graph stays maximized when an entity is picked, beside its detail and the rows naming it', async ({
	page,
	context,
}) => {
	await signIn(context, person('Barbara'));
	// Wide enough for the graph, its detail and the rows side by side, as a maximized page on a desktop.
	await page.setViewportSize({ width: 1600, height: 900 });
	await page.goto('/datasets/lake~acme%24letters?max=graph');
	const canvas = page.locator('canvas').first();
	await expect
		.poll(() => drawnPixels(page, canvas), {
			message: 'coloured pixels in the middle of the maximized graph canvas',
		})
		.toBeGreaterThan(100);

	await page.getByRole('combobox', { name: 'Search entities' }).fill('harbour master');
	await page.getByRole('option', { name: /The harbour master/ }).click();
	await expect(page.getByRole('complementary', { name: 'The harbour master' })).toBeVisible();
	await expect(page.getByRole('button', { name: 'Restore' })).toBeVisible();
	const rows = page.getByRole('region', { name: 'The harbour master' });
	await expect(
		rows.getByRole('list', { name: 'Search results' }).getByRole('listitem'),
	).toHaveCount(1);
	// Wide, the detail is beside the graph, which is still drawn.
	await expect
		.poll(() => drawnPixels(page, canvas), {
			message:
				'coloured pixels in the middle of the maximized graph canvas, beside the picked entity',
		})
		.toBeGreaterThan(100);
	const graph = (await canvas.boundingBox())!;
	const detail = (await page
		.getByRole('complementary', { name: 'The harbour master' })
		.boundingBox())!;
	expect(graph.x + graph.width).toBeLessThanOrEqual(detail.x + 1);
	await expect(page).toHaveURL(/max=graph/);
});

test('a dataset of a source not marked annotatable offers no send: each send control says why', async ({
	page,
	context,
}) => {
	await signIn(context, person('Ada'));
	const why = "source 'scans' is not marked annotatable";
	await page.route('**/api/viewer/api/datasets/lake~acme%24letters', async (route) => {
		const answer = await route.fetch();
		await route.fulfill({
			response: answer,
			json: { ...(await answer.json()), source: 'scans', kind: 'tables', read_only: why },
		});
	});
	await page.goto('/datasets/lake~acme%24letters');
	await page.getByRole('searchbox', { name: /this dataset/ }).fill('harbour');
	await page.getByRole('button', { name: 'Search', exact: true }).click();
	const send = page.getByRole('button', { name: 'Send to a project' });
	await expect(send).toHaveAccessibleDescription(why);
	await send.click({ force: true });
	await expect(page.getByTestId('send-to-project')).toHaveCount(0);

	await page.getByRole('button', { name: 'Maximize Atlas' }).click();
	await expect(page.getByText('60 pts')).toBeVisible();
	await page.getByRole('button', { name: /^Select cluster #0, / }).click();
	await expect(page.getByRole('button', { name: 'Send to a project' })).toHaveAccessibleDescription(
		why,
	);
});

test('another dataset’s atlas draws that dataset’s points, read for it', async ({
	page,
	context,
}) => {
	const who = person('Margaret');
	await signIn(context, who);
	await page.goto('/datasets/lake~acme%24letters?panel=atlas');
	await expect(page.getByText('60 pts')).toBeVisible();
	// The letters' points are chunks and the dataset declares no frames: the pictures switch says so and stays off.
	const pictures = page.getByRole('button', { name: 'Show pictures' });
	await expect(pictures).toHaveAccessibleDescription(
		'This dataset declares no frames for its chunks, and its documents’ thumbnails would show one picture for every chunk.',
	);
	await pictures.click({ force: true });
	await expect(pictures).toHaveAttribute('aria-pressed', 'false');
	await expect(page).not.toHaveURL(/thumbs=1/);

	// Left for the maps and back before the maps' manifest answered: the letters stay, and the maps' late answer starts
	// nothing.
	let answer = () => {};
	const answered = new Promise<void>((done) => (answer = done));
	await page.route(/\/api\/atlas\/points\?dataset=lake%7Eacme%24maps/, async (route) => {
		await answered;
		await route.continue().catch(() => {});
	});
	await gotoInPage(page, '/datasets/lake~acme%24maps?panel=atlas');
	await expect(page.getByText('Loading embedding map…')).toBeVisible();
	await gotoInPage(page, '/datasets/lake~acme%24letters?panel=atlas');
	await expect(page.getByText('60 pts')).toBeVisible();
	const mapsAnswered = page.waitForEvent('requestfinished', (request) =>
		/\/api\/atlas\/points\?dataset=lake%7Eacme%24maps/.test(request.url()),
	);
	answer();
	await expect
		.poll(async () =>
			(await callsOf(page, who)).some(
				(c) => c.path === '/api/atlas/points' && /maps/.test(c.query ?? ''),
			),
		)
		.toBe(true);
	// The late answer reached the page and was handled (a frame later), on a page showing another dataset.
	await mapsAnswered;
	await animationFrames(page, 2);
	await expect(page.getByText('60 pts')).toBeVisible();
	const mapsChunks = async () =>
		(await callsOf(page, who)).filter(
			(c) => c.path.startsWith('/api/atlas/points/') && /maps/.test(c.query ?? ''),
		);
	expect(await mapsChunks()).toEqual([]);
	await page.unroute(/\/api\/atlas\/points\?dataset=lake%7Eacme%24maps/);

	// Straight from one dataset's atlas to another's, client-side, inside the dataset layout.
	await gotoInPage(page, '/datasets/lake~acme%24maps?panel=atlas');
	await expect(page.getByText('24 pts')).toBeVisible();
	const points = (await callsOf(page, who)).filter((c) => c.path.startsWith('/api/atlas/points'));
	expect(points.at(-1)?.query).toContain('dataset=lake%7Eacme%24maps');
});

test('the atlas fetches only the chunks in view, a few bytes at a time, gives up one that left the view, and finds its chunks again when one is gone', async ({
	consoleGuard,
	page,
	context,
}) => {
	consoleGuard.allowRefusal(
		404,
		/\/api\/viewer\/api\/atlas\/points\/[0-9a-f]{32}\?/,
		'the test answers one chunk as gone from its table',
	);
	const who = person('Grace');
	await signIn(context, who);
	// The reels' two groups are a chunk each (x = -40, then x = 40), each listed at 5 MiB, so the page has one in flight
	// at a time. The first is held on its way until the view has left it.
	const asked: string[] = [];
	const failed: string[] = [];
	let release = () => {};
	const held = new Promise<void>((done) => (release = done));
	const chunk = /\/api\/viewer\/api\/atlas\/points\/[0-9a-f]{32}\?/;
	page.on('requestfailed', (request) => {
		if (chunk.test(request.url()))
			failed.push(
				`${new URL(request.url()).searchParams.get('start')} ${request.failure()?.errorText}`,
			);
	});
	await page.route(chunk, async (route) => {
		const start = new URL(route.request().url()).searchParams.get('start') ?? '';
		asked.push(start);
		if (start === '0') await held;
		// The far chunk is first answered as one its table no longer lists.
		if (start === '16' && asked.filter((at) => at === '16').length === 1)
			return route.fulfill({
				status: 404,
				contentType: 'application/problem+json',
				json: {
					status: 404,
					title: 'Not Found',
					detail: 'the chunk is no longer part of the table',
				},
			});
		await route.continue().catch(() => {});
	});
	await page.goto('/datasets/lake~acme%24reels?max=atlas&perf=1');
	const canvas = page.locator('canvas').first();
	await expect(canvas).toHaveAttribute('data-ready', 'true');
	await expect(page.getByText('0 of 32 pts')).toBeVisible();
	await expect.poll(() => asked).toEqual(['0']);

	// Zoomed in on the far group: the near group's chunk, still on its way, is given up, and the far one fetched.
	const box = (await canvas.boundingBox())!;
	const across = (0.9 * (box.width - 40)) / 83;
	await page.mouse.move(box.x + box.width / 2 + 40 * across, box.y + box.height / 2);
	for (let i = 0; i < 6; i++) {
		const before = (await atlasStats(page))!.camera.scale;
		await page.mouse.wheel(0, -400);
		await expect.poll(async () => (await atlasStats(page))?.camera.scale).toBeGreaterThan(before);
	}
	// The far chunk was gone: the manifest is read again, and the far chunk fetched by what it lists.
	await expect(page.getByText('16 of 32 pts')).toBeVisible();
	expect(asked).toEqual(['0', '16', '16']);
	// A whole space's chunk is the store's to evict once its points are copied out: the store keeps it, and no view holds it.
	const kept = await storeReading(page);
	expect([kept.kinds['atlas-chunk'], kept.heldKinds['atlas-chunk']]).toEqual([1, undefined]);
	expect(failed).toEqual(['0 net::ERR_ABORTED']);
	expect(
		(await callsOf(page, who)).filter((c) => c.path === '/api/atlas/points').length,
	).toBeGreaterThan(1);
	release();
});

test('a space past what the page reads whole draws its sample at once, marked with its total, fills in the chunk the view holds, draws a region it left again from what it kept, and a lasso says it selected among the sample', async ({
	page,
	context,
}) => {
	test.setTimeout(60_000);
	const who = person('Grace');
	await signIn(context, who);
	// The reels' thirty-two points, past the sixteen the manifest says a page reads whole: thirteen sampled, and one of
	// the two chunks held in detail at a time (`mock-services.ts`'s `sampled`).
	await page.request.post(
		`${EDGE}/api/viewer/__fault?${new URLSearchParams({ sub: who.sub, path: '/api/atlas/points', kind: 'sampled' })}`,
	);
	await page.goto('/datasets/lake~acme%24reels?max=atlas');
	const canvas = page.locator('canvas').first();
	await expect(canvas).toHaveAttribute('data-ready', 'true');
	const sample = page.locator('[data-atlas-sample]');
	await expect(sample).toHaveText('sample');
	await expect(sample).toHaveAttribute('data-atlas-sample', '32');
	// The near chunk holds seven of the sample's points and the far one six: the near one fills in first, and its
	// sixteen points are drawn in place of its seven.
	await expect(page.getByText('22 of 32 pts')).toBeVisible();
	const chunkStarts = async () =>
		(await callsOf(page, who))
			.filter((c) => c.path.startsWith('/api/atlas/points/'))
			.map((c) => new URLSearchParams(c.query ?? '').get('start'));
	expect(await chunkStarts()).toEqual(['0']);

	const box = (await canvas.boundingBox())!;
	const across = (0.9 * (box.width - 40)) / 83;
	const fitted = (await atlasStats(page))!.camera.scale;
	const zoom = async (dataX: number, inwards: boolean) => {
		await page.mouse.move(box.x + box.width / 2 + dataX * across, box.y + box.height / 2);
		const done = (scale: number) => (inwards ? scale >= 4 * fitted : scale <= fitted * 1.01);
		while (!done((await atlasStats(page))!.camera.scale)) {
			const before = (await atlasStats(page))!.camera.scale;
			await page.mouse.wheel(0, inwards ? -400 : 400);
			await expect
				.poll(async () => (await atlasStats(page))!.camera.scale)
				[inwards ? 'toBeGreaterThan' : 'toBeLessThan'](before);
		}
	};
	// Zoomed in on the far group: the near chunk is let go and the far one filled in.
	await zoom(40, true);
	await expect(page.getByText('23 of 32 pts')).toBeVisible();
	expect(await chunkStarts()).toEqual(['0', '16']);
	// Back on the near group: its chunk is drawn again from what the page kept, with nothing asked of the viewer.
	await zoom(40, false);
	await zoom(-40, true);
	await expect(page.getByText('22 of 32 pts')).toBeVisible();
	expect(await chunkStarts()).toEqual(['0', '16']);

	// A lasso round the near group, panned (a shift-drag) to the canvas's middle, selects its sixteen points as drawn,
	// and says they are among a sample of the whole.
	const onScreen = (camera: AtlasStats['camera'], dx: number, dy: number) => ({
		x: box.x + box.width / 2 + (dx - camera.x) * camera.scale,
		y: box.y + box.height / 2 + (dy - camera.y) * camera.scale,
	});
	const from = onScreen((await atlasStats(page))!.camera, -40, 0);
	await page.keyboard.down('Shift');
	await page.mouse.move(from.x, from.y);
	await page.mouse.down();
	await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 8 });
	await page.mouse.up();
	await page.keyboard.up('Shift');
	await expect
		.poll(async () => Math.abs((await atlasStats(page))!.camera.x + 40))
		.toBeLessThan(0.5);
	const camera = (await atlasStats(page))!.camera;
	const ring = [
		[-42, -2],
		[-38, -2],
		[-38, 2],
		[-42, 2],
		[-42, -1.9],
	].map(([dx, dy]) => onScreen(camera, dx!, dy!));
	await page.mouse.move(ring[0]!.x, ring[0]!.y);
	await page.mouse.down();
	for (const corner of ring.slice(1)) await page.mouse.move(corner.x, corner.y, { steps: 4 });
	await page.mouse.up();
	await expect(page.locator('[data-atlas-selection]')).toHaveText(
		'16 selected of the points shown, a sample of 32',
	);
});

type AtlasStats = {
	pointsDrawn: number;
	thumbsDrawn: number;
	thumbsWanted: number;
	thumbsFailed: number;
	thumbPlacement: 'grid' | 'points';
	thumbsOffCentre: number;
	/** The camera the frame was drawn with: device pixels per data unit, among the rest. */
	camera: { x: number; y: number; scale: number };
};
/** How many times a canvas's view came to rest and its rest's work was done (`#lib/gpu/core/test-hooks.ts`). */
const rests = (page: Page): Promise<number> =>
	page.evaluate(() => (window as unknown as { __workbenchRests: () => number }).__workbenchRests());
const atlasStats = (page: Page): Promise<AtlasStats | undefined> =>
	page.evaluate(() => (window as unknown as { __atlasStats?: AtlasStats }).__atlasStats);

test('the atlas’s pictures switch draws the points in view as their frames, says so in the address, and a frame that fails leaves its point a dot', async ({
	consoleGuard,
	page,
	context,
}) => {
	consoleGuard.allowRefusal(
		404,
		/\/api\/viewer\/api\/signed-media\//,
		'the test makes one frame’s link fail',
	);
	// Signing, downloading and decoding the pictures, each drawn on the CPU's adapter beside the suite's other workers.
	test.setTimeout(60_000);
	const who = person('Grace');
	await signIn(context, who);
	const violations = await watchCsp(page);
	// Count the pictures' texture arrays the page holds: one of TILE_CAP (256) layers, made and destroyed with it.
	await page.addInitScript(() => {
		const live = { tiles: 0 };
		(window as unknown as { __tiles: typeof live }).__tiles = live;
		const createTexture = GPUDevice.prototype.createTexture;
		GPUDevice.prototype.createTexture = function (descriptor: GPUTextureDescriptor) {
			const texture = createTexture.call(this, descriptor);
			const size = descriptor.size;
			const layers = Array.isArray(size) ? size[2] : (size as GPUExtent3DDict).depthOrArrayLayers;
			if (layers === 256) {
				live.tiles += 1;
				const destroy = texture.destroy.bind(texture);
				let gone = false;
				texture.destroy = () => {
					if (!gone) live.tiles -= 1;
					gone = true;
					destroy();
				};
			}
			return texture;
		};
	});
	const tiles = () =>
		page.evaluate(() => (window as unknown as { __tiles: { tiles: number } }).__tiles.tiles);
	await page.goto('/datasets/lake~acme%24reels?max=atlas');
	await expect(page.getByText('32 pts')).toBeVisible();
	const canvas = page.locator('canvas').first();
	// The two groups lie at the canvas's left and right edges, outside the middle `drawnPixels` reads.
	await expect.poll(async () => (await atlasStats(page))?.pointsDrawn).toBe(32);
	// No page transition covers the map: while one runs, the wheel and the pointer go to the document root.
	await expect(canvas).toHaveAttribute('data-ready', 'true');

	// The two groups lie at x = -40 and 40, the fit spanning 83 units across the width the overlays leave free:
	// zoomed in on the first, the second is far out of view.
	const box = (await canvas.boundingBox())!;
	const across = (0.9 * (box.width - 40)) / 83;
	const group = { x: box.x + box.width / 2 - 40 * across, y: box.y + box.height / 2 };
	await page.mouse.move(group.x, group.y);
	// Six steps of the wheel (about eleven times the fit), each seen on the camera before the next: a wheel event is
	// dispatched without waiting for the page, and one still on its way when Shift is held below arrives as a sideways
	// scroll, which does not zoom.
	for (let i = 0; i < 6; i++) {
		const before = (await atlasStats(page))!.camera.scale;
		await page.mouse.wheel(0, -400);
		await expect.poll(async () => (await atlasStats(page))?.camera.scale).toBeGreaterThan(before);
	}
	// Brought to the middle (a shift-drag pans), clear of the toolbar and the canvas's edge.
	await page.keyboard.down('Shift');
	await page.mouse.down();
	await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 8 });
	await page.mouse.up();
	await page.keyboard.up('Shift');

	const pictures = page.getByRole('button', { name: 'Show pictures' });
	await expect(pictures).toHaveAttribute('aria-pressed', 'false');
	await pictures.click();
	await expect(pictures).toHaveAttribute('aria-pressed', 'true');
	await expect(page).toHaveURL(/[?&]thumbs=1(&|$)/);

	// Every picture in view is drawn but the one the viewer cannot serve, whose point stays a dot.
	await expect
		.poll(
			async () => {
				const stats = await atlasStats(page);
				return stats && stats.thumbsDrawn > 0 && stats.thumbsFailed === 1
					? stats.thumbsWanted - stats.thumbsDrawn
					: -1;
			},
			{ timeout: 30_000 },
		)
		.toBe(1);
	const asked = (await callsOf(page, who))
		.filter((call) => call.path === '/api/signed-media')
		.flatMap((call) => call.items ?? []);
	expect(asked.length).toBeGreaterThan(1);
	// Only the group in view: its chunks are 0 to 15, the far group's 100 to 115.
	expect(asked.filter((item) => Number(item.split(':').at(-1)) >= 100)).toEqual([]);

	expect(await tiles()).toBe(1);

	// Off again, nothing is drawn as a picture and the tiles' memory is given back.
	await pictures.click();
	await expect(page).not.toHaveURL(/thumbs=1/);
	await expect.poll(async () => (await atlasStats(page))?.thumbsDrawn).toBe(0);
	expect(await tiles()).toBe(0);
	// On again, and the panel closed with it on: given back as well.
	await pictures.click();
	await expect.poll(tiles).toBe(1);
	await page.getByRole('button', { name: 'Restore' }).click();
	await page.getByRole('button', { name: 'Close Atlas' }).click();
	await expect(page.getByRole('tab', { name: /^Atlas/ })).toHaveCount(0);
	await expect.poll(tiles).toBe(0);
	expect(await violations()).toEqual([]);
});

/** Data (x, y) on the page, with the camera a frame was drawn with (the map draws at one device px per css px). */
type OnScreen = (camera: AtlasStats['camera'], dx: number, dy: number) => { x: number; y: number };

/**
 * The reels' atlas zoomed on the first group past the zoom floor (four times the fit) until a cell is two units, a
 * power of two between 72 and 144 css px, and the group's middle brought to the canvas's, clear of the toolbar and the
 * canvas's edge: each of its four cells stands for four points a unit apart, none of them at its centre. Waits until
 * every picture in view landed or failed.
 */
async function zoomOnFirstReelGroup(page: Page, canvas: Locator): Promise<OnScreen> {
	const box = (await canvas.boundingBox())!;
	const across = (0.9 * (box.width - 40)) / 83;
	await page.mouse.move(box.x + box.width / 2 - 40 * across, box.y + box.height / 2);
	// One wheel step at a time, each seen on the camera before the next.
	const fitted = (await atlasStats(page))!.camera.scale;
	while ((await atlasStats(page))!.camera.scale < Math.max(4 * fitted, 36)) {
		const before = (await atlasStats(page))!.camera.scale;
		await page.mouse.wheel(0, -400);
		await expect.poll(async () => (await atlasStats(page))?.camera.scale).toBeGreaterThan(before);
	}
	expect((await atlasStats(page))!.camera.scale).toBeLessThan(72);
	const onScreen: OnScreen = (camera, dx, dy) => ({
		x: box.x + box.width / 2 + (dx - camera.x) * camera.scale,
		y: box.y + box.height / 2 + (dy - camera.y) * camera.scale,
	});
	// A shift-drag pans.
	const from = onScreen((await atlasStats(page))!.camera, -40, 0);
	await page.keyboard.down('Shift');
	await page.mouse.move(from.x, from.y);
	await page.mouse.down();
	await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 8 });
	await page.mouse.up();
	await page.keyboard.up('Shift');
	await expect
		.poll(
			async () => {
				const stats = await atlasStats(page);
				return (
					stats !== undefined &&
					stats.thumbsDrawn > 0 &&
					stats.thumbsDrawn + stats.thumbsFailed === stats.thumbsWanted
				);
			},
			{ timeout: 30_000 },
		)
		.toBe(true);
	return onScreen;
}

test('the atlas’s pictures drawn at their points leave the grid’s cell centres, say so in the address, and stay so after a reload', async ({
	consoleGuard,
	page,
	context,
}) => {
	consoleGuard.allowRefusal(
		404,
		/\/api\/viewer\/api\/signed-media\//,
		'one of the reels’ frames is one the viewer cannot serve',
	);
	test.setTimeout(60_000);
	const who = person('Grace');
	await signIn(context, who);
	const violations = await watchCsp(page);
	await page.goto('/datasets/lake~acme%24reels?max=atlas&thumbs=1');
	await expect(page.getByText('32 pts')).toBeVisible();
	const canvas = page.locator('canvas').first();
	await expect.poll(async () => (await atlasStats(page))?.pointsDrawn).toBe(32);
	await expect(canvas).toHaveAttribute('data-ready', 'true');
	// At the fit every point is below the size threshold: with the switch on, the rest lays nothing out and no picture
	// is asked for.
	await expect.poll(() => rests(page)).toBeGreaterThan(0);
	expect((await atlasStats(page))?.thumbsWanted, 'pictures laid out at the fit').toBe(0);
	expect((await callsOf(page, who)).filter((call) => call.path === '/api/signed-media')).toEqual(
		[],
	);
	const placement = page.getByRole('group', { name: 'Picture placement' });
	const grid = placement.getByRole('button', { name: 'Grid' });
	const atPoints = placement.getByRole('button', { name: 'At points' });
	await expect(grid).toHaveAttribute('aria-pressed', 'true');

	const onScreen = await zoomOnFirstReelGroup(page, canvas);
	expect(await atlasStats(page)).toMatchObject({ thumbPlacement: 'grid', thumbsOffCentre: 0 });

	await atPoints.click();
	await expect(atPoints).toHaveAttribute('aria-pressed', 'true');
	await expect(page).toHaveURL(/[?&]thumbs=1&at=points(&|$)/);
	// Each picture drawn moved off its cell's centre toward its point.
	await expect
		.poll(async () => {
			const stats = await atlasStats(page);
			return stats && stats.thumbPlacement === 'points' && stats.thumbsDrawn > 0
				? stats.thumbsDrawn - stats.thumbsOffCentre
				: -1;
		})
		.toBe(0);

	// Chunk 5's dot at (-40.5, -0.5) is left out under its cell's picture, which is drawn toward chunk 0's point
	// (-41.5, -1.5), over it, and does not reach chunk 5's: hovering there finds nothing, as nothing is drawn there;
	// over the picture, its point is found.
	const camera = (await atlasStats(page))!.camera;
	const card = page.getByText(/^cluster #\d+$/);
	const hidden = onScreen(camera, -40.5, -0.5);
	await page.mouse.move(hidden.x, hidden.y);
	await page.mouse.move(hidden.x + 1, hidden.y);
	// The hover is asked at the next animation frame and its card shown in the same task: after two, none is shown.
	await animationFrames(page, 2);
	await expect(card).toHaveCount(0);
	const picture = onScreen(camera, -41.5, -1.5);
	await page.mouse.move(picture.x, picture.y);
	await expect(card).toHaveCount(1);
	const standsFor = page.getByText('This picture stands for 4 points; zoom in to separate them.');
	await expect(standsFor).toBeVisible();
	// Zoomed out under the resting pointer past the zoom floor, the picture is gone: the card names the dot now under
	// the pointer, never the picture that was.
	while ((await atlasStats(page))!.thumbsDrawn > 0) {
		const before = (await atlasStats(page))!.camera.scale;
		const restsBefore = await rests(page);
		await page.mouse.wheel(0, 400);
		await expect.poll(async () => (await atlasStats(page))?.camera.scale).toBeLessThan(before);
		// The pictures are laid out again once the camera rests.
		await expect.poll(() => rests(page)).toBeGreaterThan(restsBefore);
	}
	await expect(standsFor).toHaveCount(0);
	await expect(card).toHaveCount(1);

	await page.reload();
	await expect(page.getByText('32 pts')).toBeVisible();
	await expect(page).toHaveURL(/[?&]thumbs=1&at=points(&|$)/);
	await expect(atPoints).toHaveAttribute('aria-pressed', 'true');
	await expect.poll(async () => (await atlasStats(page))?.thumbPlacement).toBe('points');
	expect(await violations()).toEqual([]);
});

test('a picture reads its points’ state, and a lasso, a pick and hiding act on it as on its dots', async ({
	consoleGuard,
	page,
	context,
}) => {
	consoleGuard.allowRefusal(
		404,
		/\/api\/viewer\/api\/signed-media\//,
		'one of the reels’ frames is one the viewer cannot serve',
	);
	test.setTimeout(60_000);
	await signIn(context, person('Grace'));
	await page.goto('/datasets/lake~acme%24reels?max=atlas&thumbs=1');
	await expect(page.getByText('32 pts')).toBeVisible();
	const canvas = page.locator('canvas').first();
	await expect.poll(async () => (await atlasStats(page))?.pointsDrawn).toBe(32);
	await expect(canvas).toHaveAttribute('data-ready', 'true');
	const onScreen = await zoomOnFirstReelGroup(page, canvas);
	const camera = (await atlasStats(page))!.camera;
	const drawn = (await atlasStats(page))!.thumbsDrawn;

	// On the grid the cell [-42, -40) × [-2, 0) is drawn with chunk 0's frame and [-40, -38) × [-2, 0) with chunk 2's;
	// each is read low and left of its centre, clear of its count at the top right.
	const inA = onScreen(camera, -41.3, -0.8);
	const inB = onScreen(camera, -39.3, -0.8);
	// The pointer off the map, so no hover card lies over what is read.
	await page.mouse.move(0, 0);
	const before = { a: await pixelAt(page, inA.x, inA.y), b: await pixelAt(page, inB.x, inB.y) };
	const apart = (p: number[], q: number[]) =>
		Math.max(...p.map((v, i) => Math.abs(v - (q[i] ?? 0))));

	// A lasso round the second cell's four points (chunks 2, 3, 6 and 7) selects them, as round their dots.
	const ring = [
		[-39.8, -1.8],
		[-38.2, -1.8],
		[-38.2, -0.2],
		[-39.8, -0.2],
		[-39.8, -1.7],
	].map(([dx, dy]) => onScreen(camera, dx!, dy!));
	await page.mouse.move(ring[0]!.x, ring[0]!.y);
	await page.mouse.down();
	for (const corner of ring.slice(1)) await page.mouse.move(corner.x, corner.y, { steps: 4 });
	await page.mouse.up();
	await expect(page.getByRole('status').filter({ hasText: '4 rows' })).toBeVisible();
	await page.mouse.move(0, 0);
	// The first cell's points are dimmed now, and so is its picture; the selected cell's is as it was.
	await expect
		.poll(async () => apart(await pixelAt(page, inA.x, inA.y), before.a))
		.toBeGreaterThan(40);
	expect(apart(await pixelAt(page, inB.x, inB.y), before.b)).toBeLessThan(8);
	expect((await atlasStats(page))!.thumbsDrawn).toBe(drawn);

	// A click on a picture picks its point, as a click on a dot does: the ring marks chunk 2 at (-39.5, -1.5).
	await page.mouse.click(inB.x, inB.y);
	const marker = canvas.locator('xpath=..').locator('div.rounded-full.border-2');
	await expect(marker).toBeVisible();
	const at = (await marker.boundingBox())!;
	const chunk2 = onScreen(camera, -39.5, -1.5);
	expect(Math.abs(at.x + at.width / 2 - chunk2.x)).toBeLessThan(3);
	expect(Math.abs(at.y + at.height / 2 - chunk2.y)).toBeLessThan(3);

	// Hidden, the group's points draw no picture at all.
	await page.getByRole('button', { name: 'Hide cluster #0 on the map' }).click();
	await expect.poll(async () => (await atlasStats(page))?.thumbsDrawn).toBe(0);
});

test('a cluster hidden on the map keeps its legend row legible (WCAG 2.2 1.4.3)', async ({
	page,
	context,
}) => {
	await signIn(context, person('Ada'));
	await page.goto('/datasets/lake~acme%24letters?max=atlas');
	const hide = page.getByRole('button', { name: 'Hide cluster #0 on the map' });
	await hide.click();
	await expect(hide).toHaveAttribute('aria-pressed', 'true');
	const label = page.getByRole('button', { name: /^Select cluster #0, / }).getByText('#0');
	await expect(label).toHaveCSS('text-decoration-line', 'line-through');
	expect(await contrastOf(label)).toBeGreaterThanOrEqual(4.5);
});

/** The contrast ratio of an element's text against the backgrounds painted under it, its own and its
 *  ancestors' opacity applied. Colours are converted by the browser's 2-D canvas, so any CSS colour reads. */
function contrastOf(target: Locator): Promise<number> {
	return target.evaluate((el) => {
		const probe = document.createElement('canvas').getContext('2d', { willReadFrequently: true })!;
		const rgba = (css: string): number[] => {
			probe.clearRect(0, 0, 1, 1);
			probe.fillStyle = '#000';
			probe.fillStyle = css;
			probe.fillRect(0, 0, 1, 1);
			const [r = 0, g = 0, b = 0, a = 0] = probe.getImageData(0, 0, 1, 1).data;
			return [r, g, b, a / 255];
		};
		const over = (top: number[], under: number[]): number[] =>
			[0, 1, 2].map((i) => (top[i] ?? 0) * (top[3] ?? 1) + (under[i] ?? 0) * (1 - (top[3] ?? 1)));
		const lum = (c: number[]): number => {
			const f = (v: number): number =>
				(v /= 255) <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
			return 0.2126 * f(c[0] ?? 0) + 0.7152 * f(c[1] ?? 0) + 0.0722 * f(c[2] ?? 0);
		};
		const layers: number[][] = [];
		let alpha = 1;
		for (let n: Element | null = el; n; n = n.parentElement) {
			const style = getComputedStyle(n);
			alpha *= Number(style.opacity);
			const c = rgba(style.backgroundColor);
			if ((c[3] ?? 0) > 0) layers.push(c);
			if ((c[3] ?? 0) >= 1) break;
		}
		let background = [255, 255, 255];
		for (const layer of layers.reverse()) background = over(layer, background);
		const ink = rgba(getComputedStyle(el).color);
		const text = over([ink[0] ?? 0, ink[1] ?? 0, ink[2] ?? 0, (ink[3] ?? 1) * alpha], background);
		const [a, b] = [lum(text), lum(background)];
		return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
	});
}

test('the graph clears to the page background, and to the new one when another theme of the same mode is picked', async ({
	page,
	context,
}) => {
	await signIn(context, person('Barbara'));
	await page.addInitScript(() => {
		if (!localStorage.getItem('workbench-appearance'))
			localStorage.setItem(
				'workbench-appearance',
				JSON.stringify({ v: 2, theme: 'ink', mode: 'light', accent: null }),
			);
	});
	await page.goto('/datasets/lake~acme%24letters/graph');
	const canvas = page.locator('canvas').first();
	await expect
		.poll(() => drawnPixels(page, canvas), {
			message: 'coloured pixels in the middle of the graph canvas',
		})
		.toBeGreaterThan(100);
	/** The canvas's corner, clear of nodes and overlays. */
	const corner = async (): Promise<number[]> =>
		page.evaluate(
			async (bytes) => {
				const bitmap = await createImageBitmap(
					new Blob([new Uint8Array(bytes)], { type: 'image/png' }),
				);
				const scratch = new OffscreenCanvas(1, 1);
				scratch.getContext('2d')!.drawImage(bitmap, -2, -2);
				return Array.from(scratch.getContext('2d')!.getImageData(0, 0, 1, 1).data.slice(0, 3));
			},
			[...(await canvas.screenshot())],
		);
	/** The page's `--background` as the browser paints it. */
	const pageBackground = (): Promise<number[]> =>
		page.evaluate(() => {
			const context = document.createElement('canvas').getContext('2d')!;
			context.fillStyle = getComputedStyle(document.documentElement).getPropertyValue(
				'--background',
			);
			context.fillRect(0, 0, 1, 1);
			return Array.from(context.getImageData(0, 0, 1, 1).data.slice(0, 3));
		});
	const near = (a: number[], b: number[]) => a.every((v, i) => Math.abs(v - (b[i] ?? 0)) <= 3);
	expect(Math.min(...(await corner()))).toBeGreaterThan(230);
	expect(near(await corner(), await pageBackground())).toBe(true);

	// Paper is light too: no light/dark swap, only the theme. The canvas follows it.
	const before = await corner();
	await page.getByRole('button', { name: 'Account' }).click();
	await page.getByRole('menuitemradio', { name: 'Paper' }).click();
	await page.keyboard.press('Escape');
	const paper = await pageBackground();
	expect(near(paper, before)).toBe(false);
	await expect.poll(async () => near(await corner(), paper)).toBe(true);
});

/** Move to `path` client-side, as a link inside the app would, without leaving the dataset's layout. */
async function gotoInPage(page: Page, path: string): Promise<void> {
	await page.evaluate((href) => {
		(window as unknown as { __sameDocument?: boolean }).__sameDocument = true;
		const link = document.createElement('a');
		link.href = href;
		link.textContent = 'move';
		document.body.append(link);
		link.click();
	}, path);
	await page.waitForURL((url) => `${url.pathname}${url.search}`.startsWith(path.split('?')[0]!));
	expect(
		await page.evaluate(() => (window as unknown as { __sameDocument?: boolean }).__sameDocument),
	).toBe(true);
}

test('an atlas selection is sent to a project whole, each item from the dataset and keyed as its row', async ({
	page,
	context,
}) => {
	const who = person('Annotator');
	await signIn(context, who);
	// An item open as well: Escape on the dialog closes the dialog alone, and the item stays open.
	await page.goto('/datasets/lake~acme%24letters?project=letters&max=atlas&row=letter-001&row=0');
	await expect(page.getByText('60 pts')).toBeVisible();
	await page.getByRole('button', { name: 'Select cluster #0, 20 points' }).click();
	await expect(page.getByRole('status').filter({ hasText: '20 rows' })).toBeVisible();
	await page.getByRole('button', { name: 'Send to a project' }).click();
	const dialog = page.getByTestId('send-to-project');
	await expect(dialog).toBeVisible();
	await page.keyboard.press('Escape');
	await expect(dialog).toBeHidden();
	expect(new URL(page.url()).searchParams.getAll('row')).toEqual(['letter-001', '0']);
	await page.getByRole('button', { name: 'Send to a project' }).click();
	await expect(dialog.getByTestId('send-project')).toHaveValue('letters');
	const posted = page.waitForRequest((req) =>
		req.url().endsWith('/api/annotator/projects/letters/items'),
	);

	await dialog.getByRole('button', { name: /^Send \d+ items$/ }).click();

	const items = (
		(await posted).postDataJSON() as { items: { source: { where: string; keys: string[] } }[] }
	).items;
	expect(items.length).toBeGreaterThan(0);
	expect(
		items.every(
			(item) =>
				item.source.where === 'lake~acme$letters' && /^[^/]+\/\d+$/.test(item.source.keys[0] ?? ''),
		),
	).toBe(true);
	await expect(dialog.getByTestId('send-done')).toContainText(`Sent ${items.length} items`);
	expect((await callsOf(page, who)).filter((call) => call.refused !== undefined)).toEqual([]);
});

/** Each open surface's view as its shaders read it, read back from the GPU, by the test id of its canvas or of the
 *  nearest element around it that has one (the suite's hook, `#lib/gpu/core/test-hooks.ts`). */
function views(page: Page): Promise<{ canvas: string | null; deterministic: number }[]> {
	return page.evaluate(() =>
		(
			globalThis as unknown as {
				__workbenchViews: () => Promise<{ canvas: string | null; deterministic: number }[]>;
			}
		).__workbenchViews(),
	);
}

/** The dataset page with the stand-in's letters as a recording, its first one open in the player (its time strip
 *  drawn), the atlas in front of the views and the graph opened over the results, so all three canvases are on screen.
 */
async function threeCanvases(
	page: Page,
	kind: 'audio' | 'video' = 'audio',
): Promise<{ strip: Locator; atlas: Locator; graph: Locator }> {
	await asRecording(page, kind);
	// A video's frames are the demo's film: the stand-in's own media for a recording is sound alone.
	if (kind === 'video') await serveFilm(page, 30);
	await page.goto('/datasets/lake~acme%24letters');
	await page
		.getByRole('list', { name: 'Documents' })
		.getByRole('button', { name: /A letter from the harbour/ })
		.click();
	const strip = page.getByTestId('time-strip');
	await expect(strip).toHaveAttribute('data-ready', 'true');
	const atlas = page.getByTestId('atlas-canvas');
	await expect(atlas).toHaveAttribute('data-ready', 'true');
	// The graph is a tab behind the atlas: closed, and opened again from the results' panel picker (the first), it
	// opens over the results, beside the player and the views.
	await page.getByRole('button', { name: 'Close Graph' }).click();
	await page.getByRole('button', { name: 'Open a panel' }).first().click();
	await page.getByRole('menuitem', { name: /^Graph/ }).click();
	const graph = page.getByTestId('graph-canvas');
	await expect
		.poll(() => drawnPixels(page, graph), {
			message: 'coloured pixels in the middle of the graph canvas, opened again over the results',
		})
		.toBeGreaterThan(100);
	return { strip, atlas, graph };
}

/** What the page asks of the GPU: the devices it asks the browser for, and the shader modules and render pipelines it
 *  asks a device to compile. */
async function countGpuWork(
	page: Page,
): Promise<() => Promise<{ devices: number; modules: number; pipelines: number }>> {
	await page.addInitScript(() => {
		const count = { devices: 0, modules: 0, pipelines: 0 };
		(window as unknown as { __gpuWork: typeof count }).__gpuWork = count;
		const requestDevice = GPUAdapter.prototype.requestDevice;
		GPUAdapter.prototype.requestDevice = function (this: GPUAdapter, descriptor) {
			count.devices += 1;
			return requestDevice.call(this, descriptor);
		};
		const createShaderModule = GPUDevice.prototype.createShaderModule;
		GPUDevice.prototype.createShaderModule = function (this: GPUDevice, descriptor) {
			count.modules += 1;
			return createShaderModule.call(this, descriptor);
		};
		const createRenderPipeline = GPUDevice.prototype.createRenderPipeline;
		GPUDevice.prototype.createRenderPipeline = function (this: GPUDevice, descriptor) {
			count.pipelines += 1;
			return createRenderPipeline.call(this, descriptor);
		};
		const createRenderPipelineAsync = GPUDevice.prototype.createRenderPipelineAsync;
		GPUDevice.prototype.createRenderPipelineAsync = function (this: GPUDevice, descriptor) {
			count.pipelines += 1;
			return createRenderPipelineAsync.call(this, descriptor);
		};
	});
	return () =>
		page.evaluate(
			() =>
				(
					window as unknown as {
						__gpuWork: { devices: number; modules: number; pipelines: number };
					}
				).__gpuWork,
		);
}

test('the atlas, the graph and a recording’s time strip draw on one device, which opening and closing their panels fifty times, maximizing the graph and popping it out never adds to, and compile each shader and pipeline once', async ({
	page,
	context,
}) => {
	// Fifty openings of the atlas, each drawn on the CPU's adapter beside the suite's other workers.
	test.setTimeout(300_000);
	await signIn(context, person('Ada'));
	const work = await countGpuWork(page);
	const created = async () => (await work()).devices;
	const { strip, atlas, graph } = await threeCanvases(page);
	expect(await created()).toBe(1);
	// What the three canvases compiled when they first opened: every later opening finds it on the device.
	const first = await work();
	expect(first.modules).toBeGreaterThan(0);
	expect(first.pipelines).toBeGreaterThan(0);

	// The views' group is the last: closing the atlas brings the tree in front of it, and its panel picker opens the
	// atlas there again, set up afresh on the device the page has.
	for (let i = 0; i < 50; i++) {
		await page.getByRole('button', { name: 'Close Atlas' }).click();
		await expect(atlas).toHaveCount(0);
		await page.getByRole('button', { name: 'Open a panel' }).last().click();
		await page.getByRole('menuitem', { name: /^Atlas/ }).click();
		await expect(atlas).toHaveAttribute('data-ready', 'true');
	}
	await expect
		.poll(() => drawnPixels(page, atlas), {
			message: 'coloured pixels in the middle of the atlas canvas, after fifty openings',
		})
		.toBeGreaterThan(100);
	await expect
		.poll(() => drawnPixels(page, graph), {
			message: 'coloured pixels in the middle of the graph canvas, after fifty openings',
		})
		.toBeGreaterThan(100);
	await expect(strip).toHaveAttribute('data-ready', 'true');
	expect(await created()).toBe(1);

	// Maximized and restored, the graph draws again on the same device.
	await page.getByRole('button', { name: 'Maximize Graph' }).click();
	await expect
		.poll(() => drawnPixels(page, graph), {
			message: 'coloured pixels in the middle of the maximized graph canvas',
		})
		.toBeGreaterThan(100);
	await page.getByRole('button', { name: 'Restore' }).click();
	await expect
		.poll(() => drawnPixels(page, graph), {
			message: 'coloured pixels in the middle of the graph canvas, restored',
		})
		.toBeGreaterThan(100);
	expect(await created()).toBe(1);

	// Popped out into a window of its own it draws there, on the page's device, and closing the window brings it back
	// to the dock, where it draws again.
	const opened = page.waitForEvent('popup');
	await page.getByRole('button', { name: 'Pop out Graph' }).click();
	const window = await opened;
	await expect
		.poll(() => drawnPixels(window, window.getByTestId('graph-canvas')), {
			message: 'coloured pixels in the middle of the graph canvas, popped out into its window',
		})
		.toBeGreaterThan(100);
	expect(await created()).toBe(1);
	await window.close();
	await expect
		.poll(() => drawnPixels(page, graph), {
			message: 'coloured pixels in the middle of the graph canvas, back in the dock',
		})
		.toBeGreaterThan(100);
	await expect(strip).toHaveAttribute('data-ready', 'true');
	expect(await work()).toEqual(first);
});

test('a lost GPU device brings the atlas, the graph, a recording’s time strip and its picture back on a new one, with no reload, and when none comes, each says so beside a Try again, one of which sets all four up on the device that comes', async ({
	page,
	context,
}) => {
	await signIn(context, person('Ada'));
	// The browser loses a device on its own (a driver reset, the GPU reclaimed); the test loses the app's with
	// `destroy()`. Every canvas configured on the app's newest device and drawn on it is noted. While `refuse` is set, an
	// ask for an adapter finds none, as when the GPU does not come back.
	await page.addInitScript(() => {
		const devices: GPUDevice[] = [];
		const drew = new Set<HTMLCanvasElement | OffscreenCanvas>();
		const hook = { devices, drew, lose: () => devices.at(-1)?.destroy(), refuse: false };
		(window as unknown as { __gpu: typeof hook }).__gpu = hook;
		const gpu = navigator.gpu;
		const requestAdapter = gpu.requestAdapter.bind(gpu);
		gpu.requestAdapter = (options) =>
			hook.refuse ? Promise.resolve(null) : requestAdapter(options);
		const requestDevice = GPUAdapter.prototype.requestDevice;
		GPUAdapter.prototype.requestDevice = async function (this: GPUAdapter, descriptor) {
			const device = await requestDevice.call(this, descriptor);
			devices.push(device);
			drew.clear();
			return device;
		};
		const on = new WeakMap<GPUCanvasContext, GPUDevice>();
		const configure = GPUCanvasContext.prototype.configure;
		GPUCanvasContext.prototype.configure = function (this: GPUCanvasContext, config) {
			on.set(this, config.device);
			return configure.call(this, config);
		};
		const current = GPUCanvasContext.prototype.getCurrentTexture;
		GPUCanvasContext.prototype.getCurrentTexture = function (this: GPUCanvasContext) {
			if (on.get(this) === devices.at(-1)) drew.add(this.canvas);
			return current.call(this);
		};
	});
	const gpu = () =>
		page.evaluate(() => {
			const hook = (
				window as unknown as {
					__gpu: { devices: GPUDevice[]; drew: Set<HTMLCanvasElement | OffscreenCanvas> };
				}
			).__gpu;
			return {
				devices: hook.devices.length,
				drew: [
					...new Set(
						[...hook.drew].map((canvas) =>
							canvas instanceof HTMLCanvasElement
								? (canvas.dataset.testid ??
									canvas.closest('[data-testid]')?.getAttribute('data-testid'))
								: 'offscreen',
						),
					),
				],
			};
		});
	// A document's page first: a still, decoded from its bytes in the stage's worker, on the app's device. Lost, it is
	// drawn again on the new device from the bytes the stage kept.
	await page.route(/\/api\/viewer\/api\/signed-media\/[\w-]+$/, (route) =>
		route.request().method() === 'GET' && !route.request().headers()['range']
			? route.fulfill({
					body: Buffer.from(png(160, 160, () => [200, 60, 60])),
					headers: { 'content-type': 'image/png', 'cache-control': 'no-store' },
				})
			: route.fallback(),
	);
	await page.goto('/datasets/lake~acme%24letters');
	await page
		.getByRole('list', { name: 'Documents' })
		.getByRole('button', { name: /A letter from the harbour/ })
		.click();
	const player = page.getByRole('region', { name: 'Player' });
	await expect(player.getByTestId('image-stage')).toHaveAttribute('data-natural', '160x160');
	const still = player.getByTestId('image-stage-picture');
	await expect.poll(async () => (await gpu()).drew).toContain('image-stage-picture');
	await expect
		.poll(() => drawnPixels(page, still), {
			message: "coloured pixels in the middle of the player's picture, before the device is lost",
		})
		.toBeGreaterThan(2000);
	await page.evaluate(() => Object.assign(window, { __samePage: true }));
	await page.evaluate(() => (window as unknown as { __gpu: { lose: () => void } }).__gpu.lose());
	await expect.poll(async () => (await gpu()).devices).toBe(2);
	await expect.poll(async () => (await gpu()).drew).toContain('image-stage-picture');
	await expect
		.poll(() => drawnPixels(page, still), {
			message: "coloured pixels in the middle of the player's picture, on the new device",
		})
		.toBeGreaterThan(2000);
	expect(
		await page.evaluate(() => (window as unknown as { __samePage?: boolean }).__samePage),
	).toBe(true);

	// Then a recording's video: its frame is the picture, beside the atlas, the graph and the time strip.
	const { strip, atlas, graph } = await threeCanvases(page, 'video');
	const picture = page.getByTestId('image-stage-picture');
	const all = ['atlas-canvas', 'graph-canvas', 'image-stage-picture', 'time-strip'];
	await expect.poll(async () => (await gpu()).drew.sort()).toEqual(all);
	await expect
		.poll(() => drawnPixels(page, picture), {
			message: "coloured pixels in the middle of the video's picture, before the device is lost",
		})
		.toBeGreaterThan(2000);
	// A reload would lose this.
	await page.evaluate(() => Object.assign(window, { __samePage: true }));
	// Paused, the video presents no frame of its own after the loss: the frame drawn on the new device is the one the
	// stage copies again from what it holds.
	await page.locator('video').evaluate((video: HTMLVideoElement) => video.pause());

	await page.evaluate(() => (window as unknown as { __gpu: { lose: () => void } }).__gpu.lose());
	await expect.poll(async () => (await gpu()).devices).toBe(2);
	await expect.poll(async () => (await gpu()).drew.sort()).toEqual(all);
	await expect
		.poll(() => drawnPixels(page, atlas), {
			message: 'coloured pixels in the middle of the atlas canvas, on the new device',
		})
		.toBeGreaterThan(100);
	await expect
		.poll(() => drawnPixels(page, picture), {
			message: "coloured pixels in the middle of the video's picture, on the new device",
		})
		.toBeGreaterThan(2000);
	await expect
		.poll(() => drawnPixels(page, graph), {
			message: 'coloured pixels in the middle of the graph canvas, on the new device',
		})
		.toBeGreaterThan(100);
	await expect(strip).toHaveAttribute('data-ready', 'true');
	expect(
		await page.evaluate(() => (window as unknown as { __samePage?: boolean }).__samePage),
	).toBe(true);

	// Lost again with no GPU to be had, each canvas says so beside a Try again, the player's picture what works without
	// it; one Try again (the atlas's), once the GPU is back, sets all four up on the one new device, and the player's
	// picture no longer says it has none.
	await page.evaluate(() => {
		const hook = (window as unknown as { __gpu: { lose: () => void; refuse: boolean } }).__gpu;
		hook.refuse = true;
		hook.lose();
	});
	const retries = page.getByRole('button', { name: 'Try again' });
	await expect(retries).toHaveCount(4);
	await expect(page.getByRole('region', { name: 'Player' })).toContainText(
		"The video's frames are drawn with WebGPU. Its sound and transcript work without it.",
	);
	await page.evaluate(() => {
		(window as unknown as { __gpu: { refuse: boolean } }).__gpu.refuse = false;
	});
	const refusedPicture = page.getByTestId('image-stage-refused');
	await expect(refusedPicture.getByRole('button', { name: 'Try again' })).toHaveCount(1);
	await page
		.getByTestId('atlas-canvas')
		.locator('..')
		.getByRole('button', { name: 'Try again' })
		.click();
	await expect.poll(async () => (await gpu()).devices).toBe(3);
	await expect.poll(async () => (await gpu()).drew.sort()).toEqual(all);
	await expect(retries).toHaveCount(0);
	await expect(refusedPicture).toHaveCount(0);
	await expect(strip).toHaveAttribute('data-ready', 'true');
});

test('every shader in the app’s registry compiles on the browser’s own WGSL compiler with no error and no warning', async ({
	page,
	context,
}) => {
	await signIn(context, person('Ada'));
	// Asked once the app has settled on its page: the sign-in round trip navigates first.
	await page.goto('/datasets/lake~acme%24letters?max=atlas');
	await expect(page.getByText('60 pts')).toBeVisible();
	// The app builds every render pipeline it has on its device and answers for every shader in its registry
	// (`#lib/gpu/core/programs.ts`): the list is the app's, so a shader added anywhere is compiled here.
	const check = await page.evaluate(() =>
		(
			globalThis as unknown as {
				__workbenchShaders: () => Promise<{
					shaders: { name: string; modules: number; messages: string[] }[];
					errors: string[];
				}>;
			}
		).__workbenchShaders(),
	);
	// Every shader of the registry, each with the modules it was compiled into and every error and warning the
	// compiler gave them: none left out of a module, and none with a message.
	expect(check.shaders.length).toBeGreaterThan(0);
	expect(check.shaders.filter((shader) => shader.modules === 0)).toEqual([]);
	expect(check.shaders.filter((shader) => shader.messages.length > 0)).toEqual([]);
	expect(check.errors).toEqual([]);
});
